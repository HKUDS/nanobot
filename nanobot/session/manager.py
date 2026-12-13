from __future__ import annotations

import asyncio
import re
import threading
from collections.abc import Iterator, Mapping, Sequence
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, Literal, TypedDict, TypeVar, cast
from uuid import uuid4

from nanobot.providers.base import ProviderConversationState
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_HISTORY_META,
    public_history_message,
)
from nanobot.session.display_history import HistoryFact, HistoryReader
from nanobot.session.history_visibility import HIDDEN_HISTORY_META, is_hidden_history_message
from nanobot.session.image_attachments import replay_user_image_blocks
from nanobot.session.location import SessionLocation
from nanobot.session.message_content import message_text, text_history_blocks
from nanobot.session.summary import (
    RECOVERED_TOOL_BATCH,
    SUMMARY_CONTINUATION_TEXT,
    RecoveredToolBatch,
    SessionSummaryCheckpoint,
    is_summary_checkpoint,
)
from nanobot.session.types import PARENT_SESSION_KEY, SESSION_TYPE_KEY, SessionTypes
from nanobot.utils.helpers import (
    estimate_message_tokens,
    find_legal_message_start,
    recent_message_start_index,
    strip_think,
)
from nanobot.utils.subagent_channel_display import scrub_subagent_announce_body

if TYPE_CHECKING:
    from nanobot.session.state import SessionState

_T = TypeVar("_T")
SESSION_CACHE_MAX_SIZE = 128
_SESSION_PREVIEW_MAX_CHARS = 120
EDIT_RECEIPT_KEY = "history_edit_receipt"
GENERATION_HISTORY_KEYS = frozenset({
    "_last_usage", "_archive_input_digest", "_stopped_at_iteration_limit", "webui_recovery",
    "pending_user_turn", "pending_user_followups", "runtime_checkpoint", EDIT_RECEIPT_KEY,
})
_FORK_IDENTITY_KEYS = {
    PARENT_SESSION_KEY, SESSION_TYPE_KEY, "session_handle", "title", "_compaction_route",
}


def _text_preview(content: object) -> str:
    text = re.sub(r"\s+", " ", message_text(content)).strip()
    if len(text) > _SESSION_PREVIEW_MAX_CHARS:
        text = text[: _SESSION_PREVIEW_MAX_CHARS - 1].rstrip() + "…"
    return text


def message_preview_text(message: dict[str, Any]) -> str:
    """Session list preview text; subagent inject blobs are shortened for display."""
    message = public_history_message(message)
    content = cast(object, message.get("content"))
    if message.get("injected_event") == "subagent_result" and isinstance(content, str):
        content = scrub_subagent_announce_body(content)
    return _text_preview(content)


def metadata_title(metadata: object) -> str:
    if not isinstance(metadata, dict):
        return ""
    metadata_data = cast(dict[object, object], metadata)
    title = metadata_data.get("title")
    if not isinstance(title, str):
        return ""
    return strip_think(title)


@dataclass(frozen=True)
class SessionPolicy:
    """Runtime rules that do not belong in durable session data."""

    persist: bool = True
    log_content: bool = True
    disabled_tools: frozenset[str] = frozenset()


@dataclass(frozen=True)
class SessionIdentity:
    """Cached generation and immutable runtime policy for one session."""

    generation: str
    policy: SessionPolicy


