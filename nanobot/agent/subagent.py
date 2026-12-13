from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Awaitable, Callable, Collection, Mapping
from copy import deepcopy
from dataclasses import dataclass, replace
from functools import partial
from typing import Any, Literal

from loguru import logger

from nanobot.agent.hook import AgentHook, AgentHookContext
from nanobot.agent.runner import AgentCheckpoint, AgentRunResult, CheckpointCallback
from nanobot.agent.subagent_sessions import SubagentSessionError, SubagentSessions
from nanobot.agent.subagent_status import SubagentStatus
from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.exec_session import ExecSessionManager
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeEventContext, SubagentTaskChanged
from nanobot.config.live_settings import SettingsSnapshot, SettingsStore
from nanobot.config.schema import AgentDefaults
from nanobot.context_sources import without_source_capture
from nanobot.llm_usage.context import LLMUsageSource, current_llm_usage_source
from nanobot.providers.base import ToolCallRequest
from nanobot.security.workspace_access import WorkspaceScope
from nanobot.session.manager import Session, SessionManager, SessionPolicy
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.llm_runtime import LLMRuntime
from nanobot.utils.prompt_templates import render_template


@dataclass(frozen=True, slots=True)
class SubagentTurnRequest:
    """Single-engine turn specification passed from SubagentManager to AgentLoop."""

    session_key: str
    session_generation: str
    channel: str
    task: str
    task_id: str
    runtime: LLMRuntime
    settings: SettingsSnapshot
    workspace_scope: WorkspaceScope | None
    hook: AgentHook
    checkpoint_callback: CheckpointCallback
    llm_usage_source: LLMUsageSource
    origin_message_id: str | None
    on_dispatched: Callable[[], None]
    check_active: Callable[[], None]


SubagentTurnRunner = Callable[[SubagentTurnRequest], Awaitable[AgentRunResult]]


class SubagentControlError(ValueError):
    """A task control request violates ownership or admission rules."""


@dataclass(frozen=True, slots=True)
class _SubagentOutcome:
    state: Literal["done", "incomplete", "error", "cancelled"]
    result: str
    stop_reason: str | None = None
    error: str | None = None


@dataclass(slots=True)
class _SubagentTask:
    status: SubagentStatus
    session: Session
    runtime: LLMRuntime
    settings: SettingsSnapshot
    origin_channel: str
    origin_chat_id: str
    session_generation: str | None
    llm_usage_source: LLMUsageSource
    workspace_scope: WorkspaceScope | None = None
    announce: bool = True
    begun: bool = False
    dispatched: bool = False
    suppress_notice: bool = False
    outcome: _SubagentOutcome | None = None
    cleanup_task: asyncio.Task[int] | None = None

    def raise_if_stopping(self) -> None:
        if self.outcome is not None:
            raise asyncio.CancelledError

    def decide(self, outcome: _SubagentOutcome) -> bool:
        if self.outcome is not None:
            return False
        self.outcome = outcome
        self.status.state = self.status.phase = "stopping"
        return True

    def finish(self, cleanup_error: str | None = None) -> _SubagentOutcome:
        if self.outcome is None:
            raise RuntimeError("cannot finish a task before execution has an outcome")
        max_chars = self.settings.max_tool_result_chars
        exec_outcome = self.outcome
        outcome = _SubagentOutcome("error", cleanup_error, "error", cleanup_error) if cleanup_error else exec_outcome
        status = self.status
        has_partial = outcome.state != "done" and bool(status.result)
        if has_partial and status.result:
            outcome = replace(outcome, result=status.result)
        status.state = status.phase = outcome.state
        status.finished_at, status.completed_at = time.monotonic(), time.time()
        status.result = outcome.result[:max_chars]
        status.partial = has_partial
        status.stop_reason = outcome.stop_reason
        status.error = outcome.error[:max_chars] if outcome.error else None
        status.task_description = status.task_description[:max_chars]
        status.label = status.label[:256]
        status.tool_events = []
        self.outcome = replace(
            exec_outcome, result=exec_outcome.result[:max_chars],
            error=exec_outcome.error[:max_chars] if exec_outcome.error else None,
        )
        return outcome


