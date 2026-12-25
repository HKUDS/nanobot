from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, TypedDict, cast

from loguru import logger

from nanobot.agent.tools.context import BACKGROUND_CHECK_META, RequestContext
from nanobot.bus.delivery import DELIVERY_RUN_META
from nanobot.bus.events import INBOUND_META_MESSAGE_SOURCE, InboundMessage
from nanobot.bus.outbound_events import SessionUpdatedEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.notification_routes import TurnRoute, notification_metadata
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults
from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY, WorkspaceScope
from nanobot.session.history_visibility import HIDDEN_HISTORY_META
from nanobot.session.manager import SessionManager, SessionPolicy
from nanobot.session.model_selection import SESSION_MODEL_KEYS, SessionModelPreset
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.session.types import PARENT_SESSION_KEY, SESSION_TYPE_KEY, SessionType
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.prompt_templates import render_template

_WEBUI_CHANNEL = "websocket"

SUBAGENT = SessionType("subagent", needs_handle=False, public_history=False)
SUBAGENT_METADATA_KEY = "subagent_task"
SUBAGENT_RUN_META = "_subagent_run_id"
SUBAGENT_SPAWN_SENDER = "subagent_spawn"

SubagentState = Literal[
    "queued", "running", "done", "incomplete", "error", "cancelled", "interrupted",
]
_ACTIVE_STATES = frozenset({"queued", "running"})


class SubagentControlError(ValueError):
    pass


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
    created_at: float
    completed_at: float | None
    elapsed_seconds: float
    result: str | None
    stop_reason: str | None
    error: str | None


@dataclass(frozen=True, slots=True)
class SubagentTurnOutcome:
    final_content: str | None = None
    stop_reason: str | None = None
    error: str | None = None
    cancelled: bool = False


@dataclass(frozen=True, slots=True)
class ScheduledTaskResult:
    session_key: str
    content: str


@dataclass(frozen=True, slots=True)
class SubagentTaskSpec:
    task: str
    title: str | None = None
    model_preset: str | None = None


@dataclass(frozen=True, slots=True)
class SubagentRunOutput:
    task_id: str
    session_key: str
    title: str
    state: SubagentState
    result: str
    promoted: bool = False
    stop_reason: str | None = None


