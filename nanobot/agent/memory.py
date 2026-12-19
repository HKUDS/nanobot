# Tool schemas are installed by the ``@tool_parameters`` class decorator at
# runtime; static analyzers cannot observe that it clears ``parameters`` from
# ``__abstractmethods__`` before these classes are instantiated.
# pyright: reportAbstractUsage=false, reportPrivateUsage=false

from __future__ import annotations

import asyncio
import json
import math
import re
import threading
import weakref
from contextlib import nullcontext, suppress
from dataclasses import replace
from datetime import datetime
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any, Awaitable, Callable, Iterator, cast
from uuid import uuid4

from loguru import logger

from nanobot.agent.context_governance import (
    ContextCompactionState,
    ContextGovernor,
    HistorySummary,
    MeasuredArchivePrefix,
    with_replay_opener,
)
from nanobot.bus.outbound_events import TurnFailureNotice
from nanobot.config.paths import DREAM_CURSOR_PATH, MEMORY_CURSOR_PATH, MEMORY_JOURNAL_PATH
from nanobot.context_sources import PromptSourcesEvent, capture_sources
from nanobot.events import NO_EVENTS, CompactionReason, ContextCompactionEvent, EventSink
from nanobot.llm_usage.context import llm_usage_source
from nanobot.providers.base import (
    CONTEXT_SAFETY_BUFFER,
    SYNTHETIC_USER_CONTENT,
    CompactedRequest,
    LLMProvider,
    LLMUsage,
    ProviderCallContext,
    ProviderConversationState,
    RetryBudget,
)
from nanobot.providers.conversation_state import ProviderConversationStateController
from nanobot.session.manager import Session, SessionManager
from nanobot.session.summary import (
    SUMMARY_CONTINUATION_TEXT,
    is_empty_summary,
    is_summary_checkpoint,
    session_summary_from_metadata,
)
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.gitstore import MEMORY_CONTENT_PATHS, MEMORY_WIKI_PATH, GitStore
from nanobot.utils.helpers import (
    atomic_write_lines,
    build_assistant_message,
    ensure_dir,
    estimate_prompt_tokens_chain,
    strip_think,
    truncate_text,
)
from nanobot.utils.prompt_templates import render_template
from nanobot.utils.runtime import lower_reasoning_effort
from nanobot.utils.workspace_prompts import (
    WORKSPACE_PROMPT_MAX_CHARS,
    has_workspace_prompt_override,
    load_workspace_prompt_override,
    workspace_prompt_file,
)

if TYPE_CHECKING:
    from nanobot.agent.tools.registry import ToolRegistry
    from nanobot.utils.llm_runtime import LLMRuntime