class _SubagentHook(AgentHook):
    """Update task status at AgentLoop runner boundaries."""

    def __init__(self, record: _SubagentTask, on_status: Callable[[SubagentStatus], Awaitable[None]]) -> None:
        super().__init__()
        self._record = record
        self._on_status = on_status

    def _remember_output(self, context: AgentHookContext) -> None:
        if not context.error and context.response and context.response.content and context.response.content.strip():
            self._record.status.result = context.response.content[:self._record.settings.max_tool_result_chars]
            self._record.status.partial = True

    async def before_execute_tools(self, context: AgentHookContext) -> None:
        self._remember_output(context)
        self._record.status.tool_events = [{"name": call.name, "status": "running"} for call in context.tool_calls]
        await self._on_status(self._record.status)

    async def before_execute_tool(
        self, context: AgentHookContext, tool_call: ToolCallRequest, tool: Tool | None, params: dict[str, Any],
    ) -> None:
        self._record.raise_if_stopping()

    async def after_iteration(self, context: AgentHookContext) -> None:
        status = self._record.status
        status.iteration, status.tool_events, status.usage = context.iteration, list(context.tool_events), context.usage
        self._remember_output(context)
        if context.error:
            status.error = str(context.error)
        await self._on_status(status)


class SubagentManager:
    """Coordinate concurrency, ownership, status, and wakeup for AgentLoop-backed subagents."""

    MAX_ACTIVE = 128
    MAX_TERMINAL = 128
    CANCEL_WAIT_SECONDS = 5.0

    def __init__(
        self,
        *,
        bus: MessageBus,
        settings_store: SettingsStore,
        session_manager: SessionManager,
        exec_session_manager: ExecSessionManager,
        run_turn: SubagentTurnRunner,
        cancel_session: Callable[[str], None],
        max_concurrent_subagents: int | None = None,
    ) -> None:
        self.bus = bus
        self.settings_store = settings_store
        self.sessions = SubagentSessions(session_manager)
        self._exec_session_manager = exec_session_manager
        self._run_turn = run_turn
        self._cancel_session = cancel_session
        self.max_concurrent_subagents = (
            max_concurrent_subagents if max_concurrent_subagents is not None
            else AgentDefaults().max_concurrent_subagents
        )
        self._run_slots = asyncio.Semaphore(self.max_concurrent_subagents)
        self._running_tasks: dict[str, asyncio.Task[str]] = {}
        self._tasks: dict[str, _SubagentTask] = {}
        self._terminal_statuses: dict[str, SubagentStatus] = {}
        self._closed = False
        self._admitting = 0

    async def _save_status(self, status: SubagentStatus) -> None:
        status.revision += 1
        if await self.sessions.save(status):
            self._publish_status(status)

    def _publish_status(self, status: SubagentStatus) -> None:
        record = self._tasks[status.task_id]
        self.bus.publish_nowait(SubagentTaskChanged(
            context=RuntimeEventContext(
                channel=record.origin_channel, chat_id=record.origin_chat_id, session_key=status.owner,
            ),
            task_id=status.task_id,
        ))

    async def recover_interrupted(self) -> None:
        await self.sessions.interrupt_pending()

    def _start_cleanup(self, record: _SubagentTask, *, retry: bool = False) -> asyncio.Task[int]:
        if retry and record.cleanup_task is not None and record.cleanup_task.done():
            record.cleanup_task = None
        if record.cleanup_task is None:
            record.cleanup_task = asyncio.create_task(
                self._exec_session_manager.terminate_by_owner(record.session.key)
            )
            record.cleanup_task.add_done_callback(lambda t: self._release_task(record) if not t.cancelled() and t.exception() is None else None)
        return record.cleanup_task

    def _release_task(self, record: _SubagentTask) -> None:
        cleanup = record.cleanup_task
        if (record.status.finished_at is not None and record.status.task_id not in self._running_tasks
                and cleanup is not None and cleanup.done()
                and not cleanup.cancelled() and cleanup.exception() is None):
            self._tasks.pop(record.status.task_id, None)

    async def _finish(self, record: _SubagentTask, cleanup_error: str | None = None) -> _SubagentOutcome:
        outcome = record.finish(cleanup_error)
        await self._save_status(record.status)
        self._terminal_statuses[record.status.task_id] = deepcopy(record.status)
        while len(self._terminal_statuses) > self.MAX_TERMINAL:
            del self._terminal_statuses[next(iter(self._terminal_statuses))]
        return outcome

    def _owned_status(self, task_id: str, owner: str | None) -> SubagentStatus:
        status = self._terminal_statuses.get(task_id)
        record = self._tasks.get(task_id)
        if status is None and record is not None and record.status.finished_at is None:
            status = record.status
        if owner:
            if not self.sessions.exists(owner) or not self.sessions.contains(task_id, owner):
                raise SubagentControlError("task unavailable")
            if status is None:
                status = self.sessions.status(task_id, owner)
        if not owner or status is None or status.owner != owner:
            raise SubagentControlError("task unavailable")
        return status

    def check(self, task_id: str, owner: str | None) -> SubagentStatus:
        """Return detached status for one task owned by the caller's session."""
        return deepcopy(self._owned_status(task_id, owner))

    def accepts_result(self, msg: InboundMessage, owner: str) -> bool:
        """Reject a completion whose owning child was removed after publication."""
        task_id = msg.metadata.get("subagent_task_id")
        return msg.sender_id != "subagent" or not isinstance(task_id, str) or self.sessions.contains(task_id, owner)

    async def promote(
        self, task_id: str, owner: str, *, title: str | None = None,
        workspace_scope_metadata: dict[str, Any] | None = None,
    ) -> tuple[str, SubagentStatus]:
        """Promote an owned persistent subagent session in-place into a public WebUI chat."""
        status = self._owned_status(task_id, owner)
        try:
            key, _ = await self.sessions.promote(
                task_id, owner, title=title or status.label, workspace_scope_metadata=workspace_scope_metadata,
            )
        except (SessionConflictError, SubagentSessionError) as exc:
            raise SubagentControlError(str(exc)) from exc
        return key, self.check(task_id, owner)

    async def cancel(self, task_id: str, owner: str | None) -> SubagentStatus:
        """Stop an owned task and return its detached state after the bounded wait."""
        status = self._owned_status(task_id, owner)
        record = self._tasks.get(task_id)
        if record is not None and record.status.finished_at is None:
            await self._cancel_task(record)
            status = record.status
        return deepcopy(status)

    async def _cancel_task(self, record: _SubagentTask, *, suppress_notice: bool = False) -> None:
        record.suppress_notice |= suppress_notice
        task = self._running_tasks.get(record.status.task_id)
        if record.decide(_SubagentOutcome("cancelled", "Task cancelled.", "cancelled")):
            await self._save_status(record.status)
            if record.dispatched:
                self._cancel_session(record.session.key)
            elif task is not None and record.begun and not task.done():
                task.cancel()
        if record.status.finished_at is None:
            self._start_cleanup(record)
        if task is not None:
            await asyncio.wait({task}, timeout=self.CANCEL_WAIT_SECONDS)

    def runtime_statuses(self) -> Mapping[str, SubagentStatus]:
        return {
            **{tid: deepcopy(r.status) for tid, r in self._tasks.items() if r.status.finished_at is None},
            **deepcopy(self._terminal_statuses),
        }

    def _merge_session_statuses(
        self, session_key: str, runtime: Mapping[str, SubagentStatus], *, include_history: bool,
        turns: Collection[str] | None = None, tracked: Collection[str] = (),
    ) -> Mapping[str, SubagentStatus]:
        def read() -> Mapping[str, SubagentStatus]:
            if not self.sessions.exists(session_key):
                return {}
            if not include_history:
                statuses: dict[str, SubagentStatus] = {}
            elif turns is None:
                statuses = self.sessions.load(session_key)
            else:
                statuses = self.sessions.load_turns(session_key, turn_ids=list(turns))
                if outside := [tid for tid in tracked if tid not in statuses]:
                    statuses.update(self.sessions.load_tracked(session_key, outside))
            for tid, status in runtime.items():
                if self.sessions.contains(tid, session_key):
                    persisted = statuses.get(tid)
                    if persisted is None or status.revision >= persisted.revision:
                        statuses[tid] = status
            return statuses

        return self.sessions.read_batch(read)

    def _runtime_for(self, session_key: str, turns: Collection[str] | None, tracked: Collection[str]) -> dict[str, SubagentStatus]:
        turn_set, tracked_set = (None if turns is None else set(turns)), set(tracked)
        return {
            **{tid: deepcopy(r.status) for tid, r in self._tasks.items()
               if r.status.owner == session_key and r.status.finished_at is None},
            **{tid: deepcopy(s) for tid, s in self._terminal_statuses.items()
               if s.owner == session_key and (turn_set is None or tid in tracked_set or s.origin_turn_id in turn_set)},
        }

    def statuses_for_session(
        self, session_key: str | None, *, include_history: bool = True,
        turns: Collection[str] | None = None, tracked: Collection[str] = (),
    ) -> Mapping[str, SubagentStatus]:
        if not session_key:
            return {}
        return self._merge_session_statuses(
            session_key, self._runtime_for(session_key, turns, tracked),
            include_history=include_history, turns=turns, tracked=tracked,
        )

    async def read_statuses_for_session(
        self, session_key: str, *, turns: Collection[str] | None = None, tracked: Collection[str] = (),
    ) -> Mapping[str, SubagentStatus]:
        return await asyncio.to_thread(
            self._merge_session_statuses, session_key, self._runtime_for(session_key, turns, tracked),
            include_history=True, turns=turns, tracked=tracked,
        )

    async def _create_task(
        self, task: str, label: str | None, origin_channel: str, origin_chat_id: str,
        session_key: str | None, origin_message_id: str | None, temperature: float | None,
        workspace_scope: WorkspaceScope | None, runtime: LLMRuntime, *, announce: bool,
        origin_turn_id: str | None, session_policy: SessionPolicy | None, session_generation: str | None = None,
    ) -> _SubagentTask:
        self.bus.admission.check()
        if temperature is not None:
            runtime = runtime.with_generation_overrides(temperature=temperature)
        if self._closed or len(self._tasks) + self._admitting >= self.MAX_ACTIVE:
            raise SubagentControlError("subagent manager is closed or at task capacity")
        owner = session_key or f"{origin_channel}:{origin_chat_id}"
        task_id = str(uuid.uuid4())
        status = SubagentStatus(
            task_id=task_id, revision=1,
            label=label or task[:30] + ("..." if len(task) > 30 else ""),
            task_description=task, started_at=time.monotonic(), owner=owner,
            origin_message_id=origin_message_id, origin_turn_id=origin_turn_id,
        )
        settings = self.settings_store.current
        self._admitting += 1
        try:
            admission = asyncio.create_task(self.sessions.create(
                status, policy=session_policy,
                workspace_scope_metadata=workspace_scope.metadata() if workspace_scope is not None else None,
            ))
            try:
                child = await shield_and_drain(admission)
            except asyncio.CancelledError:
                if not admission.cancelled() and admission.exception() is None:
                    child = admission.result()
                    await shield_and_drain(self.sessions.sessions.state.delete(
                        child.key, expected_generation=child.generation,
                    ))
                raise
        finally:
            self._admitting -= 1
        if self._closed:
            await self.sessions.sessions.state.delete(child.key, expected_generation=child.generation)
            raise SubagentControlError("subagent manager is closed")
        record = _SubagentTask(
            status=status, session=child, runtime=runtime, settings=settings,
            origin_channel=origin_channel, origin_chat_id=origin_chat_id,
            session_generation=session_generation, llm_usage_source=current_llm_usage_source(),
            workspace_scope=workspace_scope, announce=announce,
        )
        self._tasks[task_id] = record
        self._publish_status(status)
        with without_source_capture():
            execution = asyncio.create_task(self._run_subagent(record))
        self._running_tasks[task_id] = execution
        execution.add_done_callback(partial(self._task_done, record))
        logger.info("Started subagent [{}]: {}", task_id,
                    record.status.label if child.policy.log_content else "[content hidden]")
        return record

    async def spawn(
        self, task: str, label: str | None = None, origin_channel: str = "cli", origin_chat_id: str = "direct",
        session_key: str | None = None, origin_message_id: str | None = None, temperature: float | None = None,
        workspace_scope: WorkspaceScope | None = None, *, runtime: LLMRuntime,
        origin_turn_id: str | None = None, session_policy: SessionPolicy | None = None,
        session_generation: str | None = None,
    ) -> str:
        try:
            record = await self._create_task(
                task, label, origin_channel, origin_chat_id, session_key, origin_message_id, temperature,
                workspace_scope, runtime, announce=True, origin_turn_id=origin_turn_id,
                session_policy=session_policy, session_generation=session_generation,
            )
        except SubagentControlError as exc:
            return ToolResult.error(f"Error: {exc}")
        return (
            f"Subagent [{record.status.label}] started (id: {record.status.task_id}, "
            f"session_key: {record.session.key}). I'll notify you when it completes. Don't duplicate its work."
        )

    async def run_inline(
        self, task: str, label: str | None = None, origin_channel: str = "cli", origin_chat_id: str = "direct",
        session_key: str | None = None, origin_message_id: str | None = None, temperature: float | None = None,
        workspace_scope: WorkspaceScope | None = None, *, runtime: LLMRuntime,
        origin_turn_id: str | None = None, session_policy: SessionPolicy | None = None,
        session_generation: str | None = None,
    ) -> str:
        try:
            record = await self._create_task(
                task, label, origin_channel, origin_chat_id, session_key, origin_message_id, temperature,
                workspace_scope, runtime, announce=False, origin_turn_id=origin_turn_id,
                session_policy=session_policy, session_generation=session_generation,
            )
        except SubagentControlError as exc:
            return ToolResult.error(f"Error: {exc}")
        execution = self._running_tasks[record.status.task_id]
        try:
            result = await asyncio.shield(execution)
        except asyncio.CancelledError:
            caller = asyncio.current_task()
            if execution.cancelled() and caller is not None and not caller.cancelling():
                partial_result = record.status.result if record.status.partial else None
                return ToolResult.error(
                    "Task cancelled." + (f"\nPartial result:\n{partial_result}" if partial_result else "")
                )
            await self._cancel_task(record, suppress_notice=True)
            raise
        if record.status.state == "error":
            error = record.status.error or result
            return ToolResult.error(error + (f"\nPartial result:\n{result}" if error != result else ""))
        if record.status.state == "incomplete":
            return ToolResult.error(f"Task incomplete ({record.status.stop_reason}).\n{result}")
        return result

    def _task_done(self, record: _SubagentTask, task: asyncio.Task[str]) -> None:
        self._running_tasks.pop(record.status.task_id, None)
        error = None if task.cancelled() else task.exception()
        if error is not None:
            logger.error("Subagent [{}] failed: {}", record.status.task_id,
                         error if record.session.policy.log_content else type(error).__name__)
        if record.status.finished_at is None:
            record.decide(
                _SubagentOutcome("error", f"Error: {error}", "error", str(error))
                if error is not None else _SubagentOutcome("cancelled", "Task cancelled.", "cancelled")
            )
            self._start_cleanup(record)

            async def _settle() -> str:
                return (await self._finish(record)).result

            settlement = asyncio.create_task(_settle())
            self._running_tasks[record.status.task_id] = settlement
            settlement.add_done_callback(partial(self._task_done, record))
        self._release_task(record)

    async def _run_subagent(self, record: _SubagentTask) -> str:
        status = record.status
        record.begun = True

        async def _on_checkpoint(payload: AgentCheckpoint) -> None:
            record.raise_if_stopping()
            phase, iteration = payload.get("phase", status.phase), payload.get("iteration", status.iteration)
            if (phase, iteration) != (status.phase, status.iteration):
                status.phase, status.iteration = phase, iteration
                await self._save_status(status)

        try:
            record.raise_if_stopping()
            async with self._run_slots:
                record.raise_if_stopping()
                status.state, status.phase = "running", "initializing"
                await self._save_status(status)
                result = await self._run_turn(SubagentTurnRequest(
                    session_key=record.session.key, session_generation=record.session.generation,
                    channel=SubagentSessions.channel(record.session.key),
                    task=status.task_description, task_id=status.task_id,
                    runtime=record.runtime, settings=record.settings, workspace_scope=record.workspace_scope,
                    hook=_SubagentHook(record, self._save_status), checkpoint_callback=_on_checkpoint,
                    llm_usage_source=record.llm_usage_source, origin_message_id=status.origin_message_id,
                    on_dispatched=partial(setattr, record, "dispatched", True),
                    check_active=record.raise_if_stopping,
                ))
                status.usage = result.usage
                if result.stop_reason in {"error", "empty_final_response"}:
                    outcome = _SubagentOutcome("error", result.error or "Error: subagent execution failed.", result.stop_reason, result.error)
                elif result.stop_reason == "max_iterations":
                    if result.final_content:
                        status.result = result.final_content[:record.settings.max_tool_result_chars]
                    outcome = _SubagentOutcome("incomplete", status.result or "Iteration limit reached.", result.stop_reason)
                else:
                    outcome = _SubagentOutcome("done", result.final_content or "Task completed but no final response was generated.", result.stop_reason, result.error)
                record.decide(outcome)
        except asyncio.CancelledError:
            record.decide(_SubagentOutcome("cancelled", "Task cancelled.", "cancelled"))
        except Exception as exc:
            logger.opt(exception=record.session.policy.log_content).error("Subagent [{}] failed", status.task_id)
            record.decide(_SubagentOutcome("error", f"Error: {exc}", "error", str(exc)))
        cleanup_error = None
        try:
            await asyncio.shield(self._start_cleanup(record))
        except Exception as exc:
            logger.opt(exception=record.session.policy.log_content).error("Subagent [{}] exec cleanup failed", status.task_id)
            cleanup_error = f"Error cleaning up task processes: {exc}"
        outcome = await self._finish(record, cleanup_error)
        if record.announce and not record.suppress_notice and not self._closed:
            await self._announce_result(record, outcome)
        if outcome.state == "cancelled":
            raise asyncio.CancelledError
        return outcome.result

    async def _announce_result(self, record: _SubagentTask, outcome: _SubagentOutcome) -> None:
        status = record.status
        if not self.sessions.exists(status.owner) or not self.sessions.contains(status.task_id, status.owner):
            return
        status_text = {
            "done": "completed successfully", "cancelled": "was cancelled",
            "incomplete": "stopped before completing the task",
        }.get(outcome.state, "failed")
        result_chars = len(outcome.result)
        metadata: dict[str, Any] = {
            "injected_event": "subagent_result",
            "subagent_task_id": status.task_id,
            "subagent_state": outcome.state,
            "subagent_stop_reason": status.stop_reason,
            "subagent_partial": status.partial,
            "subagent_output_chars": result_chars,
            **({"origin_message_id": status.origin_message_id} if status.origin_message_id else {}),
        }
        await self.bus.publish_inbound(InboundMessage(
            channel="system", sender_id="subagent",
            chat_id=f"{record.origin_channel}:{record.origin_chat_id}",
            content=render_template(
                "agent/subagent_announce.md",
                task_id=status.task_id, session_key=record.session.key, label=status.label,
                state=outcome.state, status_text=status_text, result_chars=result_chars,
                stop_reason=status.stop_reason, partial_result=status.partial,
            ),
            session_key_override=status.owner, session_generation=record.session_generation,
            require_existing_session=True, metadata=metadata,
        ))

    async def cancel_by_session(self, session_key: str) -> int:
        records = [r for tid, r in self._tasks.items()
                   if r.status.owner == session_key and tid in self._running_tasks and not self._running_tasks[tid].done()]
        for record in records:
            record.suppress_notice = True
        await asyncio.gather(*(self._cancel_task(r, suppress_notice=True) for r in records))
        return len(records)

    async def close(self) -> None:
        self._closed = True
        await asyncio.gather(*(self._cancel_task(self._tasks[tid], suppress_notice=True) for tid in list(self._running_tasks)))
        cleanups = {
            self._start_cleanup(
                r, retry=r.cleanup_task is not None and r.cleanup_task.done()
                and (r.cleanup_task.cancelled() or r.cleanup_task.exception() is not None),
            )
            for r in list(self._tasks.values())
        }
        if cleanups:
            done, _ = await asyncio.wait(cleanups, timeout=self.CANCEL_WAIT_SECONDS)
            for task in done:
                task.result()
        if self._tasks:
            logger.warning("Subagent shutdown returned with tasks or cleanup still pending")

    def get_running_count(self) -> int:
        return len(self._running_tasks)

    @property
    def has_pending_work(self) -> bool:
        return bool(self._tasks)

    def get_running_count_by_session(self, session_key: str, *, session_generation: str | None = None) -> int:
        return sum(
            1 for tid, task in self._running_tasks.items()
            if self._tasks[tid].status.owner == session_key and not task.done()
            and (session_generation is None or self._tasks[tid].session_generation in (None, session_generation))
        )
