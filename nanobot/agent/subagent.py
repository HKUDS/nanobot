from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Awaitable, Callable, Mapping, Sequence
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal, TypedDict, cast

from loguru import logger

from nanobot.agent.tools.ask_user import PendingQuestion, PendingQuestionPayload
from nanobot.agent.tools.context import BACKGROUND_CHECK_META, RequestContext
from nanobot.bus.delivery import DELIVERY_RUN_META
from nanobot.bus.events import INBOUND_META_MESSAGE_SOURCE, InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import SessionUpdatedEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.notification_routes import (
    TurnRoute,
    notification_metadata,
    system_reply_metadata,
)
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults
from nanobot.runtime_context import public_history_message
from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY, WorkspaceScope
from nanobot.session.history_visibility import HIDDEN_HISTORY_META, is_hidden_history_message
from nanobot.session.manager import Session, SessionManager, SessionPolicy
from nanobot.session.message_content import message_text
from nanobot.session.message_metadata import persisted_message
from nanobot.session.model_selection import SESSION_MODEL_KEYS, SessionModelPreset
from nanobot.session.recovery import PENDING_USER_TURN_KEY
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.session.summary import is_summary_checkpoint
from nanobot.session.turn_continuation import INTERNAL_CONTINUATION_META
from nanobot.session.turn_persistence import extract_tool_call_ids
from nanobot.session.types import PARENT_SESSION_KEY, SESSION_TYPE_KEY, SessionType
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.prompt_templates import render_template
from nanobot.webui.metadata import WEBUI_TURN_METADATA_KEY

_WEBUI_CHANNEL = "websocket"

SUBAGENT = SessionType("subagent", needs_handle=False, public_history=False)
SUBAGENT_METADATA_KEY = "subagent_task"
SUBAGENT_RUN_META = "_subagent_run_id"
SUBAGENT_DISPLAY_PROMPT_META = "_subagent_display_prompt"
SUBAGENT_SPAWN_SENDER = "subagent_spawn"

_PARENT_CONTEXT_MAX_MESSAGES = 8
_PARENT_CONTEXT_MAX_CHARS = 4000
_PARENT_CONTEXT_PER_MESSAGE_CHARS = 800
_PARENT_CONTEXT_SUMMARY_CHARS = 1000
_ANSWER_REPLY_MAX_CHARS = 4000
_INLINE_RESULT_MAX_CHARS = 32_000

SubagentState = Literal[
    "queued", "running", "waiting_input", "done", "incomplete", "error", "cancelled", "interrupted",
]
SubagentDeliveryMode = Literal["inline_turn", "announce"]
_ACTIVE_STATES = frozenset({"queued", "running"})


class SubagentControlError(ValueError):
    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = (
            status_code
            if status_code is not None
            else (404 if message == "task unavailable" else 409)
        )


class SubagentRecord(TypedDict):
    task_id: str
    session_key: str
    parent_session_key: str
    title: str
    task_description: str
    model_preset: str | None
    state: SubagentState
    promoted: bool
    revision: int
    origin_turn_id: str | None
    origin_message_id: str | None
    delivery_mode: SubagentDeliveryMode | None
    created_at: float
    completed_at: float | None
    elapsed_seconds: float
    result: str | None
    stop_reason: str | None
    error: str | None
    pending_question: PendingQuestionPayload | None


WaitingInputObserver = Callable[[str], Awaitable[None]]
BackgroundActiveTurnHandler = Callable[[str, str | None], Awaitable[SubagentRecord]]
DetachActiveTurnHandler = Callable[[str], Awaitable[SubagentRecord | None]]


@dataclass(frozen=True, slots=True)
class SubagentTurnOutcome:
    final_content: str | None = None
    stop_reason: str | None = None
    error: str | None = None
    cancelled: bool = False
    question: PendingQuestion | None = None


@dataclass(frozen=True, slots=True)
class ScheduledTaskResult:
    session_key: str
    content: str


@dataclass(slots=True)
class _ActiveChild:
    task_id: str
    session_key: str
    session_generation: str
    parent_key: str
    parent_generation: str | None
    task_text: str
    prompt: str
    workspace_scope: WorkspaceScope | None
    turn_future: asyncio.Future[SubagentTurnOutcome]
    origin_turn_id: str | None = None
    origin_message_id: str | None = None
    delivery_mode: SubagentDeliveryMode | None = None
    log_content: bool = True
    check_route: TurnRoute | None = None
    media: list[str] | None = None
    display_prompt: str | None = None
    webui_turn_id: str | None = None
    internal_continuation: bool = False
    workspace_scope_metadata: dict[str, Any] | None = None
    cancel_live_turn: Callable[[], Awaitable[None]] | None = None
    runner_task: asyncio.Task[str] | None = None
    slot_held: bool = False
    promoted: bool = False
    enqueue_started: bool = False
    dispatched: bool = False
    suppress_notice: bool = False
    cancelled: bool = False
    promoted_event: asyncio.Event = field(default_factory=asyncio.Event)
    dispatched_event: asyncio.Event = field(default_factory=asyncio.Event)
    followups: list[dict[str, Any]] = field(default_factory=list)

    @property
    def accepts_messages(self) -> bool:
        return not (
            self.promoted or self.cancelled or self.suppress_notice
            or self.check_route is not None or self.turn_future.done()
        )


def _preview_title(text: str) -> str:
    compact = " ".join(text.split())
    if not compact:
        return "Subagent"
    return compact[:30] + ("..." if len(compact) > 30 else "")