class MemoryStore:
    """File I/O for the memory journal, resident memory, and on-demand wiki."""

    _DEFAULT_MAX_HISTORY = 1000
    _LEGACY_ENTRY_START_RE = re.compile(r"^\[(\d{4}-\d{2}-\d{2}[^\]]*)\]\s*")
    _LEGACY_TIMESTAMP_RE = re.compile(r"^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\]\s*")
    _LEGACY_RAW_MESSAGE_RE = re.compile(
        r"^\[\d{4}-\d{2}-\d{2}[^\]]*\]\s+[A-Z][A-Z0-9_]*(?:\s+\[tools:\s*[^\]]+\])?:"
    )

    def __init__(self, workspace: Path, max_history_entries: int = _DEFAULT_MAX_HISTORY):
        self.workspace = workspace
        self.max_history_entries = max_history_entries
        self.memory_dir = ensure_dir(workspace / "memory")
        self.memory_file = self.memory_dir / "MEMORY.md"
        self.wiki_dir = workspace / MEMORY_WIKI_PATH
        self.history_file = workspace / MEMORY_JOURNAL_PATH
        self.legacy_history_file = self.memory_dir / "HISTORY.md"
        self.soul_file = workspace / "SOUL.md"
        self.user_file = workspace / "USER.md"
        self._cursor_file = workspace / MEMORY_CURSOR_PATH
        self._dream_cursor_file = workspace / DREAM_CURSOR_PATH
        self._corruption_logged = False
        self._malformed_entry_logged = False
        self._oversize_logged = False
        self._dream_prompt_oversize_logged = False
        self._append_lock = threading.Lock()
        self.dream_lock = asyncio.Lock()
        self._git = GitStore.for_memory(workspace)
        self._maybe_migrate_legacy_history()

    @property
    def git(self) -> GitStore:
        return self._git


    @staticmethod
    def read_file(path: Path) -> str:
        try:
            return path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return ""

    def _maybe_migrate_legacy_history(self) -> None:
        """One-time upgrade from legacy HISTORY.md to history.jsonl.

        The migration is best-effort and prioritizes preserving as much content
        as possible over perfect parsing.
        """
        if not self.legacy_history_file.exists():
            return
        if self.history_file.exists() and self.history_file.stat().st_size > 0:
            return

        try:
            legacy_text = self.legacy_history_file.read_text(
                encoding="utf-8",
                errors="replace",
            )
        except OSError:
            logger.exception("Failed to read legacy HISTORY.md for migration")
            return

        entries = self._parse_legacy_history(legacy_text)
        try:
            if entries:
                self._write_entries(entries)
                last_cursor = entries[-1]["cursor"]
                self._cursor_file.write_text(str(last_cursor), encoding="utf-8")
                # Default to "already processed" so upgrades do not replay the
                # user's entire historical archive into Dream on first start.
                self._dream_cursor_file.write_text(str(last_cursor), encoding="utf-8")

            backup_path = self._next_legacy_backup_path()
            self.legacy_history_file.replace(backup_path)
            logger.info(
                "Migrated legacy HISTORY.md to history.jsonl ({} entries)",
                len(entries),
            )
        except Exception:
            logger.exception("Failed to migrate legacy HISTORY.md")

    def _parse_legacy_history(self, text: str) -> list[dict[str, Any]]:
        normalized = text.replace("\r\n", "\n").replace("\r", "\n").strip()
        if not normalized:
            return []

        fallback_timestamp = self._legacy_fallback_timestamp()
        entries: list[dict[str, Any]] = []
        chunks = self._split_legacy_history_chunks(normalized)

        for cursor, chunk in enumerate(chunks, start=1):
            timestamp = fallback_timestamp
            content = chunk
            match = self._LEGACY_TIMESTAMP_RE.match(chunk)
            if match:
                timestamp = match.group(1)
                remainder = chunk[match.end():].lstrip()
                if remainder:
                    content = remainder

            entries.append({
                "cursor": cursor,
                "timestamp": timestamp,
                "content": content,
            })
        return entries

    def _split_legacy_history_chunks(self, text: str) -> list[str]:
        lines = text.split("\n")
        chunks: list[str] = []
        current: list[str] = []
        saw_blank_separator = False

        for line in lines:
            if saw_blank_separator and line.strip() and current:
                chunks.append("\n".join(current).strip())
                current = [line]
                saw_blank_separator = False
                continue
            if self._should_start_new_legacy_chunk(line, current):
                chunks.append("\n".join(current).strip())
                current = [line]
                saw_blank_separator = False
                continue
            current.append(line)
            saw_blank_separator = not line.strip()

        if current:
            chunks.append("\n".join(current).strip())
        return [chunk for chunk in chunks if chunk]

    def _should_start_new_legacy_chunk(self, line: str, current: list[str]) -> bool:
        if not current:
            return False
        if not self._LEGACY_ENTRY_START_RE.match(line):
            return False
        if self._is_raw_legacy_chunk(current) and self._LEGACY_RAW_MESSAGE_RE.match(line):
            return False
        return True

    def _is_raw_legacy_chunk(self, lines: list[str]) -> bool:
        first_nonempty = next((line for line in lines if line.strip()), "")
        match = self._LEGACY_TIMESTAMP_RE.match(first_nonempty)
        if not match:
            return False
        return first_nonempty[match.end():].lstrip().startswith("[RAW]")

    def _legacy_fallback_timestamp(self) -> str:
        try:
            return datetime.fromtimestamp(
                self.legacy_history_file.stat().st_mtime,
            ).strftime("%Y-%m-%d %H:%M")
        except OSError:
            return datetime.now().strftime("%Y-%m-%d %H:%M")

    def _next_legacy_backup_path(self) -> Path:
        candidate = self.memory_dir / "HISTORY.md.bak"
        suffix = 2
        while candidate.exists():
            candidate = self.memory_dir / f"HISTORY.md.bak.{suffix}"
            suffix += 1
        return candidate


    def read_memory(self) -> str:
        return self.read_file(self.memory_file)

    def write_memory(self, content: str) -> None:
        self.memory_file.write_text(content, encoding="utf-8")


    def _normalize_history_entry(
        self,
        entry: str,
        *,
        max_chars: int | None = None,
    ) -> str:
        limit = max_chars if max_chars is not None else _HISTORY_ENTRY_HARD_CAP
        raw = entry.rstrip()
        content = strip_think(raw)
        if len(content) > limit:
            if not self._oversize_logged:
                self._oversize_logged = True
                logger.warning(
                    "history entry exceeds {} chars ({}); truncating. "
                    "Usually means a caller forgot its own cap; "
                    "further occurrences suppressed.",
                    limit,
                    len(content),
                )
            content = truncate_text(content, limit)
        return content

    def append_history(
        self,
        entry: str,
        *,
        max_chars: int | None = None,
        session_key: str | None = None,
    ) -> int:
        """Append *entry* to history.jsonl and return its auto-incrementing cursor.

        Entries are passed through `strip_think` to drop template-level leaks
        (e.g. unclosed `<think` prefixes, `<channel|>` markers) before being
        persisted. If the cleaned content is empty but the raw entry wasn't,
        the record is persisted with an empty string rather than falling back
        to the raw leak — otherwise `strip_think`'s guarantees would be
        undone when Dream consumes the journal entry.

        A defensive cap (*max_chars*, default ``_HISTORY_ENTRY_HARD_CAP``) is
        applied as a final safety net: individual callers should cap their own
        content more tightly; this default only exists to catch unintentional
        large writes (e.g. an LLM echoing its input back as a "summary").
        """
        content = self._normalize_history_entry(entry, max_chars=max_chars)
        if entry.rstrip() and not content:
            logger.debug(
                "history entry stripped to empty (likely template leak); "
                "persisting empty content to avoid re-polluting Dream input",
            )
        ts = datetime.now().strftime("%Y-%m-%d %H:%M")
        # Cursor allocation and the append must be atomic: concurrent writers
        # could otherwise read the same current cursor and emit duplicates.
        with self._append_lock:
            cursor = self._next_cursor()
            record = {"cursor": cursor, "timestamp": ts, "content": content}
            if session_key:
                record["session_key"] = session_key
            with open(self.history_file, "a", encoding="utf-8") as f:
                f.write(json.dumps(record, ensure_ascii=False) + "\n")
            self._cursor_file.write_text(str(cursor), encoding="utf-8")
        return cursor

    @staticmethod
    def _valid_cursor(value: Any) -> int | None:
        """Non-negative int cursors only; reject bool (``isinstance(True, int)`` is True)."""
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            return None
        return value

    def _iter_valid_entries(self) -> Iterator[tuple[range, dict[str, Any], int]]:
        poisoned: Any = None
        malformed_cursor: int | None = None
        for lines, entry in self._iter_entries():
            raw = entry.get("cursor")
            if raw is None:
                continue
            cursor = self._valid_cursor(raw)
            if cursor is None:
                poisoned = raw
                continue
            if not self._valid_history_payload(entry):
                malformed_cursor = cursor
                continue
            yield lines, entry, cursor
        if poisoned is not None and not self._corruption_logged:
            self._corruption_logged = True
            logger.warning(
                "history.jsonl contains an invalid cursor ({!r}); dropping it. "
                "Usually caused by an external writer; further occurrences suppressed.",
                poisoned,
            )
        if malformed_cursor is not None and not self._malformed_entry_logged:
            self._malformed_entry_logged = True
            logger.warning(
                "history.jsonl contains a malformed entry at cursor {}; dropping it. "
                "Usually caused by an external writer; further occurrences suppressed.",
                malformed_cursor,
            )

    @staticmethod
    def _valid_history_payload(entry: dict[str, Any]) -> bool:
        if not isinstance(entry.get("timestamp"), str):
            return False
        if not isinstance(entry.get("content"), str):
            return False
        session_key = entry.get("session_key")
        return session_key is None or isinstance(session_key, str)

    def _read_cursor_counter(self) -> int | None:
        if not self._cursor_file.exists():
            return None
        with suppress(ValueError, OSError):
            cursor = int(self._cursor_file.read_text(encoding="utf-8").strip())
            if cursor >= 0:
                return cursor
        return None

    def _next_cursor(self) -> int:
        cursor_counter = self._read_cursor_counter()
        last = self._read_last_entry() or {}
        last_cursor = self._valid_cursor(last.get("cursor"))
        if cursor_counter is not None:
            if last_cursor is not None:
                return max(cursor_counter, last_cursor) + 1
            max_history_cursor = max((c for _, _, c in self._iter_valid_entries()), default=0)
            return max(cursor_counter, max_history_cursor) + 1

        # Fast path: trust the tail when intact.  Otherwise scan the whole
        # file and take ``max`` — that stays correct even if the monotonic
        # invariant was broken by external writes.
        if last_cursor is not None:
            return last_cursor + 1
        return max((c for _, _, c in self._iter_valid_entries()), default=0) + 1

    def read_unprocessed_history(self, since_cursor: int) -> list[dict[str, Any]]:
        """Return history entries with a valid cursor > *since_cursor*."""
        return [e for _, e, c in self._iter_valid_entries() if c > since_cursor]

    def compact_history(self) -> None:
        """Drop oldest processed entries without discarding pending Dream input."""
        if self.max_history_entries <= 0:
            return
        entries = self._read_entries()
        if len(entries) <= self.max_history_entries:
            return
        last_dream_cursor = self.get_last_dream_cursor()
        first_unprocessed = next(
            (
                index
                for index, entry in enumerate(entries)
                if (
                    (cursor := self._valid_cursor(entry.get("cursor"))) is not None
                    and cursor > last_dream_cursor
                )
            ),
            len(entries),
        )
        keep_from = min(len(entries) - self.max_history_entries, first_unprocessed)
        kept = entries[keep_from:]
        if len(kept) > self.max_history_entries:
            logger.warning(
                "History compaction retained {} unprocessed entries beyond the configured "
                "limit of {}",
                len(kept),
                self.max_history_entries,
            )
        self._write_entries(kept)


    def _iter_entries(self) -> Iterator[tuple[range, dict[str, Any]]]:
        with suppress(FileNotFoundError):
            with open(self.history_file, "r", encoding="utf-8") as f:
                line_number = 1
                for line in f:
                    # Match read_file's splitlines, including Unicode separators
                    # that JSON leaves unescaped inside string values.
                    lines = range(line_number, line_number + len(line.splitlines()))
                    line_number = lines.stop
                    line = line.strip()
                    if line:
                        try:
                            parsed: object = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        if isinstance(parsed, dict):
                            yield lines, cast(dict[str, Any], parsed)

    def _read_entries(self) -> list[dict[str, Any]]:
        return [entry for _, entry in self._iter_entries()]

    def _read_last_entry(self) -> dict[str, Any] | None:
        try:
            with open(self.history_file, "rb") as f:
                f.seek(0, 2)
                size = f.tell()
                if size == 0:
                    return None
                read_size = min(size, 4096)
                f.seek(size - read_size)
                data = f.read().decode("utf-8")
                lines = [line for line in data.split("\n") if line.strip()]
                if not lines:
                    return None
                parsed: object = json.loads(lines[-1])
                return cast(dict[str, Any], parsed) if isinstance(parsed, dict) else None
        except (FileNotFoundError, json.JSONDecodeError, UnicodeDecodeError):
            return None

    def _write_entries(self, entries: list[dict[str, Any]]) -> None:
        atomic_write_lines(
            self.history_file,
            (json.dumps(entry, ensure_ascii=False) for entry in entries),
        )


    def get_last_dream_cursor(self) -> int:
        if self._dream_cursor_file.exists():
            with suppress(ValueError, OSError):
                return int(self._dream_cursor_file.read_text(encoding="utf-8").strip())
        return 0

    def set_last_dream_cursor(self, cursor: int) -> None:
        self._dream_cursor_file.write_text(str(cursor), encoding="utf-8")

    def get_latest_cursor(self) -> int:
        return max(self._next_cursor() - 1, 0)

    @property
    def dream_prompt_file(self) -> Path:
        return workspace_prompt_file(self.workspace, "dream")

    def has_dream_prompt_override(self) -> bool:
        return has_workspace_prompt_override(self.dream_prompt_file)

    @staticmethod
    def default_dream_prompt() -> str:
        from nanobot.agent.skill_metadata import BUILTIN_SKILLS_DIR

        return render_template(
            "agent/dream.md",
            strip=True,
            skill_creator_path=str(BUILTIN_SKILLS_DIR / "skill-creator" / "SKILL.md"),
        )

    def _dream_template(self) -> str:
        text, original_chars = load_workspace_prompt_override(self.dream_prompt_file)
        if text is not None:
            if (
                original_chars > WORKSPACE_PROMPT_MAX_CHARS
                and not self._dream_prompt_oversize_logged
            ):
                self._dream_prompt_oversize_logged = True
                logger.warning(
                    "workspace Dream prompt exceeds {} chars ({}); truncating. "
                    "Further occurrences suppressed.",
                    WORKSPACE_PROMPT_MAX_CHARS, original_chars,
                )
            return text
        return self.default_dream_prompt()

    def build_dream_prompt(self) -> tuple[str, int] | None:
        """Describe the pending journal range for one file-reading Dream task.

        Appends preserve these read_file line numbers. Dream is serialized, and
        history compaction runs only after the task finishes reading its range.
        """
        since_cursor = self.get_last_dream_cursor()
        with self._append_lock:
            pending = [
                (lines, cursor)
                for lines, _, cursor in self._iter_valid_entries()
                if cursor > since_cursor
            ]
        if not pending:
            return None

        last_cursor = max(cursor for _, cursor in pending)
        history_prompt = render_template(
            "agent/dream_history.md", strip=True,
            path=str(self.history_file.resolve()),
            start_line=pending[0][0].start, end_line=pending[-1][0].stop - 1,
            count=len(pending), since_cursor=since_cursor, last_cursor=last_cursor,
        )
        return f"{self._dream_template()}\n\n{history_prompt}", last_cursor

    def dream_content_diff(self) -> str:
        """Structured summary of uncommitted changes to the durable memory files.

        Returns "" when git is unavailable or no content file changed. This is
        the ground-truth input for diff-grounded Dream commit messages.
        """
        if not self._git.is_initialized():
            return ""
        return self._git.summarize_working_tree(
            list(MEMORY_CONTENT_PATHS), directories=[MEMORY_WIKI_PATH],
        )

    def build_dream_tools(self) -> ToolRegistry:
        """Build the restricted tool registry used by Dream runs."""
        from nanobot.agent.skill_metadata import BUILTIN_SKILLS_DIR
        from nanobot.agent.tools.apply_patch import ApplyPatchTool
        from nanobot.agent.tools.file_state import FileStates
        from nanobot.agent.tools.filesystem import ReadFileTool, WriteFileTool
        from nanobot.agent.tools.registry import ToolRegistry

        tools = ToolRegistry()
        file_states = FileStates()
        workspace = self.workspace
        skills_dir = workspace / "skills"
        skills_dir.mkdir(parents=True, exist_ok=True)

        extra_read = [BUILTIN_SKILLS_DIR] if BUILTIN_SKILLS_DIR.exists() else None
        editable_files = [self.memory_file, self.soul_file, self.user_file]

        tools.register(ReadFileTool(
            workspace=workspace,
            allowed_dir=workspace,
            extra_read_allowed_dirs=extra_read,
            file_states=file_states,
        ))
        tools.register(ApplyPatchTool(
            workspace=workspace,
            allowed_dir=skills_dir,
            extra_write_allowed_dirs=[self.wiki_dir],
            extra_write_allowed_files=editable_files,
            file_states=file_states,
        ))
        tools.register(WriteFileTool(
            workspace=workspace,
            allowed_dir=skills_dir,
            extra_write_allowed_dirs=[self.wiki_dir],
            extra_write_allowed_files=editable_files,
            file_states=file_states,
        ))
        return tools

    @staticmethod
    def dream_run_completed(
        resp: object | None,
    ) -> bool:
        """Return True when the Dream agent reached a normal terminal response."""
        metadata = getattr(resp, "metadata", None)
        if not isinstance(metadata, dict):
            return False
        return cast(dict[str, Any], metadata).get("_stop_reason") == "completed"

    @staticmethod
    def dream_incompletion_reason(
        resp: object | None,
    ) -> str:
        """Human-readable explanation of why a Dream run cannot advance."""
        event = getattr(resp, "event", None)
        if isinstance(event, TurnFailureNotice):
            kind = event.failure_error_kind
            if kind and kind != "unknown":
                return kind
        metadata = getattr(resp, "metadata", None)
        if isinstance(metadata, dict):
            stop_reason = cast(dict[str, Any], metadata).get("_stop_reason", "unknown")
        else:
            stop_reason = "missing response metadata"
        return f"stop_reason: {stop_reason}"


    @staticmethod
    def dream_session_key() -> str:
        """Give every batch its own session, including batches in the same second."""
        return f"dream:{datetime.now():%Y%m%d-%H%M%S}-{uuid4().hex[:8]}"

    @staticmethod
    def build_dream_commit_message(prefix: str, diff_body: str) -> str:
        """Build a Dream commit message grounded in the real working-tree diff.

        *diff_body* is a structured, machine-derived summary of the actual file
        changes (see :meth:`dream_content_diff` /
        :meth:`GitStore.summarize_working_tree`). The LLM narrative is
        deliberately excluded so the audit record (``/dream-log``) reflects the
        filesystem's truth, not the model's self-report.

        An empty *diff_body* yields the bare *prefix*, which ``auto_commit``
        turns into a no-op when there is nothing to stage.
        """
        diff_body = (diff_body or "").strip()
        if not diff_body:
            return prefix
        return f"{prefix}\n\n{diff_body}"