@dataclass
class Session:
    """Message history, runtime state, and metadata for one agent session."""

    key: str  # namespace:identity
    messages: list[dict[str, Any]] = field(default_factory=list)
    created_at: datetime = field(default_factory=datetime.now)
    updated_at: datetime = field(default_factory=datetime.now)
    metadata: dict[str, Any] = field(default_factory=dict)
    # Keep the legacy storage name while persisted sessions and SDK callers migrate.
    last_consolidated: int = 0
    provider_state: ProviderConversationState | None = field(default=None, repr=False)
    policy: SessionPolicy = field(default_factory=SessionPolicy, repr=False, compare=False)

    # Owner-private committed snapshot. Never mutate or expose its records as draft data.
    _baseline: Session | None = field(default=None, repr=False, compare=False)
    # Number of archived prefix messages omitted when loaded as a replay-only window.
    _message_offset: int = field(default=0, repr=False, compare=False)
    # Explicit draft command, committed with history against the latest owner journal.
    consumed_followup_ids: frozenset[str] = field(default_factory=frozenset, repr=False, compare=False)
    persisted: bool = field(default=False, repr=False, compare=False)
    revision: int = field(default=0, repr=False, compare=False)
    generation: str = field(default_factory=lambda: uuid4().hex, repr=False, compare=False)

    def __post_init__(self) -> None:
        if not isinstance(cast(object, self.metadata), dict):
            self.metadata = {}
        if not isinstance(cast(object, self.provider_state), ProviderConversationState):
            self.provider_state = None
        # An out-of-range offset (corrupt metadata) would hide all history; reset it.
        last_consolidated = cast(object, self.last_consolidated)
        if (
            isinstance(last_consolidated, bool)
            or not isinstance(last_consolidated, int)
            or not self._message_offset <= last_consolidated <= self.total_message_count
        ):
            self.last_consolidated = self._message_offset

    @property
    def message_offset(self) -> int:
        """Number of archived prefix messages omitted from ``self.messages``."""
        return self._message_offset

    @property
    def total_message_count(self) -> int:
        """Total message count, including any omitted archived prefix."""
        return self._message_offset + len(self.messages)

    @property
    def last_archived(self) -> int:
        """End of the latest committed Memory checkpoint."""
        return self.last_consolidated

    @last_archived.setter
    def last_archived(self, value: int) -> None:
        self.last_consolidated = value

    def add_message(self, role: str, content: str | list[_T], **kwargs: Any) -> None:
        """Add a message to the session."""
        msg = {
            "role": role,
            "content": content,
            "timestamp": datetime.now().isoformat(),
            **kwargs
        }
        self.messages.append(msg)
        self.updated_at = datetime.now()

    def commit_summary_checkpoint(
        self,
        summary: str,
        *,
        insert_at: int | None = None,
        last_active: datetime | None = None,
    ) -> None:
        """Replace replay before a hidden boundary while preserving the transcript."""
        boundary = self.total_message_count if insert_at is None else insert_at
        local_boundary = boundary - self._message_offset
        if not 0 <= local_boundary <= len(self.messages):
            raise ValueError("summary checkpoint boundary is outside the loaded message window")
        self.messages.insert(local_boundary, {
            "role": "user",
            "content": SUMMARY_CONTINUATION_TEXT,
            HIDDEN_HISTORY_META: True,
            "timestamp": datetime.now().isoformat(),
        })
        self.metadata["_last_summary"] = {
            "text": summary,
            "last_active": (last_active or self.updated_at).isoformat(),
        }
        self.last_archived = boundary

    def replay_messages(self, *, end: int | None = None) -> list[dict[str, Any]]:
        """Raw unarchived records up to an optional global message boundary."""
        start = self.last_archived - self._message_offset
        stop = None if end is None else end - self._message_offset
        return self.messages[start:stop]

    def get_history(
        self,
        max_messages: int = 0,
        *,
        max_tokens: int = 0,
        extend_to_user: bool = False,
        include_runtime_context: bool = True,
        positions: list[int] | None = None,
    ) -> list[dict[str, Any]]:
        """Return recent replayable messages for LLM input.

        A committed summary checkpoint replaces its old prefix with the stored
        summary and resumes replay after its hidden boundary marker. The marker
        is not a user request and must not resume an old task on the next turn.
        A positive ``max_messages`` applies an additional caller-owned count limit.
        """
        return self._history(
            max_messages, max_tokens=max_tokens, extend_to_user=extend_to_user,
            view="model" if include_runtime_context else "public", positions=positions,
        )

    def unfitted_tool_batch(self) -> int | None:
        # Only the last tool response can still be pending. An actual subsequent
        # assistant response proves the earlier batch was consumed; a recovery
        # notice or a newly persisted user question does not.
        for index in range(len(self.messages) - 1, self.last_archived - self.message_offset - 1, -1):
            row = self.messages[index]
            if (row.get("role") != "assistant" or row.get("_command") or row.get("_recovery_interrupted")
                    or row.get("_channel_delivery") or row.get("injected_event")):
                continue
            if row.get(RECOVERED_TOOL_BATCH) and row.get("tool_calls"):
                return index
            break
        return None

    def get_turn_history(
        self, *, extend_to_user: bool, positions: list[int] | None = None,
    ) -> tuple[list[dict[str, Any]], RecoveredToolBatch | None]:
        history = self.get_history(extend_to_user=extend_to_user, positions=positions)
        index = self.unfitted_tool_batch()
        if index is not None:
            calls = self.messages[index]["tool_calls"]
            has_unarchived_prefix = any(
                not m.get("_command") and not is_summary_checkpoint(m)
                for m in self.messages[self.last_archived - self.message_offset : index]
            )
            for i in reversed(range(len(history))):
                if history[i].get("tool_calls") is calls:
                    boundary = i + 1 if has_unarchived_prefix else 1
                    return history, RecoveredToolBatch(boundary, self.message_offset + index)
        return history, None

    def commit_history_summary(self, checkpoint: SessionSummaryCheckpoint, positions: list[int]) -> int:
        """Translate a transcript cut to the first stored row that must survive."""
        batch = checkpoint.recovered_batch
        index = checkpoint.transcript_boundary - 1  # Skip the system prompt.
        if batch and batch.transcript_boundary == checkpoint.transcript_boundary:
            insert_at = batch.session_boundary
        elif 0 <= index < len(positions):
            insert_at = positions[index]
        else:
            raise ValueError("Summary boundary outside replayable history")
        if batch:
            self._mark_recovered_batch_fitted(batch, checkpoint.replacements)
        self.commit_summary_checkpoint(checkpoint.summary, insert_at=insert_at)
        return insert_at

    def _mark_recovered_batch_fitted(self, batch: RecoveredToolBatch, replacements: Mapping[str, str] | None) -> None:
        start = batch.session_boundary - self.message_offset
        if not 0 <= start < len(self.messages) or not self.messages[start].get(RECOVERED_TOOL_BATCH):
            raise ValueError("recovered tool batch no longer matches the summary boundary")
        for index in range(start + 1, len(self.messages)):
            row = self.messages[index]
            if row.get("role") != "tool":
                break
            if replacements and (notice := replacements.get(row.get("tool_call_id", ""))):
                self.messages[index] = {**row, "_replay_content": notice}
        self.messages[start] = {**self.messages[start], RECOVERED_TOOL_BATCH: False}

    def get_archive_history(self, end: int) -> tuple[list[dict[str, Any]], list[int]]:
        positions: list[int] = []
        return self._history(view="text", end=end, positions=positions), positions

    def get_text_history(
        self, *, max_tokens: int = 0, include_runtime_context: bool = True,
    ) -> list[dict[str, Any]]:
        """Return the replayable context for archives and estimates without loading images."""
        return self._history(max_tokens=max_tokens, view="text" if include_runtime_context else "public")

    def _history(
        self, max_messages: int = 0, *, max_tokens: int = 0, extend_to_user: bool = False,
        view: Literal["model", "text", "public"], positions: list[int] | None = None, end: int | None = None,
    ) -> list[dict[str, Any]]:
        include_runtime_context = view != "public"
        replayable = self.replay_messages(end=end)
        if max_messages <= 0:
            start_idx = 0
        else:
            start_idx = recent_message_start_index(
                replayable,
                max_messages,
                extend_to_user=extend_to_user,
            )
        sliced = replayable[start_idx:]

        # Avoid starting mid-turn when possible, except for proactive
        # assistant deliveries that the user may be replying to.
        for i, message in enumerate(sliced):
            # A checkpoint anchors its unsummarized suffix; a shortcut does not.
            if message.get("role") == "user" and not message.get("_command"):
                start = i
                if i > 0 and sliced[i - 1].get("_channel_delivery"):
                    start = i - 1
                sliced = sliced[start:]
                break

        start = find_legal_message_start(sliced)
        if start:
            sliced = sliced[start:]

        out: list[dict[str, Any]] = []
        for position, message in enumerate(sliced, self.last_archived + len(replayable) - len(sliced)):
            if message.get("_command") or is_summary_checkpoint(message):
                continue
            has_persisted_runtime_context = isinstance(
                message.get(RUNTIME_CONTEXT_HISTORY_META),
                dict,
            )
            if not include_runtime_context:
                message = public_history_message(message)
            content = message.get("content", "")
            role = message.get("role")
            if role == "tool":
                content = message.get("_replay_content", content)
            if role == "user" and view != "model" and isinstance(content, list):
                content = text_history_blocks(cast(list[object], content))
            cli_apps = cast(object, message.get("cli_apps"))
            if (
                include_runtime_context
                and not has_persisted_runtime_context
                and role == "user"
                and isinstance(cli_apps, list)
                and cli_apps
                and isinstance(content, str)
            ):
                cli_lines: list[str] = []
                for item in cast(list[object], cli_apps[:8]):
                    if not isinstance(item, dict):
                        continue
                    item_data = cast(dict[object, object], item)
                    name = str(item_data.get("name") or "").strip().lower()
                    if not name:
                        continue
                    entry_point = (
                        str(item_data.get("entry_point") or "unknown").strip() or "unknown"
                    )
                    cli_lines.append(
                        f"[CLI App Attachment: @{name}; tool=run_cli_app; entry_point={entry_point}; "
                        f"skill=skills/cli-app-{name}/SKILL.md]"
                    )
                if cli_lines:
                    breadcrumbs = "\n".join(cli_lines)
                    content = f"{content}\n{breadcrumbs}" if content else breadcrumbs
            if role == "assistant" and isinstance(content, str) and not content.strip():
                if not any(key in message for key in ("tool_calls", "reasoning_content", "thinking_blocks")):
                    continue
            if not out and isinstance(message.get(RECOVERED_TOOL_BATCH), bool) and message.get("tool_calls"):
                out.append({"role": "user", "content": SUMMARY_CONTINUATION_TEXT})
                if positions is not None:
                    positions.append(position)
            entry: dict[str, Any] = {"role": message["role"], "content": content}
            if include_runtime_context and "input_id" in message and not is_hidden_history_message(message):
                entry["_meta"] = {"input_id": message["input_id"]}
            marker = message.get(HIDDEN_HISTORY_META)
            if include_runtime_context and isinstance(marker, dict) and cast(dict[str, Any], marker).get("kind") == "internal_continuation":
                # Attribution must distinguish persisted continuations from no-ID automation inputs.
                entry[HIDDEN_HISTORY_META] = {"kind": "internal_continuation"}
            for key in ("tool_calls", "tool_call_id", "name", "reasoning_content", "thinking_blocks"):
                if key in message:
                    entry[key] = message[key]
            out.append(entry)
            if positions is not None:
                positions.append(position)

        if max_tokens > 0 and out:
            kept: list[dict[str, Any]] = []
            used = 0
            for message in reversed(out):
                tokens = estimate_message_tokens(message)
                if kept and used + tokens > max_tokens:
                    break
                kept.append(message)
                used += tokens
            kept.reverse()

            # Keep history aligned to the first visible user turn.
            first_user = next((i for i, m in enumerate(kept) if m.get("role") == "user"), None)
            if first_user is not None:
                kept = kept[first_user:]
            else:
                # Tight token budgets can otherwise leave assistant-only tails.
                # If a user turn exists in the unsliced output, recover the
                # nearest one even if it slightly exceeds the token budget.
                recovered_user = next(
                    (i for i in range(len(out) - 1, -1, -1) if out[i].get("role") == "user"),
                    None,
                )
                if recovered_user is not None:
                    kept = out[recovered_user:]

            # And keep a legal tool-call boundary at the front.
            start = find_legal_message_start(kept)
            if start:
                kept = kept[start:]
            if positions is not None:
                del positions[:len(out) - len(kept)]
            out = kept
        if view == "model":
            for entry in out:
                content = entry["content"]
                if entry["role"] == "user" and isinstance(content, list):
                    entry["content"] = replay_user_image_blocks(cast(list[object], content))
        return out

    def invalidate_model_context(self) -> None:
        """Drop continuation and usage when the transcript no longer matches the model input."""
        self.provider_state = None
        self.metadata.pop("_last_usage", None)
        self.metadata.pop("_archive_input_digest", None)

    def clear(self) -> None:
        """Clear all messages and reset session to initial state."""
        self.messages = []
        self._message_offset = 0
        self.last_archived = 0
        self.invalidate_model_context()
        self.updated_at = datetime.now()
        self.metadata.pop("_last_summary", None)
        self.metadata.pop("_stopped_at_iteration_limit", None)