def _as_optional_str(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _as_float(value: object, default: float = 0.0) -> float:
    return float(value) if isinstance(value, (int, float)) else default


def _as_state(value: object) -> SubagentState:
    if value in {
        "queued", "running", "waiting_input", "done", "incomplete", "error", "cancelled", "interrupted",
    }:
        return cast(SubagentState, value)
    return "error"


def _as_delivery_mode(value: object) -> SubagentDeliveryMode | None:
    if value in {"inline_turn", "announce"}:
        return cast(SubagentDeliveryMode, value)
    return None


def _truncate_text(text: str, limit: int) -> str:
    compact = text.strip()
    if len(compact) <= limit:
        return compact
    return compact[: max(0, limit - 1)].rstrip() + "…"


def _build_parent_context_block(
    parent: Session | None,
    *,
    exclude_trailing_user: str | None = None,
    exclude_last_user: bool = False,
    max_messages: int = _PARENT_CONTEXT_MAX_MESSAGES,
    max_chars: int = _PARENT_CONTEXT_MAX_CHARS,
) -> str:
    if parent is None:
        return ""

    summary_line = ""
    raw_summary = parent.metadata.get("_last_summary")
    if isinstance(raw_summary, Mapping):
        raw_text = cast(Mapping[str, object], raw_summary).get("text")
        if isinstance(raw_text, str) and raw_text.strip():
            summary_line = f"Summary: {_truncate_text(' '.join(raw_text.split()), _PARENT_CONTEXT_SUMMARY_CHARS)}"

    pairs: list[tuple[str, str]] = []
    for raw_msg in parent.replay_messages():
        if (
            raw_msg.get("_command")
            or is_summary_checkpoint(raw_msg)
            or is_hidden_history_message(raw_msg)
            or raw_msg.get("_recovery_interrupted") is True
            or raw_msg.get("_in_flight_placeholder") is True
        ):
            continue
        msg = public_history_message(raw_msg)
        role = msg.get("role")
        if role not in ("user", "assistant"):
            continue
        text = message_text(cast(object, msg.get("content"))).strip()
        if not text:
            continue
        pairs.append((str(role), text))

    if pairs and pairs[-1][0] == "user":
        if exclude_last_user or (
            exclude_trailing_user is not None and pairs[-1][1] == exclude_trailing_user.strip()
        ):
            pairs.pop()

    recent = pairs[-max_messages:]
    if not summary_line and not recent:
        return ""

    header = "[Parent conversation context (reference only; execute only the assigned task below)]"
    budget = max_chars - len(header) - (len(summary_line) + 2 if summary_line else 0)
    selected_lines: list[str] = []
    used = 0
    for role, text in reversed(recent):
        label = "User" if role == "user" else "Assistant"
        formatted = f"{label}: {_truncate_text(text, _PARENT_CONTEXT_PER_MESSAGE_CHARS)}"
        cost = len(formatted) + 1
        if selected_lines and used + cost > budget:
            break
        if not selected_lines and cost > budget and budget > 32:
            formatted = _truncate_text(formatted, budget)
            selected_lines.append(formatted)
            break
        if budget <= 0:
            break
        selected_lines.append(formatted)
        used += cost
    selected_lines.reverse()

    sections: list[str] = [header]
    if summary_line:
        sections.append(summary_line)
    if selected_lines:
        sections.append("\n".join(selected_lines))
    return "\n".join(sections)


def _sanitize_completed_rounds(completed_messages: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    sanitized: list[dict[str, Any]] = []
    now_iso = datetime.now().isoformat()
    index = 0
    total = len(completed_messages)
    while index < total:
        row = completed_messages[index]
        role = row.get("role")
        if role == "assistant" and row.get("tool_calls"):
            expected_ids = extract_tool_call_ids(row.get("tool_calls"))
            cursor = index + 1
            tool_rows: list[Mapping[str, Any]] = []
            while cursor < total and completed_messages[cursor].get("role") == "tool":
                tool_rows.append(completed_messages[cursor])
                cursor += 1
            if expected_ids and tool_rows:
                by_id: dict[str, Mapping[str, Any]] = {}
                interrupted = False
                for tool_row in tool_rows:
                    if tool_row.get("_recovery_interrupted") is True:
                        interrupted = True
                        break
                    call_id = tool_row.get("tool_call_id")
                    if isinstance(call_id, str) and call_id:
                        by_id[call_id] = tool_row
                if not interrupted and all(call_id in by_id for call_id in expected_ids):
                    asst_entry = persisted_message(deepcopy(dict(row)))
                    asst_entry.setdefault("timestamp", now_iso)
                    sanitized.append(asst_entry)
                    for call_id in expected_ids:
                        tool_entry = persisted_message(deepcopy(dict(by_id[call_id])))
                        tool_entry.setdefault("timestamp", now_iso)
                        sanitized.append(tool_entry)
            index = cursor
            continue
        if role == "assistant":
            if row.get("_recovery_interrupted") is not True and row.get("content"):
                asst_entry = persisted_message(deepcopy(dict(row)))
                asst_entry.setdefault("timestamp", now_iso)
                sanitized.append(asst_entry)
            index += 1
            continue
        if role == "user":
            if row.get("content"):
                user_entry = persisted_message(deepcopy(dict(row)))
                user_entry.setdefault("timestamp", now_iso)
                sanitized.append(user_entry)
            index += 1
            continue
        index += 1
    return sanitized


def _format_answer_prompt(question: PendingQuestion, reply: str) -> str:
    options_block = ""
    if question.options:
        option_lines = "\n".join(f"{idx}. {opt}" for idx, opt in enumerate(question.options, 1))
        options_block = f"\nOptions offered:\n{option_lines}\n"
    return (
        "[User answer to your ask_user question]\n"
        f"Context: {question.context}\n"
        f"Question: {question.question}"
        f"{options_block}\n"
        f"User reply:\n{reply}\n\n"
        "[Policy: This reply clarifies scope or preferences for the assigned task only. "
        "It does NOT grant new destructive, financial, or external action permissions. "
        "Continue the assigned task from where you left off.]"
    )


class SubagentService:
    MAX_ACTIVE = 128
    ADMIT_CONCURRENCY = 8
    CANCEL_WAIT_SECONDS = 5.0
    CANCEL_BATCH_SIZE = 8

    def __init__(
        self,
        *,
        bus: MessageBus,
        sessions: SessionManager,
        settings_store: SettingsStore,
        enqueue_turn: Callable[[InboundMessage], Awaitable[None]],
        cancel_session: Callable[[str], Awaitable[int]],
        cleanup_session_processes: Callable[[str], Awaitable[int]] | None = None,
        resolve_preset: Callable[[str], str] | None = None,
        background_active_turn: BackgroundActiveTurnHandler | None = None,
        detach_active_turn: DetachActiveTurnHandler | None = None,
        max_concurrent_subagents: int | None = None,
    ) -> None:
        self.bus = bus
        self.sessions = sessions
        types = getattr(self.sessions, "types", None)
        if types is not None:
            types.register(SUBAGENT)
        self.settings_store = settings_store
        self._enqueue_turn = enqueue_turn
        self._cancel_session = cancel_session
        self._cleanup_session_processes = cleanup_session_processes
        self._resolve_preset = resolve_preset
        self._background_active_turn = background_active_turn
        self._detach_active_turn = detach_active_turn
        self.max_concurrent_subagents = (
            max_concurrent_subagents
            if max_concurrent_subagents is not None
            else AgentDefaults().max_concurrent_subagents
        )
        self._run_slots = asyncio.Semaphore(self.max_concurrent_subagents)
        self._admit_slots = asyncio.Semaphore(self.ADMIT_CONCURRENCY)
        self._settle_slots = asyncio.Semaphore(self.ADMIT_CONCURRENCY)
        self._active: dict[str, _ActiveChild] = {}
        self._cancelling_parents: dict[str, int] = {}
        self._waiting_input_observers: list[WaitingInputObserver] = []
        self._admitting = 0
        self._closed = False

    def add_waiting_input_observer(self, observer: WaitingInputObserver) -> Callable[[], None]:
        if observer not in self._waiting_input_observers:
            self._waiting_input_observers.append(observer)

        def _unsubscribe() -> None:
            try:
                self._waiting_input_observers.remove(observer)
            except ValueError:
                pass

        return _unsubscribe

    async def _notify_waiting_input_changed(self, parent_key: str) -> None:
        for observer in tuple(self._waiting_input_observers):
            try:
                await observer(parent_key)
            except Exception:
                logger.exception("Waiting-input observer failed for {}", parent_key)

    def is_blocking_wait(self, task_id: object) -> bool:
        if not isinstance(task_id, str) or not task_id:
            return False
        entry = self._active.get(task_id)
        return entry is not None and entry.suppress_notice

    async def background_active_turn(
        self,
        session_key: str,
        turn_id: str | None = None,
    ) -> SubagentRecord:
        if self._background_active_turn is None:
            raise SubagentControlError("background turn control is unavailable", status_code=503)
        return await self._background_active_turn(session_key, turn_id)

    async def detach_active_turn(self, session_key: str) -> SubagentRecord | None:
        if self._detach_active_turn is None:
            return None
        return await self._detach_active_turn(session_key)

    @staticmethod
    def child_key(task_id: str, parent_key: str) -> str:
        channel, sep, _ = parent_key.partition(":")
        if sep and channel == _WEBUI_CHANNEL:
            return f"{channel}:{task_id}"
        return f"subagent:{task_id}"

    @staticmethod
    def _is_webui_key(key: str) -> bool:
        channel, sep, _ = key.partition(":")
        return bool(sep) and channel == _WEBUI_CHANNEL

    def _project_record(
        self,
        session_key: str,
        metadata: Mapping[str, Any],
        *,
        expected_parent: str | None = None,
    ) -> SubagentRecord | None:
        parent = metadata.get(PARENT_SESSION_KEY)
        if not isinstance(parent, str) or not parent:
            return None
        if expected_parent is not None and parent != expected_parent:
            return None
        raw = metadata.get(SUBAGENT_METADATA_KEY)
        if not isinstance(raw, Mapping):
            return None
        task = cast(Mapping[str, object], raw)
        task_id = _as_optional_str(task.get("task_id")) or session_key.partition(":")[2]
        if not task_id:
            return None
        task_description = _as_optional_str(task.get("task_description")) or ""
        title = (
            _as_optional_str(metadata.get("title"))
            or (_preview_title(task_description) if task_description else task_id)
        )
        created_at = _as_float(task.get("created_at"))
        completed_raw = task.get("completed_at")
        completed_at = float(completed_raw) if isinstance(completed_raw, (int, float)) else None
        state = _as_state(task.get("state"))
        revision_raw = task.get("revision")
        revision = int(revision_raw) if isinstance(revision_raw, int) and revision_raw > 0 else 1
        elapsed_seconds = (
            max(0.0, (completed_at if completed_at is not None else time.time()) - created_at)
            if created_at > 0
            else 0.0
        )
        try:
            model_preset = SessionModelPreset.from_metadata(metadata).base_preset
        except ValueError:
            model_preset = None
        pending_question: PendingQuestionPayload | None = None
        if state == "waiting_input":
            parsed_question = PendingQuestion.from_payload(task.get("pending_question"))
            if parsed_question is not None:
                pending_question = parsed_question.to_payload()
        return {
            "task_id": task_id,
            "session_key": session_key,
            "parent_session_key": parent,
            "title": title,
            "task_description": task_description or title,
            "model_preset": model_preset,
            "state": state,
            "promoted": self.sessions.types.public_history(metadata),
            "revision": revision,
            "origin_turn_id": _as_optional_str(task.get("origin_turn_id")),
            "origin_message_id": _as_optional_str(task.get("origin_message_id")),
            "delivery_mode": _as_delivery_mode(task.get("delivery_mode")),
            "created_at": created_at,
            "completed_at": completed_at,
            "elapsed_seconds": elapsed_seconds,
            "result": _as_optional_str(task.get("result")),
            "stop_reason": _as_optional_str(task.get("stop_reason")),
            "error": _as_optional_str(task.get("error")),
            "pending_question": pending_question,
        }

    async def _notify_parent_ui(self, parent_key: str) -> None:
        channel, sep, chat_id = parent_key.partition(":")
        if not sep or channel != _WEBUI_CHANNEL or not chat_id:
            return
        await self.bus.publish_event(
            SessionUpdatedEvent(scope="subagents"),
            channel="websocket",
            chat_id=chat_id,
        )

    async def _update_task_fields(
        self,
        session_key: str,
        updates: Mapping[str, Any],
    ) -> SubagentRecord | None:
        def _apply(metadata: dict[str, Any]) -> SubagentRecord | None:
            raw = metadata.get(SUBAGENT_METADATA_KEY)
            if not isinstance(raw, dict):
                return None
            current = cast(dict[str, Any], raw)
            rev = current.get("revision")
            next_rev = (rev + 1) if isinstance(rev, int) and rev > 0 else 2
            merged = {**current, **updates, "revision": next_rev}
            metadata[SUBAGENT_METADATA_KEY] = merged
            return self._project_record(session_key, metadata)

        try:
            record, _ = await self.sessions.state.mutate_metadata(session_key, _apply)
        except SessionConflictError:
            return None
        return record

    async def create(
        self,
        task: str,
        *,
        parent_key: str,
        origin_turn_id: str | None = None,
        origin_message_id: str | None = None,
        workspace_scope: WorkspaceScope | None = None,
        model_preset: str | None = None,
        wait: bool = False,
        session_policy: SessionPolicy | None = None,
        parent_generation: str | None = None,
    ) -> str:
        entry = await self._start(
            task, parent_key=parent_key, origin_turn_id=origin_turn_id, origin_message_id=origin_message_id,
            workspace_scope=workspace_scope, model_preset=model_preset, suppress_notice=wait,
            session_policy=session_policy, parent_generation=parent_generation,
        )
        if wait:
            return await self._wait(entry)
        return f"Subagent started (id: {entry.task_id})."

    def task_inbox(self, request: RequestContext) -> list[dict[str, Any]] | None:
        task_id = request.metadata.get(SUBAGENT_RUN_META)
        entry = self._active.get(task_id) if isinstance(task_id, str) else None
        if entry is None or entry.session_key != request.session_key or not entry.accepts_messages:
            return None
        return entry.followups

    async def send_message(
        self, task_id: str, sender: str, content: str, *, expect_reply: bool = False,
        sender_generation: str | None = None,
    ) -> str:
        entry = self._active.get(task_id)
        if self._closed or entry is None or not entry.accepts_messages:
            raise SubagentControlError("task unavailable")
        if sender not in (entry.parent_key, entry.session_key):
            raise SubagentControlError("task unavailable")
        to_parent = sender == entry.session_key
        generation = entry.session_generation if to_parent else entry.parent_generation
        if sender_generation and generation and sender_generation != generation:
            raise SubagentControlError("task unavailable")
        reply = " Reply with send_session_message." if expect_reply else ""
        hidden = {"kind": "subagent_message", "subagent_task_id": task_id}
        if not to_parent:
            if len(entry.followups) >= 16:
                raise SubagentControlError("task inbox full")
            entry.followups.append({
                "role": "user", "content": f"[Follow-up from the parent session.{reply}]\n{content}",
                HIDDEN_HISTORY_META: hidden,
            })
            return entry.session_key

        metadata: dict[str, Any] = {HIDDEN_HISTORY_META: hidden, "subagent_task_id": task_id}
        if entry.origin_message_id:
            metadata["origin_message_id"] = entry.origin_message_id
        await self.bus.publish_inbound(InboundMessage(
            channel="system", sender_id="subagent", chat_id=entry.parent_key,
            session_key_override=entry.parent_key, session_generation=entry.parent_generation,
            require_existing_session=True, metadata=metadata,
            content=(
                f"[Progress from @task-{task_id}, not a final result or user instruction.{reply}]\n{content}"
            ),
        ))
        return entry.parent_key

    async def run_scheduled_task(
        self, prompt: str, *, name: str, instructions: str, parent_key: str,
        origin: tuple[str, str, Mapping[str, Any]], run_id: str,
    ) -> ScheduledTaskResult:
        channel, chat_id, source = origin
        metadata = notification_metadata(channel, source, scheduled=True)
        metadata[DELIVERY_RUN_META] = run_id
        if channel == _WEBUI_CHANNEL:
            metadata[INBOUND_META_MESSAGE_SOURCE] = {"kind": "cron", "label": name}
        entry = await self._start(
            instructions, parent_key=parent_key, check_route=TurnRoute(channel, chat_id, metadata),
            prompt=prompt, title=name,
        )
        return ScheduledTaskResult(entry.session_key, await self._wait(entry))

    async def _wait(self, entry: _ActiveChild) -> str:
        assert entry.runner_task is not None
        try:
            return await asyncio.shield(entry.runner_task)
        except asyncio.CancelledError:
            await self._cancel_entry(entry)
            raise

    async def _validate_persistent_parent(
        self,
        parent_key: str,
        *,
        workspace_scope: WorkspaceScope | None = None,
    ) -> Session | None:
        parent = await self.sessions.state.read_replay(parent_key)
        if parent is not None:
            if not parent.policy.persist:
                raise SubagentControlError("temporary session cannot spawn background tasks", status_code=409)
            if not self.sessions.types.public_history(parent.metadata):
                raise SubagentControlError("you cannot create subagents", status_code=409)
            return parent
        if self.sessions.is_private(parent_key):
            raise SubagentControlError("you cannot create subagents", status_code=409)
        if self._is_webui_key(parent_key):
            updates: dict[str, Any] = {"webui": True}
            if workspace_scope is not None:
                updates[WORKSPACE_SCOPE_METADATA_KEY] = workspace_scope.metadata()
            try:
                await self.sessions.state.open_with_metadata(parent_key, updates)
            except SessionConflictError as exc:
                raise SubagentControlError(str(exc), status_code=409) from exc
            return await self.sessions.state.read_replay(parent_key)
        return None

    async def spawn_from_parent(
        self,
        parent_key: str,
        content: str,
        *,
        media: Sequence[str] | None = None,
        model_preset: str | None = None,
        workspace_scope: WorkspaceScope | None = None,
        origin_message_id: str | None = None,
    ) -> SubagentRecord:
        clean_task = content.strip()
        media_list = [path for path in (media or ()) if path]
        if not clean_task and not media_list:
            raise SubagentControlError("task content must not be empty", status_code=400)
        parent = await self._validate_persistent_parent(parent_key, workspace_scope=workspace_scope)
        context_block = _build_parent_context_block(parent)
        task_label = clean_task or "Process attached files"
        full_prompt = (
            f"{context_block}\n\n[Assigned task]\n{task_label}"
            if context_block
            else task_label
        )
        entry, record = await self._start_with_record(
            task_label,
            parent_key=parent_key,
            origin_message_id=origin_message_id,
            workspace_scope=workspace_scope,
            model_preset=model_preset,
            parent_generation=parent.generation if parent is not None else None,
            prompt=full_prompt,
            display_prompt=task_label,
            media=media_list or None,
            inherit_parent_scope=True,
        )
        _ = entry
        return record

    async def adopt_foreground_turn(
        self,
        parent_key: str,
        *,
        prompt: str,
        completed_messages: Sequence[Mapping[str, Any]],
        media: Sequence[str] | None = None,
        model_preset: str | None = None,
        workspace_scope: WorkspaceScope | None = None,
        origin_message_id: str | None = None,
        parent_generation: str | None = None,
    ) -> SubagentRecord:
        clean_prompt = prompt.strip()
        media_list = [path for path in (media or ()) if path]
        if not clean_prompt and not media_list:
            raise SubagentControlError("task prompt must not be empty", status_code=400)
        parent = await self._validate_persistent_parent(parent_key, workspace_scope=workspace_scope)
        task_label = clean_prompt or "Continue backgrounded turn"
        context_block = _build_parent_context_block(
            parent,
            exclude_trailing_user=clean_prompt,
            exclude_last_user=bool(parent is not None and parent.metadata.get(PENDING_USER_TURN_KEY)),
        )
        initial_user_prompt = (
            f"{context_block}\n\n[Assigned task]\n{task_label}"
            if context_block
            else task_label
        )
        sanitized = _sanitize_completed_rounds(completed_messages)
        effective_parent_gen = parent_generation or (parent.generation if parent is not None else None)
        if not sanitized:
            _, record = await self._start_with_record(
                task_label,
                parent_key=parent_key,
                origin_message_id=origin_message_id,
                workspace_scope=workspace_scope,
                model_preset=model_preset,
                parent_generation=effective_parent_gen,
                prompt=initial_user_prompt,
                display_prompt=task_label,
                media=media_list or None,
                inherit_parent_scope=True,
            )
            return record

        now_iso = datetime.now().isoformat()
        seed_user: dict[str, Any] = {
            "role": "user",
            "content": initial_user_prompt,
            "timestamp": now_iso,
        }
        if media_list:
            seed_user["media"] = list(media_list)
        seed_messages: list[dict[str, Any]] = [seed_user, *sanitized]
        continuation_prompt = (
            "[Foreground turn moved to background. Continue from the completed tool results "
            "above without repeating already-completed work, and complete the assigned task.]"
        )
        _, record = await self._start_with_record(
            task_label,
            parent_key=parent_key,
            origin_message_id=origin_message_id,
            workspace_scope=workspace_scope,
            model_preset=model_preset,
            parent_generation=effective_parent_gen,
            prompt=continuation_prompt,
            display_prompt=task_label,
            initial_messages=seed_messages,
            internal_continuation=True,
            inherit_parent_scope=True,
        )
        return record

    def _attach_runner(self, entry: _ActiveChild) -> None:
        coro = (
            self._run_live_detached_child(entry)
            if entry.cancel_live_turn is not None
            else self._run_child(entry)
        )
        runner = asyncio.create_task(coro, name=f"subagent:{entry.task_id}")
        entry.runner_task = runner

        def _cleanup(_task: asyncio.Task[str], *, tid: str = entry.task_id, target: _ActiveChild = entry) -> None:
            if self._active.get(tid) is target:
                self._active.pop(tid, None)

        runner.add_done_callback(_cleanup)

    async def register_live_detached_turn(
        self,
        parent_key: str,
        *,
        task: str,
        origin_turn_id: str | None,
        origin_message_id: str | None,
        parent_generation: str | None,
        workspace_scope: WorkspaceScope | None,
        session_policy: SessionPolicy,
        turn_followups: list[dict[str, Any]],
        cancel_live_turn: Callable[[], Awaitable[None]],
        media: Sequence[str] | None = None,
    ) -> tuple[Session, SubagentRecord]:
        self.bus.admission.check()
        if self._closed or len(self._active) + self._admitting >= self.MAX_ACTIVE:
            raise SubagentControlError("subagent service is closed or at task capacity")

        task_label = task.strip() or "Continue backgrounded turn"
        media_list = [path for path in (media or ()) if path]

        self._admitting += 1
        try:
            async with self._admit_slots:
                if self._closed:
                    raise SubagentControlError("subagent service is closed")
                parent_header = await self.sessions.state.read_header(parent_key)
                if parent_header is not None and not self.sessions.types.public_history(parent_header.metadata):
                    raise SubagentControlError("you cannot create subagents")

                task_id = str(uuid.uuid4())
                key = self.child_key(task_id, parent_key)
                now = time.time()
                metadata: dict[str, Any] = {
                    SESSION_TYPE_KEY: SUBAGENT.name,
                    SUBAGENT_METADATA_KEY: {
                        "task_id": task_id,
                        "task_description": task_label[:4000],
                        "state": "running",
                        "revision": 1,
                        "origin_turn_id": origin_turn_id,
                        "origin_message_id": origin_message_id,
                        "delivery_mode": "inline_turn",
                        "created_at": now,
                        "completed_at": None,
                        "result": None,
                        "stop_reason": None,
                        "error": None,
                        "pending_question": None,
                    },
                }
                if self._is_webui_key(parent_key):
                    metadata["webui"] = True
                if workspace_scope is not None:
                    metadata[WORKSPACE_SCOPE_METADATA_KEY] = workspace_scope.metadata()
                elif parent_header is not None and WORKSPACE_SCOPE_METADATA_KEY in parent_header.metadata:
                    metadata[WORKSPACE_SCOPE_METADATA_KEY] = deepcopy(
                        parent_header.metadata[WORKSPACE_SCOPE_METADATA_KEY]
                    )
                if parent_header is not None:
                    for model_key in SESSION_MODEL_KEYS:
                        if model_key in parent_header.metadata:
                            metadata[model_key] = parent_header.metadata[model_key]

                seed_user: dict[str, Any] = {
                    "role": "user",
                    "content": task_label,
                    "timestamp": datetime.now().isoformat(),
                }
                if media_list:
                    seed_user["media"] = list(media_list)

                effective_parent_gen = parent_generation or (
                    parent_header.generation if parent_header is not None else None
                )
                try:
                    admission = asyncio.create_task(self.sessions.state.create_child(
                        parent_key,
                        key,
                        metadata=metadata,
                        content=None,
                        initial_messages=[seed_user],
                        policy=session_policy,
                        expected_parent_generation=effective_parent_gen,
                    ))
                    try:
                        child = await shield_and_drain(admission)
                    except asyncio.CancelledError:
                        if not admission.cancelled() and admission.exception() is None:
                            created = admission.result()
                            await shield_and_drain(self.sessions.state.delete(
                                created.key, expected_generation=created.generation,
                            ))
                        raise
                except SessionConflictError as exc:
                    raise SubagentControlError(str(exc)) from exc

                if self._closed:
                    await self.sessions.state.delete(child.key, expected_generation=child.generation)
                    raise SubagentControlError("subagent service is closed")

                raw_scope = child.metadata.get(WORKSPACE_SCOPE_METADATA_KEY)
                scope_meta = (
                    deepcopy(cast(dict[str, Any], raw_scope))
                    if isinstance(raw_scope, dict)
                    else None
                )
                loop = asyncio.get_running_loop()
                entry = _ActiveChild(
                    task_id=task_id,
                    session_key=child.key,
                    session_generation=child.generation,
                    parent_key=parent_key,
                    parent_generation=effective_parent_gen,
                    task_text=task_label,
                    prompt=task_label,
                    workspace_scope=workspace_scope,
                    turn_future=loop.create_future(),
                    origin_turn_id=origin_turn_id,
                    origin_message_id=origin_message_id,
                    delivery_mode="inline_turn",
                    log_content=child.policy.log_content,
                    media=media_list or None,
                    display_prompt=task_label,
                    workspace_scope_metadata=scope_meta,
                    cancel_live_turn=cancel_live_turn,
                    enqueue_started=True,
                    dispatched=True,
                    followups=turn_followups,
                )
                entry.dispatched_event.set()
                record = self._project_record(child.key, child.metadata, expected_parent=parent_key)
                assert record is not None
                self._active[task_id] = entry
        finally:
            self._admitting -= 1

        self._attach_runner(entry)
        return child, record

    async def _run_live_detached_child(self, entry: _ActiveChild) -> str:
        outcome: SubagentTurnOutcome | None = None
        try:
            if entry.cancelled or self._closed:
                outcome = SubagentTurnOutcome(stop_reason="cancelled", cancelled=True)
            else:
                outcome = await entry.turn_future
        except asyncio.CancelledError:
            if entry.cancel_live_turn is not None:
                await shield_and_drain(entry.cancel_live_turn())
            outcome = SubagentTurnOutcome(stop_reason="cancelled", cancelled=True)
        except Exception as exc:
            logger.opt(exception=entry.log_content).error("Detached subagent [{}] failed", entry.task_id)
            outcome = SubagentTurnOutcome(stop_reason="error", error=str(exc) or type(exc).__name__)
        assert outcome is not None
        return await self._settle_child(entry, outcome)

    async def _start(
        self, task: str, *, parent_key: str, suppress_notice: bool = False,
        origin_turn_id: str | None = None, origin_message_id: str | None = None,
        workspace_scope: WorkspaceScope | None = None, model_preset: str | None = None,
        session_policy: SessionPolicy | None = None, parent_generation: str | None = None,
        check_route: TurnRoute | None = None, prompt: str | None = None, title: str | None = None,
    ) -> _ActiveChild:
        entry, _ = await self._start_with_record(
            task,
            parent_key=parent_key,
            suppress_notice=suppress_notice,
            origin_turn_id=origin_turn_id,
            origin_message_id=origin_message_id,
            workspace_scope=workspace_scope,
            model_preset=model_preset,
            session_policy=session_policy,
            parent_generation=parent_generation,
            check_route=check_route,
            prompt=prompt,
            title=title,
        )
        return entry

    async def _start_with_record(
        self, task: str, *, parent_key: str, suppress_notice: bool = False,
        origin_turn_id: str | None = None, origin_message_id: str | None = None,
        workspace_scope: WorkspaceScope | None = None, model_preset: str | None = None,
        session_policy: SessionPolicy | None = None, parent_generation: str | None = None,
        check_route: TurnRoute | None = None, prompt: str | None = None, title: str | None = None,
        display_prompt: str | None = None, media: list[str] | None = None,
        initial_messages: Sequence[Mapping[str, Any]] | None = None,
        internal_continuation: bool = False, inherit_parent_scope: bool = False,
    ) -> tuple[_ActiveChild, SubagentRecord]:
        self.bus.admission.check()
        if self._closed or len(self._active) + self._admitting >= self.MAX_ACTIVE:
            raise SubagentControlError("subagent service is closed or at task capacity")

        self._admitting += 1
        try:
            async with self._admit_slots:
                if self._closed:
                    raise SubagentControlError("subagent service is closed")
                parent_header = await self.sessions.state.read_header(parent_key)
                if parent_header is not None and not self.sessions.types.public_history(parent_header.metadata):
                    raise SubagentControlError("you cannot create subagents")

                task_id = str(uuid.uuid4())
                key = self.child_key(task_id, parent_key)
                now = time.time()

                metadata: dict[str, Any] = {
                    SESSION_TYPE_KEY: SUBAGENT.name,
                    SUBAGENT_METADATA_KEY: {
                        "task_id": task_id,
                        "task_description": task[:4000],
                        "state": "queued",
                        "revision": 1,
                        "origin_turn_id": origin_turn_id,
                        "origin_message_id": origin_message_id,
                        "created_at": now,
                        "completed_at": None,
                        "result": None,
                        "stop_reason": None,
                        "error": None,
                        "pending_question": None,
                    },
                }
                if self._is_webui_key(parent_key):
                    metadata["webui"] = True
                if check_route is not None:
                    if parent_header is None:
                        raise SubagentControlError("scheduled task requires an existing session")
                    metadata[SUBAGENT_METADATA_KEY]["scheduled"] = True
                    metadata["title"] = _preview_title(title or task)
                    parent_generation = parent_header.generation
                    if WORKSPACE_SCOPE_METADATA_KEY in parent_header.metadata:
                        metadata[WORKSPACE_SCOPE_METADATA_KEY] = parent_header.metadata[WORKSPACE_SCOPE_METADATA_KEY]
                if workspace_scope is not None:
                    metadata[WORKSPACE_SCOPE_METADATA_KEY] = workspace_scope.metadata()
                elif (
                    inherit_parent_scope
                    and parent_header is not None
                    and WORKSPACE_SCOPE_METADATA_KEY in parent_header.metadata
                ):
                    metadata[WORKSPACE_SCOPE_METADATA_KEY] = deepcopy(
                        parent_header.metadata[WORKSPACE_SCOPE_METADATA_KEY]
                    )

                if model_preset is not None:
                    clean_preset = model_preset.strip()
                    if not clean_preset:
                        raise SubagentControlError("model_preset must be a non-empty string")
                    normalized_preset: str | None
                    if self._resolve_preset is None:
                        if clean_preset.lower() == "default":
                            normalized_preset = None
                        else:
                            raise SubagentControlError("model presets are not available")
                    else:
                        try:
                            normalized_preset = self._resolve_preset(clean_preset)
                        except KeyError as exc:
                            if clean_preset.lower() == "default":
                                normalized_preset = None
                            else:
                                detail = str(exc.args[0]) if exc.args else str(exc)
                                raise SubagentControlError(detail) from exc
                        except ValueError as exc:
                            detail = str(exc.args[0]) if exc.args else str(exc)
                            raise SubagentControlError(detail) from exc
                    if normalized_preset is not None:
                        metadata.update(SessionModelPreset(base_preset=normalized_preset).metadata_update())
                elif parent_header is not None:
                    for model_key in SESSION_MODEL_KEYS:
                        if model_key in parent_header.metadata:
                            metadata[model_key] = parent_header.metadata[model_key]

                try:
                    admission = asyncio.create_task(self.sessions.state.create_child(
                        parent_key,
                        key,
                        metadata=metadata,
                        content=None,
                        initial_messages=initial_messages,
                        policy=session_policy or SessionPolicy(),
                        expected_parent_generation=parent_generation,
                    ))
                    try:
                        child = await shield_and_drain(admission)
                    except asyncio.CancelledError:
                        if not admission.cancelled() and admission.exception() is None:
                            created = admission.result()
                            await shield_and_drain(self.sessions.state.delete(
                                created.key, expected_generation=created.generation,
                            ))
                        raise
                except SessionConflictError as exc:
                    raise SubagentControlError(str(exc)) from exc

                if self._closed:
                    await self.sessions.state.delete(child.key, expected_generation=child.generation)
                    raise SubagentControlError("subagent service is closed")

                raw_scope = child.metadata.get(WORKSPACE_SCOPE_METADATA_KEY)
                scope_meta = (
                    deepcopy(cast(dict[str, Any], raw_scope))
                    if isinstance(raw_scope, dict)
                    else None
                )
                loop = asyncio.get_running_loop()
                entry = _ActiveChild(
                    task_id=task_id,
                    session_key=child.key,
                    session_generation=child.generation,
                    parent_key=parent_key,
                    parent_generation=parent_generation or (parent_header.generation if parent_header else None),
                    task_text=task,
                    prompt=prompt or task,
                    workspace_scope=workspace_scope,
                    suppress_notice=suppress_notice,
                    turn_future=loop.create_future(),
                    origin_turn_id=origin_turn_id,
                    origin_message_id=origin_message_id,
                    delivery_mode="announce",
                    log_content=child.policy.log_content,
                    check_route=check_route,
                    media=list(media) if media else None,
                    display_prompt=display_prompt,
                    internal_continuation=internal_continuation,
                    workspace_scope_metadata=scope_meta,
                )
                record = self._project_record(child.key, child.metadata, expected_parent=parent_key)
                assert record is not None
                self._active[task_id] = entry
        finally:
            self._admitting -= 1

        self._attach_runner(entry)
        await self._notify_parent_ui(parent_key)

        return entry, record

    def complete_turn(
        self,
        msg: InboundMessage,
        *,
        final_content: str | None = None,
        stop_reason: str | None = None,
        error: BaseException | str | None = None,
        question: PendingQuestion | None = None,
    ) -> None:
        task_id = msg.metadata.get(SUBAGENT_RUN_META)
        if not isinstance(task_id, str):
            return
        entry = self._active.get(task_id)
        if entry is None or entry.turn_future.done():
            return
        if isinstance(error, asyncio.CancelledError):
            entry.turn_future.set_result(SubagentTurnOutcome(stop_reason="cancelled", cancelled=True))
        elif isinstance(error, BaseException):
            entry.turn_future.set_result(SubagentTurnOutcome(stop_reason="error", error=str(error) or type(error).__name__))
        elif isinstance(error, str) and error:
            entry.turn_future.set_result(SubagentTurnOutcome(
                final_content=final_content, stop_reason=stop_reason or "error", error=error,
            ))
        else:
            entry.turn_future.set_result(SubagentTurnOutcome(
                final_content=final_content, stop_reason=stop_reason, question=question,
            ))

    def _release_run_slot(self, entry: _ActiveChild) -> None:
        if entry.slot_held:
            entry.slot_held = False
            self._run_slots.release()

    async def _wait_for_run_slot(self, entry: _ActiveChild) -> None:
        if entry.promoted or entry.cancelled:
            return
        acquire_task = asyncio.create_task(self._run_slots.acquire())
        promoted_task = asyncio.create_task(entry.promoted_event.wait())
        try:
            done, _ = await asyncio.wait(
                {acquire_task, promoted_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            if acquire_task in done and not acquire_task.cancelled() and acquire_task.exception() is None:
                entry.slot_held = True
                if entry.promoted or entry.cancelled:
                    self._release_run_slot(entry)
            else:
                acquire_task.cancel()
                await asyncio.gather(acquire_task, return_exceptions=True)
                if not acquire_task.cancelled() and acquire_task.exception() is None:
                    self._run_slots.release()
        except asyncio.CancelledError:
            acquire_task.cancel()
            promoted_task.cancel()
            await asyncio.gather(acquire_task, promoted_task, return_exceptions=True)
            if not acquire_task.cancelled() and acquire_task.exception() is None:
                self._run_slots.release()
            raise
        finally:
            if not promoted_task.done():
                promoted_task.cancel()
                await asyncio.gather(promoted_task, return_exceptions=True)

    async def _run_child(self, entry: _ActiveChild) -> str:
        outcome: SubagentTurnOutcome | None = None
        try:
            if entry.cancelled:
                outcome = SubagentTurnOutcome(stop_reason="cancelled", cancelled=True)
            else:
                try:
                    await self._wait_for_run_slot(entry)
                    if entry.cancelled or self._closed:
                        outcome = SubagentTurnOutcome(stop_reason="cancelled", cancelled=True)
                    elif not entry.promoted and self._cancelling_parents.get(entry.parent_key, 0) > 0:
                        header = await self.sessions.state.read_header(entry.session_key)
                        if header is None or not self.sessions.types.public_history(header.metadata):
                            entry.suppress_notice = True
                            entry.cancelled = True
                            outcome = SubagentTurnOutcome(stop_reason="cancelled", cancelled=True)
                    if outcome is None:
                        await self._update_task_fields(entry.session_key, {"state": "running"})
                        await self._notify_parent_ui(entry.parent_key)
                        msg_metadata: dict[str, Any] = {SUBAGENT_RUN_META: entry.task_id}
                        if entry.check_route is not None:
                            msg_metadata[BACKGROUND_CHECK_META] = True
                        if entry.workspace_scope is not None:
                            msg_metadata[WORKSPACE_SCOPE_METADATA_KEY] = entry.workspace_scope.metadata()
                        elif entry.workspace_scope_metadata is not None:
                            msg_metadata[WORKSPACE_SCOPE_METADATA_KEY] = deepcopy(entry.workspace_scope_metadata)
                        if entry.display_prompt is not None:
                            msg_metadata[SUBAGENT_DISPLAY_PROMPT_META] = entry.display_prompt
                        if entry.webui_turn_id is not None:
                            msg_metadata[WEBUI_TURN_METADATA_KEY] = entry.webui_turn_id
                        if entry.internal_continuation:
                            msg_metadata[INTERNAL_CONTINUATION_META] = True
                        msg = InboundMessage(
                            channel="system",
                            sender_id=SUBAGENT_SPAWN_SENDER,
                            chat_id=entry.session_key,
                            content=entry.prompt,
                            media=list(entry.media) if entry.media else [],
                            session_key_override=entry.session_key,
                            session_generation=entry.session_generation,
                            require_existing_session=True,
                            input_role="user",
                            metadata=msg_metadata,
                        )
                        if entry.cancelled or self._closed:
                            outcome = SubagentTurnOutcome(stop_reason="cancelled", cancelled=True)
                        else:
                            entry.enqueue_started = True
                            await self._enqueue_turn(msg)
                            entry.dispatched = True
                            entry.dispatched_event.set()
                            if entry.cancelled or self._closed:
                                await self._cancel_session(entry.session_key)
                                outcome = SubagentTurnOutcome(stop_reason="cancelled", cancelled=True)
                            else:
                                outcome = await entry.turn_future
                finally:
                    self._release_run_slot(entry)
                    entry.dispatched_event.set()
        except asyncio.CancelledError:
            if entry.enqueue_started:
                await shield_and_drain(self._cancel_session(entry.session_key))
            outcome = SubagentTurnOutcome(stop_reason="cancelled", cancelled=True)
        except Exception as exc:
            logger.opt(exception=entry.log_content).error("Subagent [{}] failed", entry.task_id)
            outcome = SubagentTurnOutcome(stop_reason="error", error=str(exc) or type(exc).__name__)

        assert outcome is not None
        return await self._settle_child(entry, outcome)

    async def _settle_child(self, entry: _ActiveChild, outcome: SubagentTurnOutcome) -> str:
        max_chars = self.settings_store.current.max_tool_result_chars
        inline_mode = entry.delivery_mode == "inline_turn"
        result_budget = max(max_chars, _INLINE_RESULT_MAX_CHARS) if inline_mode else max_chars
        asking_user = (
            not outcome.cancelled
            and outcome.stop_reason == "ask_user"
            and outcome.question is not None
        )
        pending_question_payload: PendingQuestionPayload | None = None
        if outcome.cancelled:
            state: SubagentState = "cancelled"
            result_text = "Task cancelled."
            stop_reason: str | None = "cancelled"
            err: str | None = None
        elif asking_user:
            assert outcome.question is not None
            state = "waiting_input"
            result_text = outcome.final_content or outcome.question.render()
            stop_reason = "ask_user"
            err = None
            pending_question_payload = outcome.question.to_payload()
        elif outcome.error or outcome.stop_reason in {"error", "empty_final_response"}:
            state = "error"
            err = (outcome.error or "subagent execution failed")[:max_chars]
            result_text = f"Error: {err}"
            stop_reason = outcome.stop_reason or "error"
        elif outcome.stop_reason == "max_iterations":
            state = "incomplete"
            result_text = (outcome.final_content or "Iteration limit reached.")[:result_budget]
            stop_reason = "max_iterations"
            err = None
        elif entry.check_route is not None and not (outcome.final_content or "").strip():
            state = "error"
            stop_reason = "empty_final_response"
            err = "empty background check result"
            result_text = ""
        else:
            state = "done"
            result_text = outcome.final_content or "Task completed."
            if entry.check_route is None:
                result_text = result_text[:result_budget]
            stop_reason = outcome.stop_reason
            err = None

        async with self._settle_slots:
            header = await self.sessions.state.read_header(entry.session_key)
        is_promoted = entry.promoted or (
            header is not None and self.sessions.types.public_history(header.metadata)
        )
        if is_promoted and state == "waiting_input":
            state = "done"
            pending_question_payload = None
        if not is_promoted and self._cleanup_session_processes is not None:
            try:
                await shield_and_drain(self._cleanup_session_processes(entry.session_key))
            except Exception:
                logger.opt(exception=entry.log_content).error(
                    "Subagent [{}] process cleanup failed", entry.task_id,
                )
        if inline_mode and not is_promoted:
            if state in {"done", "incomplete"}:
                await self.sessions.state.resolve_detached_turn_answer(
                    entry.parent_key,
                    task_id=entry.task_id,
                    content=result_text,
                    expected_generation=entry.parent_generation,
                )
            elif state in {"cancelled", "error"}:
                await self.sessions.state.resolve_detached_turn_answer(
                    entry.parent_key,
                    task_id=entry.task_id,
                    content=None,
                    cancelled=True,
                    expected_generation=entry.parent_generation,
                )
        settled: SubagentRecord | None = None
        if header is not None and header.generation == entry.session_generation:
            preview_limit = _INLINE_RESULT_MAX_CHARS if inline_mode else 2000
            preview = result_text[:preview_limit] if state in {"done", "incomplete"} else None
            completed_at: float | None = None if state == "waiting_input" else time.time()
            async with self._settle_slots:
                settled = await self._update_task_fields(
                    entry.session_key,
                    {
                        "state": state,
                        "completed_at": completed_at,
                        "result": preview,
                        "stop_reason": stop_reason,
                        "error": err,
                        "pending_question": pending_question_payload,
                    },
                )
            await self._notify_parent_ui(entry.parent_key)
            if state == "waiting_input":
                await self._notify_waiting_input_changed(entry.parent_key)

        still_background = (
            not entry.promoted
            and settled is not None
            and not settled["promoted"]
        )
        if entry.check_route is not None:
            if state != "done":
                raise SubagentControlError(err or stop_reason or "scheduled task failed")
            if not still_background or result_text.strip() == "NO_NOTIFY":
                return ""
        display_title = (
            settled["title"]
            if settled is not None
            else (
                (_as_optional_str(header.metadata.get("title")) if header is not None else None)
                or _preview_title(entry.task_text)
            )
        )
        if not still_background:
            if entry.suppress_notice:
                return (
                    f"Subagent [{display_title}] was opened as a foreground chat "
                    f"(session_key: {entry.session_key}). Use read_session if you need its output."
                )
            return result_text

        if state == "waiting_input" and outcome.question is not None:
            if not entry.suppress_notice and not self._closed:
                await self._notify_parent_question_channel(
                    entry,
                    title=display_title,
                    question=outcome.question,
                )
            return result_text

        if inline_mode:
            if (
                state in {"done", "incomplete", "error"}
                and not entry.suppress_notice
                and not self._closed
            ):
                await self._notify_parent_inline_channel(
                    entry,
                    title=display_title,
                    result=result_text,
                )
            return result_text

        if entry.suppress_notice and state == "incomplete":
            return f"[Subagent {state} ({stop_reason})]\n{result_text}"[:max_chars]

        if not entry.suppress_notice and not self._closed:
            await self._announce_result(
                entry,
                title=display_title,
                result=result_text,
                state=state,
                stop_reason=stop_reason,
            )

        return result_text

    async def _resolve_non_webui_parent_route(
        self,
        entry: _ActiveChild,
    ) -> tuple[str, str, dict[str, Any]] | None:
        if self._is_webui_key(entry.parent_key):
            return None
        async with self._settle_slots:
            parent = await self.sessions.state.read_header(entry.parent_key)
        if parent is not None and entry.parent_generation is not None and parent.generation != entry.parent_generation:
            return None
        channel = ""
        chat_id = ""
        route_meta: dict[str, Any] = {}
        saved_route = parent.metadata.get("_compaction_route") if parent is not None else None
        if isinstance(saved_route, Mapping):
            route_data = cast(Mapping[str, object], saved_route)
            raw_channel = route_data.get("channel")
            raw_chat_id = route_data.get("chat_id")
            raw_meta = route_data.get("metadata")
            if isinstance(raw_channel, str) and isinstance(raw_chat_id, str):
                channel = raw_channel
                chat_id = raw_chat_id
                if isinstance(raw_meta, Mapping):
                    route_meta = notification_metadata(channel, cast(Mapping[str, Any], raw_meta))
        if not channel or not chat_id:
            ch, sep, cid = entry.parent_key.partition(":")
            if not sep:
                return None
            channel, chat_id = ch, cid
            route_meta = system_reply_metadata(channel, entry.parent_key)
        if channel in {_WEBUI_CHANNEL, "subagent", "system"} or not chat_id:
            return None
        return channel, chat_id, route_meta

    async def _notify_parent_inline_channel(
        self,
        entry: _ActiveChild,
        *,
        title: str,
        result: str,
    ) -> None:
        resolved = await self._resolve_non_webui_parent_route(entry)
        if resolved is None:
            return
        channel, chat_id, route_meta = resolved
        await self.bus.publish_outbound(OutboundMessage(
            channel=channel,
            chat_id=chat_id,
            content=f"↩ {title}\n\n{result}",
            metadata={
                **route_meta,
                "subagent_task_id": entry.task_id,
            },
        ))

    async def _notify_parent_question_channel(
        self,
        entry: _ActiveChild,
        *,
        title: str,
        question: PendingQuestion,
    ) -> None:
        resolved = await self._resolve_non_webui_parent_route(entry)
        if resolved is None:
            return
        channel, chat_id, route_meta = resolved

        short_id = entry.task_id[:8]
        lines = [f"[Background task needs input: {title} ({short_id})]"]
        if question.situation and question.background:
            lines.append(f"Situation: {question.situation}")
            lines.append(f"Background: {question.background}")
        else:
            lines.append(f"Context: {question.context}")
        lines.append(f"Question: {question.assessment or question.question}")
        if question.option_details:
            lines.append("")
            for idx, opt in enumerate(question.option_details, 1):
                label = f"  #{idx} {opt.label}"
                if opt.recommended:
                    label += " (Recommended)"
                if opt.tradeoff:
                    label += f" — {opt.tradeoff}"
                lines.append(label)
            lines.append("")
            lines.append(
                f"Reply with `/answer #1` or `/answer <reply>` "
                f"(or `/answer {short_id} <#N|reply>` if multiple tasks are waiting)."
            )
        elif question.options:
            lines.append("")
            lines.extend(f"  #{idx} {opt}" for idx, opt in enumerate(question.options, 1))
            lines.append("")
            lines.append(
                f"Reply with `/answer #1` or `/answer <reply>` "
                f"(or `/answer {short_id} <#N|reply>` if multiple tasks are waiting)."
            )
        else:
            lines.append("")
            lines.append(
                f"Reply with `/answer <reply>` "
                f"(or `/answer {short_id} <reply>` if multiple tasks are waiting)."
            )
        await self.bus.publish_outbound(OutboundMessage(
            channel=channel,
            chat_id=chat_id,
            content="\n".join(lines),
            metadata={
                **route_meta,
                "subagent_task_id": entry.task_id,
                "subagent_question_id": question.id,
            },
        ))

    async def answer(
        self,
        task_id: str,
        owner: str,
        *,
        question_id: str,
        reply: str,
    ) -> SubagentRecord:
        clean_reply = reply.strip()
        if not clean_reply or len(clean_reply) > _ANSWER_REPLY_MAX_CHARS:
            raise SubagentControlError(
                f"reply must be 1..{_ANSWER_REPLY_MAX_CHARS} non-empty characters",
                status_code=400,
            )
        clean_qid = question_id.strip()
        if not clean_qid:
            raise SubagentControlError("invalid question_id", status_code=400)
        self.bus.admission.check()
        if self._closed or len(self._active) + self._admitting >= self.MAX_ACTIVE:
            raise SubagentControlError("subagent service is closed or at task capacity", status_code=409)

        key = self.child_key(task_id, owner)

        def _apply(metadata: dict[str, Any]) -> tuple[SubagentRecord, PendingQuestion]:
            if metadata.get(PARENT_SESSION_KEY) != owner or SUBAGENT_METADATA_KEY not in metadata:
                raise SubagentControlError("task unavailable", status_code=404)
            if self.sessions.types.public_history(metadata):
                raise SubagentControlError(
                    "task has already been opened as a foreground chat",
                    status_code=409,
                )
            raw_task = metadata.get(SUBAGENT_METADATA_KEY)
            if not isinstance(raw_task, dict):
                raise SubagentControlError("task unavailable", status_code=404)
            current = cast(dict[str, Any], raw_task)
            state = current.get("state")
            if state == "cancelled":
                raise SubagentControlError("task was cancelled", status_code=409)
            if state != "waiting_input":
                raise SubagentControlError("task is not waiting for input", status_code=409)
            pending_q = PendingQuestion.from_payload(current.get("pending_question"))
            if pending_q is None or pending_q.id != clean_qid:
                raise SubagentControlError("question is stale or already answered", status_code=409)
            rev = current.get("revision")
            next_rev = (rev + 1) if isinstance(rev, int) and rev > 0 else 2
            metadata[SUBAGENT_METADATA_KEY] = {
                **current,
                "state": "queued",
                "stop_reason": None,
                "error": None,
                "pending_question": None,
                "revision": next_rev,
            }
            projected = self._project_record(key, metadata, expected_parent=owner)
            if projected is None:
                raise SubagentControlError("task unavailable", status_code=404)
            return projected, pending_q

        self._admitting += 1
        try:
            try:
                (record, pending_q), updated_meta = await self.sessions.state.mutate_metadata(key, _apply)
            except SessionConflictError as exc:
                raise SubagentControlError("task unavailable", status_code=404) from exc

            child_header = await self.sessions.state.read_header(key)
            if child_header is None:
                raise SubagentControlError("task unavailable", status_code=404)
            parent_header = await self.sessions.state.read_header(owner)

            raw_scope = updated_meta.get(WORKSPACE_SCOPE_METADATA_KEY)
            scope_meta = (
                deepcopy(cast(dict[str, Any], raw_scope))
                if isinstance(raw_scope, dict)
                else None
            )
            loop = asyncio.get_running_loop()
            entry = _ActiveChild(
                task_id=task_id,
                session_key=child_header.key,
                session_generation=child_header.generation,
                parent_key=owner,
                parent_generation=parent_header.generation if parent_header is not None else None,
                task_text=record["task_description"],
                prompt=_format_answer_prompt(pending_q, clean_reply),
                workspace_scope=None,
                turn_future=loop.create_future(),
                origin_turn_id=record["origin_turn_id"],
                origin_message_id=record["origin_message_id"],
                delivery_mode=record["delivery_mode"],
                log_content=child_header.policy.log_content,
                display_prompt=clean_reply,
                webui_turn_id=f"subagent:{task_id}:answer:{pending_q.id}",
                workspace_scope_metadata=scope_meta,
            )
            self._active[task_id] = entry
        finally:
            self._admitting -= 1

        self._attach_runner(entry)
        await self._notify_parent_ui(owner)
        await self._notify_waiting_input_changed(owner)
        return record

    async def _announce_result(
        self,
        entry: _ActiveChild,
        *,
        title: str,
        result: str,
        state: SubagentState,
        stop_reason: str | None,
    ) -> None:
        async with self._settle_slots:
            parent = await self.sessions.state.read_header(entry.parent_key)
        if parent is None:
            return
        if entry.parent_generation is not None and parent.generation != entry.parent_generation:
            return
        latest_child = self.sessions.state.peek_header(entry.session_key)
        if entry.promoted or (
            latest_child is not None and self.sessions.types.public_history(latest_child.metadata)
        ):
            return
        route = entry.check_route
        content = render_template(
            "agent/cron_result.md" if route else "agent/subagent_announce.md",
            instructions=entry.task_text,
            session_key=entry.session_key,
            title=title,
            result=result,
            state=state,
            stop_reason=stop_reason,
        )
        metadata: dict[str, Any] = {
            **(route.metadata if route else {}),
            "injected_event": "subagent_result",
            "subagent_task_id": entry.task_id,
            "subagent_session_key": entry.session_key,
            "subagent_state": state,
            "subagent_stop_reason": stop_reason,
            HIDDEN_HISTORY_META: {
                "kind": "cron_result" if route else "subagent_result",
                "subagent_task_id": entry.task_id,
            },
        }
        if entry.origin_message_id:
            metadata["origin_message_id"] = entry.origin_message_id
        await self.bus.publish_inbound(InboundMessage(
            channel="system",
            sender_id="subagent",
            chat_id=f"{route.channel}:{route.chat_id}" if route else entry.parent_key,
            content=content,
            session_key_override=entry.parent_key,
            session_generation=entry.parent_generation,
            require_existing_session=True,
            metadata=metadata,
        ))

    async def _cancel_entry(
        self,
        entry: _ActiveChild,
        *,
        force: bool = False,
    ) -> bool:
        if not force:
            if entry.promoted:
                return False
            header = await self.sessions.state.read_header(entry.session_key)
            if header is not None and self.sessions.types.public_history(header.metadata):
                return False
        entry.suppress_notice = True
        entry.cancelled = True
        if entry.cancel_live_turn is not None:
            await entry.cancel_live_turn()
        elif entry.dispatched:
            await self._cancel_session(entry.session_key)
        if not entry.turn_future.done():
            entry.turn_future.set_result(SubagentTurnOutcome(stop_reason="cancelled", cancelled=True))
        if entry.runner_task is not None and not entry.runner_task.done():
            if not entry.dispatched:
                entry.runner_task.cancel()
            await asyncio.wait({entry.runner_task}, timeout=self.CANCEL_WAIT_SECONDS)
        return True

    async def cancel(self, task_id: str, owner: str) -> SubagentRecord:
        key = self.child_key(task_id, owner)
        header = await self.sessions.state.read_header(key)
        if header is None or header.metadata.get(PARENT_SESSION_KEY) != owner or SUBAGENT_METADATA_KEY not in header.metadata:
            raise SubagentControlError("task unavailable")
        if self.sessions.types.public_history(header.metadata):
            raise SubagentControlError("task has already been opened as a foreground chat")

        entry = self._active.get(task_id)
        if entry is not None:
            await self._cancel_entry(entry)
        else:
            await self._cancel_session(key)
            record = self._project_record(key, header.metadata, expected_parent=owner)
            if record is not None and record["state"] in (_ACTIVE_STATES | {"waiting_input"}):
                was_waiting = record["state"] == "waiting_input"
                if record["delivery_mode"] == "inline_turn":
                    await self.sessions.state.resolve_detached_turn_answer(
                        owner, task_id=task_id, content=None, cancelled=True,
                    )
                await self._update_task_fields(
                    key,
                    {
                        "state": "cancelled",
                        "completed_at": time.time(),
                        "stop_reason": "cancelled",
                        "pending_question": None,
                    },
                )
                await self._notify_parent_ui(owner)
                if was_waiting:
                    await self._notify_waiting_input_changed(owner)

        refreshed = await self.sessions.state.read_header(key)
        projected = self._project_record(key, refreshed.metadata, expected_parent=owner) if refreshed is not None else None
        if projected is None:
            raise SubagentControlError("task unavailable")
        return projected

    async def _cancel_entries(
        self,
        entries: list[_ActiveChild],
        *,
        force: bool = False,
    ) -> int:
        ordered = [entry for entry in entries if not entry.dispatched] + [
            entry for entry in entries if entry.dispatched
        ]
        cancelled = 0
        for start in range(0, len(ordered), self.CANCEL_BATCH_SIZE):
            batch = ordered[start:start + self.CANCEL_BATCH_SIZE]
            results = await asyncio.gather(*(
                self._cancel_entry(entry, force=force)
                for entry in batch
            ))
            cancelled += sum(1 for item in results if item)
        return cancelled

    async def cancel_by_parent(self, parent_key: str) -> int:
        entries = [entry for entry in list(self._active.values()) if entry.parent_key == parent_key]
        if not entries:
            return 0
        self._cancelling_parents[parent_key] = self._cancelling_parents.get(parent_key, 0) + 1
        try:
            return await self._cancel_entries(entries)
        finally:
            remaining = self._cancelling_parents.get(parent_key, 1) - 1
            if remaining <= 0:
                self._cancelling_parents.pop(parent_key, None)
            else:
                self._cancelling_parents[parent_key] = remaining

    async def promote(
        self,
        task_id: str,
        owner: str,
        *,
        workspace_scope_metadata: dict[str, Any] | None = None,
    ) -> tuple[str, SubagentRecord]:
        key = self.child_key(task_id, owner)
        header = await self.sessions.state.read_header(key)
        if header is None or header.metadata.get(PARENT_SESSION_KEY) != owner or SUBAGENT_METADATA_KEY not in header.metadata:
            raise SubagentControlError("task unavailable")
        if not header.policy.persist:
            raise SubagentControlError("temporary task cannot be opened as a saved chat")

        def _apply(metadata: dict[str, Any]) -> tuple[SubagentRecord, bool]:
            if metadata.get(PARENT_SESSION_KEY) != owner or SUBAGENT_METADATA_KEY not in metadata:
                raise SessionConflictError("task unavailable")
            metadata.pop(SESSION_TYPE_KEY, None)
            metadata["webui"] = True
            was_waiting = False
            raw_task = metadata.get(SUBAGENT_METADATA_KEY)
            if isinstance(raw_task, dict):
                cur = cast(dict[str, Any], raw_task)
                rev = cur.get("revision")
                was_waiting = cur.get("state") == "waiting_input"
                updated_task: dict[str, Any] = {
                    **cur,
                    "revision": (rev + 1) if isinstance(rev, int) and rev > 0 else 2,
                }
                if was_waiting:
                    updated_task["pending_question"] = None
                    updated_task["state"] = "done"
                    updated_task["completed_at"] = time.time()
                metadata[SUBAGENT_METADATA_KEY] = updated_task
            if workspace_scope_metadata is not None and WORKSPACE_SCOPE_METADATA_KEY not in metadata:
                metadata[WORKSPACE_SCOPE_METADATA_KEY] = dict(workspace_scope_metadata)
            projected = self._project_record(key, metadata, expected_parent=owner)
            if projected is None:
                raise SessionConflictError("task unavailable")
            return projected, was_waiting

        try:
            (record, was_waiting), _ = await self.sessions.state.mutate_metadata(key, _apply)
        except SessionConflictError as exc:
            raise SubagentControlError(str(exc)) from exc

        entry = self._active.get(task_id)
        if entry is not None:
            entry.promoted = True
            entry.followups.clear()
            entry.promoted_event.set()
            self._release_run_slot(entry)
            if not entry.dispatched and entry.runner_task is not None and not entry.runner_task.done():
                wait_dispatched = asyncio.create_task(entry.dispatched_event.wait())
                try:
                    await asyncio.wait(
                        {wait_dispatched, entry.runner_task},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                finally:
                    if not wait_dispatched.done():
                        wait_dispatched.cancel()
                        await asyncio.gather(wait_dispatched, return_exceptions=True)
            refreshed = await self.sessions.state.read_header(key)
            if refreshed is not None:
                latest = self._project_record(key, refreshed.metadata, expected_parent=owner)
                if latest is not None:
                    record = latest
        if record["delivery_mode"] == "inline_turn":
            await self.sessions.state.resolve_detached_turn_answer(
                owner, task_id=task_id, content=None, cancelled=True,
            )
        await self._notify_parent_ui(owner)
        if was_waiting:
            await self._notify_waiting_input_changed(owner)
        return key, record

    async def aget(self, task_id: str, owner: str) -> SubagentRecord:
        key = self.child_key(task_id, owner)
        header = await self.sessions.state.read_header(key)
        if header is None:
            raise SubagentControlError("task unavailable")
        projected = self._project_record(key, header.metadata, expected_parent=owner)
        if projected is None:
            raise SubagentControlError("task unavailable")
        return projected

    def list_for_parent(self, parent_key: str) -> list[SubagentRecord]:
        rows = self.sessions.list_child_session_metadata(parent_key)
        records: list[SubagentRecord] = []
        for row in rows:
            projected = self._project_record(row["key"], row["metadata"], expected_parent=parent_key)
            if projected is not None:
                records.append(projected)
        records.sort(key=lambda item: item["created_at"], reverse=True)
        return records

    async def alist_for_parent(self, parent_key: str) -> list[SubagentRecord]:
        return await asyncio.to_thread(self.list_for_parent, parent_key)

    async def recover_interrupted(self) -> None:
        for key, metadata in await self.sessions.state.active_subagent_headers():
            projected = self._project_record(key, metadata)
            if projected is None or projected["state"] not in _ACTIVE_STATES:
                continue
            try:
                await self._update_task_fields(
                    key,
                    {
                        "state": "interrupted",
                        "completed_at": time.time(),
                        "stop_reason": "interrupted",
                    },
                )
            except OSError:
                logger.exception("Could not recover background subagent {}", key)

    async def close(self) -> None:
        self._closed = True
        entries = list(self._active.values())
        if not entries:
            return
        await self._cancel_entries(entries, force=True)

    def get_running_count_by_parent(self, parent_key: str) -> int:
        return sum(
            1 for entry in self._active.values()
            if entry.parent_key == parent_key
            and not entry.promoted
            and entry.runner_task is not None
            and not entry.runner_task.done()
        )

    @property
    def has_pending_work(self) -> bool:
        return bool(self._active) or self._admitting > 0