_HISTORY_ENTRY_HARD_CAP = 64_000
_MAX_ARCHIVE_LENGTH_CONTINUATIONS = 1
_ARCHIVE_TOOL_RESULT = (
    "Session archival does not execute tools. Use only the supplied conversation and "
    "return the requested compact checkpoint now; do not call another tool."
)
_ARCHIVE_LENGTH_CONTINUATION_PROMPT = (
    "Your previous checkpoint was cut off by the output token limit. "
    "Continue immediately from where it stopped (or cleanly rewrite the incomplete final line as a "
    "`- [mark] fact`), finish only the remaining high-priority `- [mark] fact` lines concisely, "
    "and do not repeat earlier complete lines."
)
_ARCHIVE_CONCISE_RETRY_NOTE = (
    "Keep reasoning brief and emit the concise `- [mark] fact` checkpoint immediately."
)


def _is_complete_checkpoint_line(line: str) -> bool:
    """Return True when a truncated segment's final line looks structurally complete."""
    stripped = line.strip()
    if not stripped.startswith("- ["):
        return False
    if "]" not in stripped[3:]:
        return False
    if stripped.count("(") > stripped.count(")") or stripped.count("[") > stripped.count("]"):
        return False
    if stripped.count("`") % 2 != 0:
        return False
    return stripped[-1] in ".。!?!)`\"'"