class SessionPayload(TypedDict):
    key: str
    created_at: str | None
    updated_at: str | None
    metadata: dict[str, Any]
    messages: list[dict[str, Any]]


class SessionMetadataPayload(TypedDict):
    key: str
    created_at: str | None
    updated_at: str | None
    metadata: dict[str, Any]


class SessionHistoryPayload(SessionMetadataPayload):
    generation: str


class SessionInfo(TypedDict):
    key: str
    created_at: str
    updated_at: str
    title: str
    preview: str
    path: str


def history_prefix_boundary(source: Session, before_user_index: int) -> int | None:
    """Locate a global visible-user boundary, shared by new forks and replacement."""
    if source.message_offset:
        raise ValueError("history_prefix_boundary requires full session history")
    if before_user_index < 0:
        return None
    user_index = 0
    for position, message in enumerate(source.messages):
        if message.get("role") == "user" and not is_hidden_history_message(message):
            if user_index == before_user_index:
                return position
            user_index += 1
    return len(source.messages) if user_index == before_user_index else None


def fork_session(
    source: Session, target_key: str, before_user_index: int,
    *, exclude_metadata: frozenset[str] = frozenset(),
) -> Session | None:
    """Build a portable fork ending before the requested visible user message."""
    boundary = history_prefix_boundary(source, before_user_index)
    if boundary is None:
        return None
    excluded = GENERATION_HISTORY_KEYS | _FORK_IDENTITY_KEYS | exclude_metadata
    archived = source.last_archived
    if archived > boundary:
        archived = 0
        excluded |= {"_last_summary"}
    now = datetime.now()
    return Session(
        key=target_key, created_at=now, updated_at=now, last_consolidated=archived,
        messages=[public_history_message(message) for message in source.messages[:boundary]],
        metadata=deepcopy({k: v for k, v in source.metadata.items() if k not in excluded}),
    )