@dataclass(frozen=True, slots=True)
class _BufferedCohortNotice:
    seq: int
    task_id: str
    session_key: str
    parent_key: str
    parent_generation: str | None
    origin_message_id: str | None
    state: SubagentState
    stop_reason: str | None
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
    origin_message_id: str | None = None
    log_content: bool = True
    check_route: TurnRoute | None = None
    cohort_key: tuple[str, str] | None = None
    seq: int = 0
    runner_task: asyncio.Task[str] | None = None
    slot_held: bool = False
    promoted: bool = False
    enqueue_started: bool = False
    dispatched: bool = False
    suppress_notice: bool = False
    cancelled: bool = False
    settled: bool = False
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
    if value in {"queued", "running", "done", "incomplete", "error", "cancelled", "interrupted"}:
        return cast(SubagentState, value)
    return "error"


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
        self._admitting = 0
        self._next_seq = 0
        self._cohort_admitting: dict[tuple[str, str], int] = {}
        self._cohort_notices: dict[tuple[str, str], list[_BufferedCohortNotice]] = {}
        self._closed = False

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
            "created_at": created_at,
            "completed_at": completed_at,
            "elapsed_seconds": elapsed_seconds,
            "result": _as_optional_str(task.get("result")),
            "stop_reason": _as_optional_str(task.get("stop_reason")),
            "error": _as_optional_str(task.get("error")),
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
        title: str | None = None,
        wait: bool = False,
        session_policy: SessionPolicy | None = None,
        parent_generation: str | None = None,
    ) -> str:
        entry = await self._start(
            task, parent_key=parent_key, origin_turn_id=origin_turn_id, origin_message_id=origin_message_id,
            workspace_scope=workspace_scope, model_preset=model_preset, title=title, suppress_notice=wait,
            session_policy=session_policy, parent_generation=parent_generation,
        )
        if wait:
            return await self._wait(entry)
        return f"Subagent started (id: {entry.task_id})."

    async def create_many(
        self,
        specs: Sequence[SubagentTaskSpec],
        *,
        parent_key: str,
        origin_turn_id: str | None = None,
        origin_message_id: str | None = None,
        workspace_scope: WorkspaceScope | None = None,
        wait: bool = False,
        session_policy: SessionPolicy | None = None,
        parent_generation: str | None = None,
    ) -> list[SubagentRunOutput]:
        if not specs:
            raise SubagentControlError("create_many requires at least one task")
        self.bus.admission.check()
        if self._closed or len(self._active) + self._admitting + len(specs) > self.MAX_ACTIVE:
            raise SubagentControlError("subagent service is closed or at task capacity")

        normalized_specs: list[SubagentTaskSpec] = []
        for spec in specs:
            clean_task = spec.task.strip()
            if not clean_task:
                raise SubagentControlError("each task must be a non-empty string")
            clean_title = spec.title.strip() if spec.title and spec.title.strip() else None
            normalized_preset: str | None = None
            if spec.model_preset is not None:
                clean_preset = spec.model_preset.strip()
                if not clean_preset:
                    raise SubagentControlError("model_preset must be a non-empty string")
                if self._resolve_preset is None:
                    raise SubagentControlError("model presets are not available")
                try:
                    normalized_preset = self._resolve_preset(clean_preset)
                except (KeyError, ValueError) as exc:
                    detail = str(exc.args[0]) if exc.args else str(exc)
                    raise SubagentControlError(detail) from exc
            normalized_specs.append(SubagentTaskSpec(
                task=clean_task,
                title=clean_title,
                model_preset=normalized_preset,
            ))

        cohort_id = (origin_turn_id or f"batch:{uuid.uuid4().hex}") if not wait else origin_turn_id
        start_results = await asyncio.gather(
            *(
                self._start(
                    spec.task,
                    parent_key=parent_key,
                    origin_turn_id=origin_turn_id,
                    origin_message_id=origin_message_id,
                    workspace_scope=workspace_scope,
                    model_preset=spec.model_preset,
                    title=spec.title,
                    suppress_notice=wait,
                    session_policy=session_policy,
                    parent_generation=parent_generation,
                    cohort_id=cohort_id,
                )
                for spec in normalized_specs
            ),
            return_exceptions=True,
        )

        entries: list[_ActiveChild] = []
        errors: list[BaseException] = []
        for item in start_results:
            if isinstance(item, BaseException):
                errors.append(item)
            else:
                entries.append(item)
        if errors:
            if entries:
                await self._cancel_entries(entries, force=True)
            first_error = errors[0]
            if isinstance(first_error, (SubagentControlError, asyncio.CancelledError)):
                raise first_error
            raise SubagentControlError(str(first_error)) from first_error

        if not wait:
            return [
                SubagentRunOutput(
                    task_id=entry.task_id,
                    session_key=entry.session_key,
                    title=_preview_title(spec.title or spec.task),
                    state="queued",
                    result="",
                )
                for entry, spec in zip(entries, normalized_specs, strict=True)
            ]

        wait_tasks = [asyncio.create_task(self._wait(entry)) for entry in entries]
        try:
            raw_results = await asyncio.gather(*wait_tasks)
        except asyncio.CancelledError:
            for task_obj in wait_tasks:
                task_obj.cancel()
            await asyncio.gather(*wait_tasks, return_exceptions=True)
            await self._cancel_entries(entries)
            raise

        outputs: list[SubagentRunOutput] = []
        for entry, spec, result_text in zip(entries, normalized_specs, raw_results, strict=True):
            header = await self.sessions.state.read_header(entry.session_key)
            projected = (
                self._project_record(entry.session_key, header.metadata, expected_parent=parent_key)
                if header is not None
                else None
            )
            if projected is not None:
                outputs.append(SubagentRunOutput(
                    task_id=entry.task_id,
                    session_key=entry.session_key,
                    title=projected["title"],
                    state=projected["state"],
                    result=result_text,
                    promoted=projected["promoted"],
                    stop_reason=projected["stop_reason"],
                ))
            else:
                fallback_state: SubagentState = "error" if result_text.startswith("Error:") else "done"
                outputs.append(SubagentRunOutput(
                    task_id=entry.task_id,
                    session_key=entry.session_key,
                    title=_preview_title(spec.title or spec.task),
                    state=fallback_state,
                    result=result_text,
                    promoted=entry.promoted,
                    stop_reason=None,
                ))
        return outputs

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

    def _cohort_has_active_background(self, cohort_key: tuple[str, str]) -> bool:
        if self._cohort_admitting.get(cohort_key, 0) > 0:
            return True
        return any(
            entry.cohort_key == cohort_key
            and not entry.settled
            and not entry.promoted
            and not entry.cancelled
            and not entry.suppress_notice
            and entry.check_route is None
            for entry in self._active.values()
        )

    async def _start(
        self, task: str, *, parent_key: str, suppress_notice: bool = False,
        origin_turn_id: str | None = None, origin_message_id: str | None = None,
        workspace_scope: WorkspaceScope | None = None, model_preset: str | None = None,
        session_policy: SessionPolicy | None = None, parent_generation: str | None = None,
        check_route: TurnRoute | None = None, prompt: str | None = None, title: str | None = None,
        cohort_id: str | None = None,
    ) -> _ActiveChild:
        self.bus.admission.check()
        if self._closed or len(self._active) + self._admitting >= self.MAX_ACTIVE:
            raise SubagentControlError("subagent service is closed or at task capacity")

        effective_cohort = (cohort_id or origin_turn_id) if (not suppress_notice and check_route is None) else None
        cohort_key = (parent_key, effective_cohort) if effective_cohort else None
        self._admitting += 1
        if cohort_key is not None:
            self._cohort_admitting[cohort_key] = self._cohort_admitting.get(cohort_key, 0) + 1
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
                    },
                }
                if self._is_webui_key(parent_key):
                    metadata["webui"] = True
                if isinstance(title, str) and title.strip():
                    metadata["title"] = _preview_title(title.strip())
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

                if model_preset is not None:
                    clean_preset = model_preset.strip()
                    if not clean_preset:
                        raise SubagentControlError("model_preset must be a non-empty string")
                    if self._resolve_preset is None:
                        raise SubagentControlError("model presets are not available")
                    try:
                        normalized_preset = self._resolve_preset(clean_preset)
                    except (KeyError, ValueError) as exc:
                        detail = str(exc.args[0]) if exc.args else str(exc)
                        raise SubagentControlError(detail) from exc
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

                loop = asyncio.get_running_loop()
                seq = self._next_seq
                self._next_seq += 1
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
                    origin_message_id=origin_message_id,
                    log_content=child.policy.log_content,
                    check_route=check_route,
                    cohort_key=cohort_key,
                    seq=seq,
                )
                self._active[task_id] = entry
        finally:
            self._admitting -= 1
            if cohort_key is not None:
                remaining = self._cohort_admitting.get(cohort_key, 1) - 1
                if remaining <= 0:
                    self._cohort_admitting.pop(cohort_key, None)
                else:
                    self._cohort_admitting[cohort_key] = remaining
                if cohort_key in self._cohort_notices and not self._cohort_has_active_background(cohort_key):
                    await self._flush_cohort_notices(cohort_key)

        runner = asyncio.create_task(self._run_child(entry), name=f"subagent:{task_id}")
        entry.runner_task = runner
        runner.add_done_callback(lambda _t: self._active.pop(task_id, None))
        await self._notify_parent_ui(parent_key)

        return entry

    def complete_turn(
        self,
        msg: InboundMessage,
        *,
        final_content: str | None = None,
        stop_reason: str | None = None,
        error: BaseException | str | None = None,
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
                final_content=final_content, stop_reason=stop_reason,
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
                        msg = InboundMessage(
                            channel="system",
                            sender_id=SUBAGENT_SPAWN_SENDER,
                            chat_id=entry.session_key,
                            content=entry.prompt,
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
        entry.settled = True
        return await self._settle_child(entry, outcome)

    async def _settle_child(self, entry: _ActiveChild, outcome: SubagentTurnOutcome) -> str:
        entry.settled = True
        max_chars = self.settings_store.current.max_tool_result_chars
        if outcome.cancelled:
            state: SubagentState = "cancelled"
            result_text = "Task cancelled."
            stop_reason: str | None = "cancelled"
            err: str | None = None
        elif outcome.error or outcome.stop_reason in {"error", "empty_final_response"}:
            state = "error"
            err = (outcome.error or "subagent execution failed")[:max_chars]
            result_text = f"Error: {err}"
            stop_reason = outcome.stop_reason or "error"
        elif outcome.stop_reason == "max_iterations":
            state = "incomplete"
            result_text = (outcome.final_content or "Iteration limit reached.")[:max_chars]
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
                result_text = result_text[:max_chars]
            stop_reason = outcome.stop_reason
            err = None

        async with self._settle_slots:
            header = await self.sessions.state.read_header(entry.session_key)
        is_promoted = entry.promoted or (
            header is not None and self.sessions.types.public_history(header.metadata)
        )
        if not is_promoted and self._cleanup_session_processes is not None:
            try:
                await shield_and_drain(self._cleanup_session_processes(entry.session_key))
            except Exception:
                logger.opt(exception=entry.log_content).error(
                    "Subagent [{}] process cleanup failed", entry.task_id,
                )
        settled: SubagentRecord | None = None
        if header is not None and header.generation == entry.session_generation:
            preview = result_text[:2000] if state in {"done", "incomplete"} else None
            async with self._settle_slots:
                settled = await self._update_task_fields(
                    entry.session_key,
                    {
                        "state": state,
                        "completed_at": time.time(),
                        "result": preview,
                        "stop_reason": stop_reason,
                        "error": err,
                    },
                )
            await self._notify_parent_ui(entry.parent_key)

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

        if entry.suppress_notice and state == "incomplete":
            return f"[Subagent {state} ({stop_reason})]\n{result_text}"[:max_chars]

        if not entry.suppress_notice and not self._closed:
            if entry.cohort_key is None:
                await self._announce_result(
                    entry,
                    title=display_title,
                    result=result_text,
                    state=state,
                    stop_reason=stop_reason,
                )
            else:
                rendered = render_template(
                    "agent/subagent_announce.md",
                    instructions=entry.task_text,
                    session_key=entry.session_key,
                    title=display_title,
                    result=result_text,
                    state=state,
                    stop_reason=stop_reason,
                )
                self._cohort_notices.setdefault(entry.cohort_key, []).append(_BufferedCohortNotice(
                    seq=entry.seq,
                    task_id=entry.task_id,
                    session_key=entry.session_key,
                    parent_key=entry.parent_key,
                    parent_generation=entry.parent_generation,
                    origin_message_id=entry.origin_message_id,
                    state=state,
                    stop_reason=stop_reason,
                    content=rendered,
                ))
                if not self._cohort_has_active_background(entry.cohort_key):
                    await self._flush_cohort_notices(entry.cohort_key)

        return result_text

    async def _flush_cohort_notices(self, cohort_key: tuple[str, str]) -> None:
        items = self._cohort_notices.pop(cohort_key, None)
        if not items or self._closed:
            return
        items.sort(key=lambda item: item.seq)
        parent_key = cohort_key[0]
        expected_generation = items[0].parent_generation
        async with self._settle_slots:
            parent = await self.sessions.state.read_header(parent_key)
        if parent is None:
            return
        if expected_generation is not None and parent.generation != expected_generation:
            return
        eligible: list[_BufferedCohortNotice] = []
        for item in items:
            latest_child = self.sessions.state.peek_header(item.session_key)
            if latest_child is not None and self.sessions.types.public_history(latest_child.metadata):
                continue
            eligible.append(item)
        if not eligible:
            return

        primary = eligible[0]
        if len(eligible) == 1:
            content = primary.content
            hidden_meta: dict[str, Any] = {
                "kind": "subagent_result",
                "subagent_task_id": primary.task_id,
            }
            metadata: dict[str, Any] = {
                "injected_event": "subagent_result",
                "subagent_task_id": primary.task_id,
                "subagent_session_key": primary.session_key,
                "subagent_state": primary.state,
                "subagent_stop_reason": primary.stop_reason,
                HIDDEN_HISTORY_META: hidden_meta,
            }
        else:
            content = render_template(
                "agent/subagent_announce_batch.md",
                results=[item.content for item in eligible],
                strip=True,
            )
            task_ids = [item.task_id for item in eligible]
            session_keys = [item.session_key for item in eligible]
            hidden_meta = {
                "kind": "subagent_result",
                "subagent_task_id": primary.task_id,
                "subagent_task_ids": task_ids,
            }
            metadata = {
                "injected_event": "subagent_result",
                "subagent_task_id": primary.task_id,
                "subagent_session_key": primary.session_key,
                "subagent_state": primary.state,
                "subagent_stop_reason": primary.stop_reason,
                "subagent_task_ids": task_ids,
                "subagent_session_keys": session_keys,
                HIDDEN_HISTORY_META: hidden_meta,
            }
        origin_msg_id = next((item.origin_message_id for item in eligible if item.origin_message_id), None)
        if origin_msg_id:
            metadata["origin_message_id"] = origin_msg_id
        await self.bus.publish_inbound(InboundMessage(
            channel="system",
            sender_id="subagent",
            chat_id=parent_key,
            content=content,
            session_key_override=parent_key,
            session_generation=primary.parent_generation,
            require_existing_session=True,
            metadata=metadata,
        ))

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
        if entry.dispatched:
            await self._cancel_session(entry.session_key)
        if not entry.turn_future.done():
            entry.turn_future.set_result(SubagentTurnOutcome(stop_reason="cancelled", cancelled=True))
        if entry.runner_task is not None and not entry.runner_task.done():
            if not entry.dispatched:
                entry.runner_task.cancel()
            await asyncio.wait({entry.runner_task}, timeout=self.CANCEL_WAIT_SECONDS)
        if (
            not force
            and entry.cohort_key is not None
            and self._cancelling_parents.get(entry.parent_key, 0) == 0
            and entry.cohort_key in self._cohort_notices
            and not self._cohort_has_active_background(entry.cohort_key)
        ):
            await self._flush_cohort_notices(entry.cohort_key)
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
            if record is not None and record["state"] in _ACTIVE_STATES:
                await self._update_task_fields(
                    key, {"state": "cancelled", "completed_at": time.time(), "stop_reason": "cancelled"},
                )
                await self._notify_parent_ui(owner)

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

    def _drop_parent_cohort_notices(self, parent_key: str) -> None:
        for cohort_key in [key for key in self._cohort_notices if key[0] == parent_key]:
            self._cohort_notices.pop(cohort_key, None)

    async def cancel_by_parent(self, parent_key: str) -> int:
        self._drop_parent_cohort_notices(parent_key)
        entries = [entry for entry in list(self._active.values()) if entry.parent_key == parent_key]
        if not entries:
            return 0
        self._cancelling_parents[parent_key] = self._cancelling_parents.get(parent_key, 0) + 1
        try:
            return await self._cancel_entries(entries)
        finally:
            self._drop_parent_cohort_notices(parent_key)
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

        def _apply(metadata: dict[str, Any]) -> SubagentRecord:
            if metadata.get(PARENT_SESSION_KEY) != owner or SUBAGENT_METADATA_KEY not in metadata:
                raise SessionConflictError("task unavailable")
            metadata.pop(SESSION_TYPE_KEY, None)
            metadata["webui"] = True
            raw_task = metadata.get(SUBAGENT_METADATA_KEY)
            if isinstance(raw_task, dict):
                cur = cast(dict[str, Any], raw_task)
                rev = cur.get("revision")
                metadata[SUBAGENT_METADATA_KEY] = {**cur, "revision": (rev + 1) if isinstance(rev, int) and rev > 0 else 2}
            if workspace_scope_metadata is not None and WORKSPACE_SCOPE_METADATA_KEY not in metadata:
                metadata[WORKSPACE_SCOPE_METADATA_KEY] = dict(workspace_scope_metadata)
            projected = self._project_record(key, metadata, expected_parent=owner)
            if projected is None:
                raise SessionConflictError("task unavailable")
            return projected

        try:
            record, _ = await self.sessions.state.mutate_metadata(key, _apply)
        except SessionConflictError as exc:
            raise SubagentControlError(str(exc)) from exc

        for cohort_key, notices in list(self._cohort_notices.items()):
            if cohort_key[0] != owner:
                continue
            filtered = [notice for notice in notices if notice.task_id != task_id]
            if filtered:
                self._cohort_notices[cohort_key] = filtered
            else:
                self._cohort_notices.pop(cohort_key, None)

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
            if (
                entry.cohort_key is not None
                and entry.cohort_key in self._cohort_notices
                and not self._cohort_has_active_background(entry.cohort_key)
            ):
                await self._flush_cohort_notices(entry.cohort_key)
            refreshed = await self.sessions.state.read_header(key)
            if refreshed is not None:
                latest = self._project_record(key, refreshed.metadata, expected_parent=owner)
                if latest is not None:
                    record = latest
        await self._notify_parent_ui(owner)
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
        self._cohort_notices.clear()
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
        return bool(self._active) or self._admitting > 0 or bool(self._cohort_notices)