def _join_archive_segments(parts: list[str]) -> str:
    """Stitch continuation chunks of a line-oriented checkpoint."""
    result = ""
    for part in parts:
        cleaned = strip_think(part)
        if not cleaned:
            continue
        chunk = part if "<" not in part else cleaned
        if not result:
            result = chunk
            continue
        if (
            not result.endswith("\n")
            and not chunk.startswith("\n")
            and chunk.lstrip().startswith("- [")
        ):
            next_bullet = chunk.lstrip()
            if "\n" in result:
                prefix, tail = result.rsplit("\n", 1)
                if _is_complete_checkpoint_line(tail):
                    result = f"{result}\n{next_bullet}"
                else:
                    result = f"{prefix}\n{next_bullet}"
            elif _is_complete_checkpoint_line(result):
                result = f"{result}\n{next_bullet}"
            else:
                result = next_bullet
        else:
            result += chunk
    return result


def _salvage_truncated_checkpoint(raw: str) -> str | None:
    """Salvage complete lines from a length-truncated checkpoint.

    Drops the trailing incomplete line after the final newline so a mid-token
    cutoff never persists corrupted identifiers or syntax. Returns None when
    no complete line precedes the cutoff.
    """
    if not raw:
        return None
    visible = strip_think(raw)
    if not visible:
        return None
    if raw.rstrip(" \t\r").endswith("\n") and "<" not in raw:
        return visible
    if "\n" not in visible:
        return None
    complete = visible.rsplit("\n", 1)[0].rstrip()
    return complete or None


class ArchiveError(RuntimeError):
    """The captured transcript could not be replaced by a complete checkpoint."""


class ArchiveBudgetError(ArchiveError):
    """The archive request or its replay exceeds the model's input budget."""


class _ArchiveInputTooLargeError(ArchiveBudgetError):
    """Only a local rejection before the first send permits a shorter prefix."""


def _archive_instruction(count: int) -> dict[str, str]:
    prompt = render_template("agent/consolidator_archive.md", strip=True, archive_count=count)
    return {"role": "user", "content": prompt}


def _fitting_prefix(
    rows: list[dict[str, Any]], runtime: LLMRuntime, tools: list[dict[str, Any]], budget: int, scale: float = 1.0,
) -> int | None:
    """Try complete source boundaries in reverse order. Counts need not be monotone."""
    if budget <= 0:
        return None
    ends: list[int] = []
    pending: set[str] = set()
    for i, row in enumerate(rows[:-1]):
        role = row.get("role")
        if role in ("system", "developer") or (role == "user" and row.get("content") in (
            SYNTHETIC_USER_CONTENT, SUMMARY_CONTINUATION_TEXT,
        )):
            continue
        for call in row.get("tool_calls") or ():
            if not call.get("id"):
                return None
            pending.add(call["id"])
        if role == "tool":
            pending.discard(row.get("tool_call_id", ""))
        if not pending and rows[i + 1].get("role") in ("user", "assistant"):
            ends.append(i + 1)

    next_end = len(rows)
    for end in reversed(ends):
        # A later pass can split the tail, but not a single message or tool exchange.
        group = ContextGovernor.merge_adjacent_users(rows[end:next_end])
        tokens, _ = estimate_prompt_tokens_chain(runtime.provider, runtime.model, group, tools)
        if math.ceil(tokens * scale) > budget:
            return None
        next_end = end
        prefix = ContextGovernor.merge_adjacent_users(rows[:end])
        instruction = _archive_instruction(sum(m["role"] != "system" for m in prefix))
        tokens, _ = estimate_prompt_tokens_chain(runtime.provider, runtime.model, [*prefix, instruction], tools)
        if math.ceil(tokens * scale) <= budget:
            return end
    return None