class SessionManager:
    """Locate session storage and expose synchronous administrative operations."""

    def __init__(
        self,
        workspace: Path,
        *,
        sessions_root: Path | None = None,
    ):
        from nanobot.session.sqlite_store import SqliteSessionStore

        self.workspace = workspace
        self.location = SessionLocation(workspace, sessions_root=sessions_root)
        self.sessions_dir = self.location.sessions_dir
        self._store = SqliteSessionStore(self.sessions_dir)
        self._store.initialize()
        self._delete_observer: Callable[[str], None] | None = None
        self.types = SessionTypes()
        self._generation_exclusions: set[str] = set()
        self._state: SessionState | None = None

    def exclude_generation_metadata(self, keys: frozenset[str]) -> None:
        """Register feature metadata that cannot cross a fork or reset."""
        self._generation_exclusions.update(keys)

    @property
    def state(self) -> SessionState:
        """The asynchronous owner of session state transitions."""
        if self._state is None:
            from nanobot.session.state import SessionState

            self._state = SessionState(
                self._store, on_delete=self._notify_delete, types=self.types,
                generation_exclusions=self._generation_exclusions,
            )
        return self._state

    def _notify_delete(self, key: str) -> None:
        if self._delete_observer is not None:
            self._delete_observer(key)

    def get_cached(self, key: str) -> Session | None:
        return self.state.peek(key)

    def get_cached_metadata(self, key: str) -> dict[str, Any] | None:
        """Return detached committed metadata without copying conversation history."""
        return self._state.peek_metadata(key) if self._state is not None else None

    def set_delete_observer(self, observer: Callable[[str], None]) -> None:
        """Observe explicit session deletion for process-local state cleanup."""
        self._delete_observer = observer

    def _require_offline_mutation(self) -> None:
        if self._state is not None and self._state.is_bound:
            raise RuntimeError(
                "synchronous session mutation is unavailable after the async owner starts"
            )

    def get_or_create(self, key: str) -> Session:
        """Load a detached snapshot for synchronous administrative callers."""
        return self._store.load(key) or Session(key=key)

    def get_existing(self, key: str) -> Session | None:
        """Read an existing session without recreating a deleted conversation."""
        return self.get_cached(key) or self._store.load(key)

    def child_session_keys(self, parent_key: str) -> list[str]:
        """Find persisted children through their declared parent."""
        return self._store.child_session_keys(parent_key)

    def list_child_session_metadata(self, parent_key: str) -> list[SessionMetadataPayload]:
        """Read persisted child headers without transcripts, checkpoints, or pending inputs."""
        return self._store.list_child_session_metadata(parent_key)

    def list_subagent_session_metadata(
        self, parent_key: str, *, turn_ids: Sequence[str],
    ) -> list[SessionMetadataPayload]:
        """Read persisted subagent headers attributed to the requested parent turns."""
        return self._store.list_subagent_session_metadata(parent_key, turn_ids=turn_ids)

    def read_child_session_metadata(
        self, parent_key: str, child_keys: Sequence[str],
    ) -> list[SessionMetadataPayload]:
        """Read named persisted child headers without transcripts or pending inputs."""
        return self._store.read_child_session_metadata(parent_key, child_keys)

    def is_private(self, key: str) -> bool:
        """Return whether *key* is a persisted/cached non-public (background) session."""
        meta = self.get_cached_metadata(key) or (self.read_session_metadata(key) or {}).get("metadata")
        return isinstance(meta, dict) and not self.types.public_history(cast(dict[str, Any], meta))

    def save(self, session: Session) -> None:
        """Commit an offline administrative snapshot, rejecting obsolete history."""
        self._require_offline_mutation()
        if session.policy.persist:
            self._store.save(session)

    def rename_model_preset(self, old_name: str, new_name: str) -> int:
        """Rename references offline or bridge a settings worker to the async owner."""
        if self._state is not None and self._state.is_bound:
            loop = self._state.bound_loop
            assert loop is not None
            try:
                running_loop = asyncio.get_running_loop()
            except RuntimeError:
                running_loop = None
            if running_loop is loop:
                raise RuntimeError(
                    "rename_model_preset must be awaited through SessionState on the owner loop"
                )
            future = asyncio.run_coroutine_threadsafe(
                self._state.rename_model_preset(old_name, new_name),
                loop,
            )
            return future.result(timeout=30)
        if old_name == new_name:
            return 0
        self._require_offline_mutation()

        return len(self._store.rename_model_preset(old_name, new_name))

    def invalidate(self, key: str) -> None:
        if self._state is not None:
            self._state.forget_transient(key)

    def delete_session(self, key: str) -> bool:
        """Delete a session and its persisted descendants in one transaction."""
        self._require_offline_mutation()
        def delete() -> bool:
            pending = [key]
            collected: set[str] = set()
            while pending:
                current = pending.pop()
                if current in collected:
                    continue
                collected.add(current)
                for child_key in self.child_session_keys(current):
                    child_meta = self._store.read_metadata(child_key)
                    if child_meta is None or not self.types.public_history(child_meta["metadata"]):
                        pending.append(child_key)
            deleted = False
            for current in collected:
                deleted = self._store.delete(current) or deleted
                self.invalidate(current)
                self._notify_delete(current)
            return deleted

        return self._store.run_write(delete)

    def fork_session_before_user_index(
        self, source_key: str, target_key: str, before_user_index: int,
    ) -> Session | None:
        self._require_offline_mutation()

        def fork() -> Session | None:
            source = self._store.load(source_key)
            if source is None:
                return None
            target = fork_session(
                source, target_key, before_user_index, exclude_metadata=frozenset(self._generation_exclusions),
            )
            if target is not None:
                self._store.save(target)
                self._store.copy_history_prefix(source_key, target, before_user_index)
            return target

        return self._store.run_write(fork)

    def project_history(self, key: str, project: Callable[[HistoryReader], _T]) -> _T:
        """Read an administrative display snapshot; runtime uses state.project_history."""
        return self._store.project_history(key, project)

    def append_history(self, key: str, facts: list[HistoryFact]) -> None:
        """Append offline fixture/import facts with the current admitted generation."""
        self._require_offline_mutation()

        def append() -> None:
            session = self._store.load(key, history=False)
            if session is None:
                session = self.get_or_create(key)
                self._store.save(session)
            self._store.append_history(key, facts, expected_generation=session.generation)
        self._store.run_write(append)

    def read_consistently(
        self, operation: Callable[[], _T], *, cancelled: threading.Event | None = None,
    ) -> _T:
        """Run nested repository reads against one committed snapshot."""
        return self._store.run_read(operation, cancelled=cancelled)

    def read_batch(self, operation: Callable[[], _T]) -> _T:
        """Reuse a connection without extending nested read snapshots."""
        return self._store.run_read_batch(operation)

    def read_history_header(self, key: str) -> SessionHistoryPayload | None:
        """Read the metadata and generation needed by persisted history tools."""
        return self._store.read_history_header(key)

    def project_session_messages(
        self,
        key: str,
        project: Callable[[SessionHistoryPayload, Iterator[tuple[int, dict[str, Any]]]], _T],
    ) -> _T | None:
        """Project a session header and reverse message stream within one snapshot.

        The stream is valid only during the callback.
        """
        return self._store.project_session_messages(key, project)

    def list_handle_metadata(self) -> list[dict[str, Any]]:
        return self._store.list_handle_metadata()

    def project_session_handle_names(
        self, project: Callable[[Iterator[tuple[str, object]]], _T],
    ) -> _T:
        """Project stored handle names within the caller's read snapshot."""
        return self._store.project_session_handle_names(project)

    def read_session_file(self, key: str) -> dict[str, Any] | None:
        """Read a session without populating the cache."""
        return cast(dict[str, Any] | None, self._store.read(key))

    def read_session_snapshot(self, key: str) -> Session | None:
        """Load a detached session snapshot without populating the runtime cache."""
        return self._store.load(key)

    def read_session_version(self, key: str) -> tuple[str, int] | None:
        """Return a cheap committed version, including delete/recreate identity."""
        return self._store.read_version(key)

    def read_session_metadata(self, key: str) -> dict[str, Any] | None:
        """Read session metadata without loading the transcript."""
        return cast(dict[str, Any] | None, self._store.read_metadata(key))

    def ensure_session_handles_offline(self) -> dict[str, str]:
        """Allocate missing handles during offline administration."""
        from nanobot.session.session_handles import (
            SESSION_HANDLE_METADATA_KEY,
            allocate_session_handles,
        )

        self._require_offline_mutation()

        def ensure() -> dict[str, str]:
            names, updates = allocate_session_handles(self.list_handle_metadata(), self.types)
            for key, name in updates.items():
                self._store.update_metadata(key, {SESSION_HANDLE_METADATA_KEY: name})
            return names

        return self._store.run_write(ensure)

    def update_session_metadata(
        self,
        key: str,
        updates: dict[str, Any],
    ) -> bool:
        """Atomically update metadata while the async owner is not running."""
        self._require_offline_mutation()
        return self._store.update_metadata(key, updates)

    def list_session_metadata(self) -> list[dict[str, Any]]:
        return self._store.list_metadata()

    def list_sessions(self) -> list[dict[str, Any]]:
        return cast(list[dict[str, Any]], self._store.list_sessions())