_Replay = tuple[HistorySummary | None, list[dict[str, Any]]]


class MemoryArchiver:
    """Generate transcript checkpoints and optionally journal the final summary.

    The archiver deliberately has no SessionManager dependency: it may read a
    captured transcript batch and, for durable sessions, append to history.jsonl,
    but it cannot mutate provider continuation state or advance a session watermark.
    """

    def __init__(self, store: MemoryStore) -> None:
        self.store = store

    async def archive(
        self,
        source_messages: list[dict[str, Any]],
        *,
        runtime: LLMRuntime,
        session_key: str,
        history: list[dict[str, Any]],
        request_tools: list[dict[str, Any]],
        retry_budget: RetryBudget | None = None,
        input_token_budget: int | None = None,
        measured_prefix: MeasuredArchivePrefix | None = None,
        provider_state: ProviderConversationState | None = None,
        current_session: Session | None = None,
        token_scale: float = 1.0,
        persist: bool = True,
        fit_archive: Callable[[LLMRuntime, list[dict[str, Any]]], Awaitable[_Replay]] | None = None,
    ) -> str | None:
        """Generate a replacement checkpoint and optionally persist it."""
        if not source_messages:
            return None

        generate = partial(
            self._generate_checkpoint, runtime=runtime, session_key=session_key, history=history,
            request_tools=request_tools, retry_budget=retry_budget, input_token_budget=input_token_budget,
            measured_prefix=measured_prefix, provider_state=provider_state, current_session=current_session,
            token_scale=token_scale,
        )
        summary = await generate(_archive_instruction(len(source_messages)))
        if summary is None and (retry_budget is None or retry_budget.take()):
            # Rewrite from the same evidence, never from a clipped draft.
            prompt = render_template("agent/consolidator_rewrite.md", strip=True)
            summary = await generate({"role": "user", "content": prompt})
        if summary is None:
            raise ArchiveError("Checkpoint exceeds the journal character limit")
        if persist and not is_empty_summary(summary):
            self.store.append_history(summary, session_key=session_key)
        return summary

    @staticmethod
    async def _generate_checkpoint(
        prompt_message: dict[str, str], *, runtime: LLMRuntime, session_key: str, history: list[dict[str, Any]],
        request_tools: list[dict[str, Any]], retry_budget: RetryBudget | None, input_token_budget: int | None,
        measured_prefix: MeasuredArchivePrefix | None, provider_state: ProviderConversationState | None,
        current_session: Session | None, token_scale: float,
    ) -> str | None:
        """Return None if the draft is too long to save without clipping."""
        prompt = prompt_message["content"]
        state_controller: ProviderConversationStateController | None = None
        state_messages: list[dict[str, Any]] = []
        call_tools = request_tools
        if current_session is not None:
            provider_state = current_session.provider_state
        if provider_state is not None and current_session is None:
            # An in-flight native compaction has no portable replay.
            instruction_messages: list[dict[str, Any]] = []
            for message in history:
                if message.get("role") not in {"system", "developer"}:
                    break
                instruction_messages.append(dict(message))
            request_messages = [*instruction_messages, prompt_message]
            call_tools = []
        else:
            request_messages = [*history, prompt_message]
        if provider_state is not None:
            state_controller = ProviderConversationStateController(
                provider=runtime.provider,
                model=runtime.model,
                messages=state_messages,
                state=provider_state,
                session_id=session_key,
            )
            state_messages.append(dict(prompt_message))
            provider_context = state_controller.prepare_request(
                state_messages,
                context_window_tokens=runtime.context_window_tokens,
            )
            if current_session is None and (provider_context is None or provider_context.conversation_state is None):
                raise ArchiveError("Cannot resume provider state for the archive request")
        else:
            # Replaying the transcript still needs the original chat's cache routing key.
            provider_context = ProviderCallContext(session_id=session_key)
        # A continuation appends to the previous archive input, not the original chat.
        previous: list[dict[str, Any]] = []
        reported = 0

        async def check_budget() -> ProviderCallContext | None:
            resumed_state = provider_context.conversation_state if provider_context is not None else None
            if input_token_budget is None or (current_session is None and resumed_state is not None):
                return provider_context

            def count_archive_input() -> tuple[int, str]:
                if reported and resumed_state is None:
                    # A concise retry replaces the final instruction instead of appending.
                    start = len(previous) if request_messages[:len(previous)] == previous else len(previous) - 1
                    delta, _ = estimate_prompt_tokens_chain(runtime.provider, runtime.model, request_messages[start:], None)
                    return reported + delta, "archive usage plus recovery delta"

                if resumed_state is not None and state_controller is not None:
                    state_context = resumed_state.payload.get("context_tokens")
                    if isinstance(state_context, int) and not isinstance(state_context, bool) and state_context > 0:
                        tokens = state_controller.estimate_request_context_tokens(state_messages)
                        if tokens is not None:
                            return tokens, "resumed provider state plus archive delta"
                if measured_prefix is not None and measured_prefix.matches(runtime, history, call_tools):
                    delta = request_messages[len(measured_prefix.messages):]
                    added, _ = estimate_prompt_tokens_chain(runtime.provider, runtime.model, delta, None)
                    return measured_prefix.input_tokens + added, "reported input plus archive delta"
                local, source = estimate_prompt_tokens_chain(runtime.provider, runtime.model, request_messages, call_tools)
                return math.ceil(local * token_scale), source

            estimated, source = await asyncio.to_thread(count_archive_input)
            if input_token_budget <= 0 or estimated > input_token_budget:
                if (
                    input_token_budget > 0
                    and provider_context is not None
                    and resumed_state is not None
                    and runtime.provider.supports_pre_request_compaction(runtime.model) is True
                ):
                    return replace(provider_context, compaction_input_budget=input_token_budget)
                error = ArchiveBudgetError if previous else _ArchiveInputTooLargeError
                raise error(f"Archive request exceeds the input budget: {estimated}/{input_token_budget} via {source}")
            return provider_context

        async def prepare_fallback(leaf: LLMRuntime, candidate: list[dict[str, Any]]) -> CompactedRequest | None:
            tokens, _ = await asyncio.to_thread(estimate_prompt_tokens_chain, leaf.provider, leaf.model, candidate, call_tools)
            if tokens <= leaf.context_window_tokens - leaf.generation.max_tokens:
                return None
            if previous or fit_archive is None or (provider_state is not None and current_session is None):
                raise ArchiveBudgetError("Cannot split an archive continuation")
            _, request = await fit_archive(leaf, candidate[:-1])
            if not request:
                raise ArchiveError("Fallback returned no checkpoint")
            return CompactedRequest(request)

        tool_recovery = False
        length_continuations = 0
        reduced_reasoning_recovery = False
        length_parts: list[str] = []
        call_reasoning_effort = runtime.generation.reasoning_effort

        def _salvage_collected() -> str | None:
            if not length_parts:
                return None
            salvaged = _salvage_truncated_checkpoint(_join_archive_segments(length_parts))
            if not salvaged:
                return None
            return strip_think(salvaged) or None

        while True:
            provider_context = await check_budget()
            try:
                with llm_usage_source("dream"):
                    response = await runtime.provider.chat_stream_with_retry(
                        model=runtime.model,
                        messages=request_messages,
                        tools=call_tools,
                        temperature=runtime.generation.temperature,
                        max_tokens=runtime.generation.max_tokens,
                        reasoning_effort=call_reasoning_effort,
                        provider_context=replace(
                            provider_context or ProviderCallContext(session_id=session_key),
                            prepare_fallback=prepare_fallback,
                        ),
                        retry_mode=retry_budget or "standard",
                    )
            except Exception as exc:
                salvaged = _salvage_collected()
                if salvaged:
                    logger.warning(
                        "Memory archive continuation failed for {}; salvaging complete checkpoint lines",
                        session_key,
                    )
                    summary = salvaged
                    break
                raise ArchiveError("Archive provider request failed") from exc
            previous = request_messages
            usage = response.usage
            # A fallback may have summarized a different prefix before this response.
            if not response.is_fallback and isinstance(usage, LLMUsage) and usage.source == "reported" and usage.request_count == 1:
                reported = usage.input_tokens
            else:
                reported = 0
            if response.finish_reason == "error":
                salvaged = None if response.error_kind == "context_window_exceeded" else _salvage_collected()
                if salvaged:
                    logger.warning(
                        "Memory archive continuation returned error for {}; salvaging complete checkpoint lines",
                        session_key,
                    )
                    summary = salvaged
                    break
                if LLMProvider.public_error_kind(response) == "context_window_exceeded":
                    raise ArchiveBudgetError("Archive provider rejected the input budget")
                raise ArchiveError(f"Archive provider did not complete ({response.finish_reason})")
            if response.finish_reason == "length":
                raw_segment = response.content or ""
                visible_segment = strip_think(raw_segment) if response.has_tool_calls is not True else ""
                if visible_segment:
                    if len(visible_segment) > _HISTORY_ENTRY_HARD_CAP:
                        return None
                    length_parts.append(raw_segment)
                    if (
                        length_continuations < _MAX_ARCHIVE_LENGTH_CONTINUATIONS
                        and (retry_budget is None or retry_budget.take())
                    ):
                        length_continuations += 1
                        logger.info(
                            "Memory archive truncated on output length for {} ({}/{}); continuing",
                            session_key,
                            length_continuations,
                            _MAX_ARCHIVE_LENGTH_CONTINUATIONS,
                        )
                        assistant_message = build_assistant_message(
                            visible_segment,
                            reasoning_content=response.reasoning_content,
                            thinking_blocks=response.thinking_blocks,
                        )
                        continuation_message = {
                            "role": "user",
                            "content": _ARCHIVE_LENGTH_CONTINUATION_PROMPT,
                        }
                        request_messages = [
                            *request_messages,
                            assistant_message,
                            continuation_message,
                        ]
                        if state_controller is not None:
                            state_messages.extend([
                                dict(assistant_message),
                                dict(continuation_message),
                            ])
                            provider_context = state_controller.prepare_request(
                                state_messages,
                                context_window_tokens=runtime.context_window_tokens,
                            )
                            if current_session is None and (
                                provider_context is None or provider_context.conversation_state is None
                            ):
                                salvaged = _salvage_collected()
                                if salvaged:
                                    summary = salvaged
                                    break
                                raise ArchiveError("Cannot resume provider state for archive length recovery")
                        continue
                salvaged = _salvage_collected()
                if salvaged:
                    logger.warning(
                        "Memory archive truncated on output length for {}; salvaging complete checkpoint lines",
                        session_key,
                    )
                    summary = salvaged
                    break
                if (
                    response.has_tool_calls is not True
                    and not length_parts
                    and not reduced_reasoning_recovery
                    and (retry_budget is None or retry_budget.take())
                ):
                    reduced_reasoning_recovery = True
                    next_effort = lower_reasoning_effort(call_reasoning_effort)
                    logger.info(
                        "Memory archive exhausted output length without visible content for {}; "
                        "retrying with reasoning_effort={}",
                        session_key,
                        next_effort,
                    )
                    call_reasoning_effort = next_effort
                    concise_prompt = {
                        "role": "user",
                        "content": f"{prompt}\n\n{_ARCHIVE_CONCISE_RETRY_NOTE}",
                    }
                    request_messages = [*request_messages[:-1], concise_prompt]
                    if state_controller is not None:
                        state_messages[-1] = dict(concise_prompt)
                        provider_context = state_controller.prepare_request(
                            state_messages,
                            context_window_tokens=runtime.context_window_tokens,
                        )
                        if current_session is None and (
                            provider_context is None or provider_context.conversation_state is None
                        ):
                            raise ArchiveError("Cannot resume provider state for archive reasoning recovery")
                    continue
                raise ArchiveError(f"Archive provider did not complete ({response.finish_reason})")
            if response.has_tool_calls is not True:
                raw_content = response.content or ""
                summary = strip_think(raw_content)
                if length_parts:
                    summary = _join_archive_segments([*length_parts, raw_content]) if summary else _salvage_collected() or ""
                if summary:
                    break
                if retry_budget and retry_budget.take():
                    continue
                raise ArchiveError("Archive provider returned no usable checkpoint")
            if response.should_execute_tools is not True or tool_recovery or (retry_budget and not retry_budget.take()):
                salvaged = _salvage_collected()
                if salvaged:
                    logger.warning(
                        "Memory archive continuation returned tool calls for {}; salvaging complete checkpoint lines",
                        session_key,
                    )
                    summary = salvaged
                    break
                raise ArchiveError("Archive provider returned tool calls instead of a checkpoint")
            tool_recovery = True
            logger.info(
                "Memory archive provider returned {} tool call(s); requesting checkpoint",
                len(response.tool_calls),
            )
            assistant_message = build_assistant_message(
                response.content,
                tool_calls=[call.to_openai_tool_call() for call in response.tool_calls],
                reasoning_content=response.reasoning_content,
                thinking_blocks=response.thinking_blocks,
            )
            tool_messages = [
                {
                    "role": "tool",
                    "tool_call_id": call.id,
                    "name": call.name,
                    "content": _ARCHIVE_TOOL_RESULT,
                }
                for call in response.tool_calls
            ]
            request_messages = [
                *request_messages,
                assistant_message,
                *tool_messages,
            ]
            if state_controller is not None:
                state_controller.observe_response(
                    response,
                    state_messages,
                )
                state_messages.extend([
                    state_controller.project_response_message(
                        dict(assistant_message),
                        response,
                    ),
                    *[dict(message) for message in tool_messages],
                ])
                provider_context = state_controller.prepare_request(
                    state_messages,
                    context_window_tokens=runtime.context_window_tokens,
                )
                if current_session is None and (provider_context is None or provider_context.conversation_state is None):
                    raise ArchiveError("Cannot resume provider state for archive tool-call recovery")
        return summary if len(summary) <= _HISTORY_ENTRY_HARD_CAP else None


class Consolidator:
    """Coordinate session Memory checkpoints through ``MemoryArchiver``."""

    def __init__(
        self,
        store: MemoryStore,
        sessions: SessionManager,
        build_messages: Callable[..., list[dict[str, Any]]],
        get_tool_definitions: Callable[[], list[dict[str, Any]]],
        resolve_prompt_context: Callable[[Session], tuple[str | None, Path | None]] | None = None,
    ):
        self.store = store
        self.sessions = sessions
        self._build_messages = build_messages
        self._get_tool_definitions = get_tool_definitions
        self._resolve_prompt_context = resolve_prompt_context
        self.archiver = MemoryArchiver(store)
        self._locks: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()

    async def append_summary(self, session: Session, text: str) -> None:
        """A failed Dream journal write must not invalidate a committed checkpoint."""
        if not session.policy.persist or is_empty_summary(text):
            return
        try:
            await asyncio.to_thread(self.store.append_history, text, session_key=session.key)
        except OSError as exc:
            logger.error("Failed to append summary to Dream history for {}: {}", session.key, exc)

    async def archive_session(
        self, session: Session, *, archive_end: int, runtime: LLMRuntime, checkpoint: bool = False,
    ) -> str | HistorySummary | None:
        """A detached /new snapshot must cover everything. A checkpoint can keep a suffix."""
        if not session.message_offset <= session.last_archived <= archive_end <= session.total_message_count:
            raise ArchiveError("Archive range is outside the loaded message window")
        unfitted = session.unfitted_tool_batch()
        if unfitted is not None:
            archive_end = min(archive_end, session.message_offset + unfitted)
        history, positions = await asyncio.to_thread(session.get_archive_history, archive_end)
        if not history:
            return None
        session_summary = session_summary_from_metadata(session.metadata, fallback_last_active=session.updated_at)
        if self._input_token_budget(runtime) <= 0:
            raise ArchiveBudgetError("No input budget for the archive request")
        channel = session.key.split(":", 1)[0] if ":" in session.key else None
        workspace: Path | None = None
        if self._resolve_prompt_context is not None:
            channel, workspace = self._resolve_prompt_context(session)
        build = partial(
            self._build_messages,
            channel=channel,
            workspace=workspace,
            current_message=None,
            session_key=session.key,
            runtime=runtime,
        )
        for row, position in zip(history, positions, strict=True):
            row["_source_index"] = position
        rows = await asyncio.to_thread(build, history=history, session_summary=session_summary)
        positions = [m.pop("_source_index", -1) for m in rows]
        tools = self._get_tool_definitions()
        current = session if archive_end == session.total_message_count else None
        if not checkpoint:
            return await self.archiver.archive(
                history, runtime=runtime, session_key=session.key, history=ContextGovernor.merge_adjacent_users(rows),
                request_tools=tools, current_session=current, input_token_budget=self._input_token_budget(runtime),
                fit_archive=partial(self._fit_replay, session.key, tools),
            )

        def rebuild(text: str, tail: list[dict[str, Any]]) -> list[dict[str, Any]]:
            return build(history=tail, session_summary={"text": text, "last_active": session.updated_at.isoformat()})

        result, _ = await self._fit_replay(session.key, tools, runtime, rows, rebuild, current)
        if not result:
            return None
        if result.retained:
            archive_end = positions[-result.retained]
            if archive_end <= session.last_archived:
                raise ArchiveError("Cannot map the retained history to a session row")
        return replace(result, retained=session.total_message_count - archive_end)

    async def _fit_replay(
        self, key: str, tools: list[dict[str, Any]], runtime: LLMRuntime, rows: list[dict[str, Any]],
        rebuild: Callable[[str, list[dict[str, Any]]], list[dict[str, Any]]] | None = None,
        current: Session | None = None,
    ) -> _Replay:
        """Summarize until the next chat or the outstanding archive request fits."""
        budget = self._input_token_budget(runtime)
        archive = rebuild is None
        if rebuild is None:
            prefix = ContextCompactionState.summary_builder(rows)

            def archive_replay(text: str, tail: list[dict[str, Any]]) -> list[dict[str, Any]]:
                return [*prefix(text), *with_replay_opener(tail)]

            rebuild = archive_replay
        else:
            budget -= CONTEXT_SAFETY_BUFFER
        summarize = partial(self.summarize_history, runtime=runtime, session_key=key, tools=tools)
        result = await summarize(rows, current_session=current)
        while result:
            tail = rows[-result.retained:] if result.retained else []
            replay = await asyncio.to_thread(rebuild, result.text, tail)
            merged = await asyncio.to_thread(ContextGovernor.merge_adjacent_users, replay)
            if archive:
                merged.append(_archive_instruction(sum(m["role"] != "system" for m in merged)))
            tokens, _ = await asyncio.to_thread(estimate_prompt_tokens_chain, runtime.provider, runtime.model, merged, tools)
            estimated = math.ceil(tokens * result.scale)
            if estimated <= budget:
                return result, merged
            if not tail:
                raise ArchiveBudgetError(f"Compacted replay exceeds the input budget: {estimated}/{budget}")
            result = await summarize(replay, result)
        return None, []

    def get_lock(self, session_key: str) -> asyncio.Lock:
        """Return the shared consolidation lock for one session."""
        return self._locks.setdefault(session_key, asyncio.Lock())

    async def summarize_history(
        self, rows: list[dict[str, Any]], previous: MeasuredArchivePrefix | HistorySummary | None = None, *,
        runtime: LLMRuntime, session_key: str, tools: list[dict[str, Any]],
        saved_session: Session | None = None, current_session: Session | None = None,
    ) -> HistorySummary | None:
        """Summarize one prefix. Later passes keep the scale, not the original request's usage."""
        history = await asyncio.to_thread(ContextGovernor.merge_adjacent_users, rows)
        session = saved_session or current_session
        measured_prefix = previous if isinstance(previous, MeasuredArchivePrefix) else None
        if session and not previous and history and history[-1].get("role") == "assistant":
            digest = session.metadata.get("_archive_input_digest")
            usage = LLMUsage.from_dict(session.metadata.get("_last_usage"))
            if digest and usage and usage.context_tokens:
                saved = MeasuredArchivePrefix(runtime.provider, runtime.model, history[:-1], tools, usage.context_tokens)
                if await asyncio.to_thread(saved.digest, runtime) == digest:
                    measured_prefix = saved
        scale = previous.scale if isinstance(previous, HistorySummary) else 1.0
        if measured_prefix and measured_prefix.matches(runtime, history, tools):
            local, _ = await asyncio.to_thread(
                estimate_prompt_tokens_chain, runtime.provider, runtime.model, measured_prefix.messages, tools,
            )
            if local > 0:
                scale = max(1.0, measured_prefix.input_tokens / local)
        summarize = partial(
            self.summarize_transcript, runtime=runtime, session_key=session_key, tools=tools, persist=False, token_scale=scale,
        )
        retained = 0
        try:
            text = await summarize(history, measured_prefix, current_session=current_session)
        except _ArchiveInputTooLargeError:
            end = await asyncio.to_thread(_fitting_prefix, rows, runtime, tools, self._input_token_budget(runtime), scale)
            if end is None:
                raise
            retained = len(rows) - end
            if isinstance(previous, HistorySummary) and retained >= previous.retained:
                raise
            text = await summarize(await asyncio.to_thread(ContextGovernor.merge_adjacent_users, rows[:end]))
        return HistorySummary(text, retained, scale) if text else None

    async def summarize_transcript(
        self,
        accepted_messages: list[dict[str, Any]],
        measured_prefix: MeasuredArchivePrefix | None = None,
        *,
        runtime: LLMRuntime,
        session_key: str,
        tools: list[dict[str, Any]],
        provider_state: ProviderConversationState | None = None,
        current_session: Session | None = None,
        token_scale: float = 1.0,
        persist: bool = True,
    ) -> str | None:
        """Summarize the exact transcript prefix already accepted by the model."""
        source_messages = [
            dict(message)
            for message in accepted_messages
            if message.get("role") != "system"
        ]
        if not source_messages:
            return None

        input_token_budget = self._input_token_budget(runtime)
        return await self.archiver.archive(
            source_messages,
            runtime=runtime,
            session_key=session_key,
            history=accepted_messages,
            request_tools=tools,
            retry_budget=RetryBudget(remaining=2),
            input_token_budget=input_token_budget,
            measured_prefix=measured_prefix,
            provider_state=provider_state,
            current_session=current_session,
            fit_archive=partial(self._fit_replay, session_key, tools),
            token_scale=token_scale,
            persist=persist,
        )

    async def summarize_provider_compaction(
        self,
        state: ProviderConversationState,
        fallback_messages: list[dict[str, Any]],
        *,
        runtime: LLMRuntime,
        session_key: str,
        tools: list[dict[str, Any]],
        persist: bool = True,
    ) -> str | None:
        """Prompt a native compacted state without replaying its raw history."""
        return await self.summarize_transcript(
            fallback_messages,
            runtime=runtime,
            session_key=session_key,
            tools=tools,
            provider_state=state,
            persist=persist,
        )

    def estimate_session_prompt_tokens(
        self,
        session: Session,
        *,
        runtime: LLMRuntime,
    ) -> tuple[int, str]:
        """Estimate prompt size from the full replayable session history."""
        history = session.get_text_history()
        channel = session.key.split(":", 1)[0] if ":" in session.key else None
        summary = session_summary_from_metadata(
            session.metadata,
            fallback_last_active=session.updated_at,
        )
        probe_messages = self._build_messages(
            history=history,
            current_message="[token-probe]",
            channel=channel,
            session_summary=summary,
            runtime=runtime,
        )
        return estimate_prompt_tokens_chain(
            runtime.provider,
            runtime.model,
            ContextGovernor.merge_adjacent_users(probe_messages),
            self._get_tool_definitions(),
        )

    def _input_token_budget(self, runtime: LLMRuntime) -> int:
        return runtime.context_window_tokens - max(0, runtime.generation.max_tokens)

    async def compact_idle_session(
        self,
        session_key: str,
        *,
        runtime: LLMRuntime,
        events: EventSink = NO_EVENTS,
        notify: bool = False,
        reason: CompactionReason | None = None,
    ) -> str | None:
        """Replace archived history with a summary checkpoint."""
        lock = self.get_lock(session_key)
        async with lock:
            await self.sessions.state.discard(session_key)
            session = await self.sessions.state.get_replay(session_key)

            # The next model request fits this recovered read batch. Archiving it first
            # would send the unread file bodies to the summarizer instead.
            if session.unfitted_tool_batch() is not None:
                return ""
            messages_to_archive = session.replay_messages()
            has_new_messages = any(
                not message.get("_command") and not is_summary_checkpoint(message)
                for message in messages_to_archive
            )
            if not has_new_messages:
                return ""

            compaction_id = uuid4().hex
            await events.emit(
                ContextCompactionEvent(compaction_id=compaction_id, phase="started", notify=notify, reason=reason),
            )
            archive_end = session.total_message_count
            try:
                source_scope = (
                    capture_sources() if events.accepts(PromptSourcesEvent) else nullcontext()
                )
                with source_scope as capture:
                    result = await self.archive_session(session, archive_end=archive_end, runtime=runtime, checkpoint=True)
                if isinstance(result, HistorySummary):
                    archive_end -= result.retained
                    summary = result.text
                else:
                    summary = result
                if summary:
                    await self.sessions.state.commit_summary(session, summary, archive_end=archive_end)
                    await self.append_summary(session, summary)
            except (Exception, asyncio.CancelledError) as exc:
                await events.emit(
                    ContextCompactionEvent(
                        compaction_id=compaction_id,
                        phase="cancelled" if isinstance(exc, asyncio.CancelledError) else "failed",
                        notify=notify,
                        reason=reason,
                    ),
                )
                raise
            if not summary:
                await events.emit(
                    ContextCompactionEvent(compaction_id=compaction_id, phase="failed", notify=notify, reason=reason),
                )
                return None

            async def publish_success() -> None:
                # Refresh the system graph without exposing archive-only sources.
                if capture is not None and (sources := capture.drain_system()) is not None:
                    await events.emit(sources)
                await events.emit(
                    ContextCompactionEvent(
                        compaction_id=compaction_id,
                        phase="succeeded",
                        notify=notify,
                        reason=reason,
                    ),
                )

            await shield_and_drain(publish_success())
            logger.info(
                "Idle-session compact for {}: archived={}, visible={}, retained={}, summary={}",
                session_key,
                archive_end - session.last_archived,
                len(session.get_text_history()),
                session.total_message_count - archive_end,
                bool(summary),
            )

            return summary
