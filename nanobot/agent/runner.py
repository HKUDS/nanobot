from __future__ import annotations

import asyncio
import io
import time
import weakref
from collections.abc import Awaitable, Callable, Iterable
from copy import deepcopy
from dataclasses import dataclass, field, replace
from enum import Enum
from functools import partial
from pathlib import Path
from typing import Any, Final, Literal, NotRequired, ParamSpec, TypedDict, TypeVar, cast
from uuid import uuid4

from loguru import logger

from nanobot.agent.context import TranscriptInput
from nanobot.agent.context_governance import (
    ContextCompactionState,
    ContextGovernanceConfig,
    ContextGovernor,
    HistoryConsolidator,
    ModelRequestState,
    ProviderCompactionConsolidator,
    TranscriptBuilder,
)
from nanobot.agent.execution_policy import ExecutionControlError
from nanobot.agent.hook import AgentHook, AgentHookContext, AgentRunHookContext
from nanobot.agent.tools.ask_user import PendingQuestion, QuestionResult
from nanobot.agent.tools.context import tool_log_content_allowed
from nanobot.agent.tools.execution import ToolCallResult, execute_tool_calls
from nanobot.agent.tools.message import capture_message_reply
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.events import NO_EVENTS, EventSink, ModelRequestEvent, ResponseInputsEvent
from nanobot.llm_usage.context import (
    LLMUsageSource,
    bind_llm_usage_source,
    reset_llm_usage_source,
    source_from_session_key,
)
from nanobot.providers.base import (
    LLMProvider,
    LLMResponse,
    LLMUsage,
    ProviderCallContext,
    ProviderConversationState,
)
from nanobot.providers.codex_persistent import TurnClock
from nanobot.providers.compaction import ProviderStateCommitError
from nanobot.providers.conversation_state import ProviderConversationStateController
from nanobot.session.history_visibility import (
    HIDDEN_HISTORY_META,
    internal_continuation_meta,
    is_hidden_history_message,
    is_internal_continuation_message,
)
from nanobot.session.summary import SessionSummaryCheckpoint
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.helpers import (
    build_assistant_message,
    estimate_message_tokens,
    estimate_prompt_tokens_chain,
    extract_reasoning,
    strip_reasoning_tags,
)
from nanobot.utils.llm_runtime import LLMRuntime
from nanobot.utils.prompt_templates import render_template
from nanobot.utils.runtime import (
    build_budget_exhausted_finalization_message,
    build_empty_length_recovery_message,
    build_finalization_retry_message,
    build_length_recovery_message,
    build_truncated_tool_call_recovery_message,
    is_blank_text,
    lower_reasoning_effort,
    repeated_command_notice,
)


def _internal_continuation(content: str) -> dict[str, Any]:
    return {"role": "user", "content": content, HIDDEN_HISTORY_META: internal_continuation_meta()}


def _empty_final_kind(response: LLMResponse) -> str:
    return "empty_final_response_length" if response.finish_reason == "length" else "empty_final_response"


def _has_reasoning_pressure(
    effort: str | None,
    response: LLMResponse,
    reasoning_text: str | None,
) -> bool:
    normalized = effort.strip().lower() if isinstance(effort, str) else ""
    if normalized and normalized not in {"none", "minimal", "minimum", "low"}:
        return True
    return bool(reasoning_text or response.reasoning_content or response.thinking_blocks)


def _raise_if_cancelling() -> None:
    task = asyncio.current_task()
    if task is not None and task.cancelling():
        raise asyncio.CancelledError


class AgentCheckpointState(TypedDict):
    phase: Literal["model_input", "awaiting_tools", "tools_completed", "final_response"]
    iteration: int
    model: str
    assistant_message: dict[str, Any] | None
    completed_tool_results: list[dict[str, Any]]
    pending_tool_calls: list[dict[str, Any]]
    provider_state: NotRequired[ProviderConversationState | None]
    summary_checkpoint: NotRequired[SessionSummaryCheckpoint]


class AgentCheckpoint(AgentCheckpointState):
    preceding_messages: list[dict[str, Any]]


ContinuationCallback = Callable[[], Awaitable[str | None]]
CheckpointCallback = Callable[[AgentCheckpoint], Awaitable[None]]
InjectionCallback = Callable[[], Awaitable[Iterable[dict[str, Any]] | None]]

_PERSISTED_MODEL_ERROR_PLACEHOLDER = "[Assistant reply unavailable due to model error.]"
_MAX_EMPTY_RETRIES = 2
_MAX_LENGTH_RECOVERIES = 3
_NON_NORMAL_FINISH_REASONS = frozenset({"error", "length", "refusal", "content_filter"})
_TOOL_CALL_FINISH_REASONS = ("tool_calls", "function_call")
_EMPTY_FINAL_ERROR_KINDS = frozenset({"empty_final_response", "empty_final_response_length"})
_PromptArgs = ParamSpec("_PromptArgs")
_PromptResult = TypeVar("_PromptResult")


class _OmitType(Enum):
    OMIT = "omit"


_OMIT: Final = _OmitType.OMIT


def _restore_outer_whitespace(content: str, original: str | None) -> str:
    if not original:
        return content
    leading_size = len(original) - len(original.lstrip())
    trailing_size = len(original) - len(original.rstrip())
    leading = original[:leading_size]
    trailing = original[-trailing_size:] if trailing_size else ""
    return f"{leading}{content}{trailing}"


@dataclass(slots=True)
class AgentRunSpec:
    initial_messages: list[dict[str, Any]] | None
    tools: ToolRegistry
    runtime: LLMRuntime
    max_iterations: int
    max_tool_result_chars: int
    transcript_input: TranscriptInput | None = None
    transcript_builder: TranscriptBuilder | None = None
    hook: AgentHook | None = None
    max_iterations_message: str | None = None
    concurrent_tools: bool = False
    workspace: Path | None = None
    session_key: str | None = None
    provider_retry_mode: str = "standard"
    checkpoint_callback: CheckpointCallback | None = None
    consolidate_history: HistoryConsolidator | None = None
    consolidate_provider_compaction: ProviderCompactionConsolidator | None = None
    injection_callback: InjectionCallback | None = None
    terminal_injection_callback: InjectionCallback | None = None
    continuation_callback: ContinuationCallback | None = None
    finalize_on_max_iterations: bool | Literal["handoff"] = True
    provider_state: ProviderConversationState | None = None
    llm_usage_source: LLMUsageSource | None = None
    events: EventSink = NO_EVENTS
    reply_target: tuple[str, str] | None = None
    turn_clock: TurnClock | None = None


@dataclass(slots=True)
class AgentRunResult:
    final_content: str | None
    messages: list[dict[str, Any]]
    tools_used: list[str] = field(default_factory=list)
    usage: LLMUsage | None = None
    round_usages: list[LLMUsage] = field(default_factory=list)
    stop_reason: str = "completed"
    error: str | None = None
    failure_error_kind: str | None = None
    tool_events: list[dict[str, str]] = field(default_factory=list)
    had_injections: bool = False
    reply_delivered: bool = False
    pending_stream_content: str | None = None
    provider_state: ProviderConversationState | None = field(default=None, repr=False)
    summary_checkpoint: SessionSummaryCheckpoint | None = field(default=None, repr=False)
    provider_compaction_applied: bool = field(default=False, repr=False)
    archive_input_digest: str | None = field(default=None, repr=False)
    terminal_failure: str | None = None
    question: PendingQuestion | None = None


@dataclass(frozen=True, slots=True)
class _PendingLengthRecovery:
    context: AgentHookContext
    recovery_message: dict[str, str]
    continues_visible: bool


@dataclass(slots=True)
class _LengthRecoveryState:
    parts: list[str] = field(default_factory=list)
    attempts: int = 0
    next_effort_override: str | None = None
    pending: _PendingLengthRecovery | None = None

    @property
    def has_parts(self) -> bool:
        return bool(self.parts)

    @property
    def recovered_text(self) -> str:
        return "".join(self.parts).strip() if self.parts else ""

    def reset(self) -> None:
        self.parts.clear()
        self.attempts = 0
        self.next_effort_override = None

    def take_effort_override(self) -> str | None:
        override = self.next_effort_override
        self.next_effort_override = None
        return override

    def take_pending(self, *, interrupted: bool) -> _PendingLengthRecovery | None:
        segment = self.pending
        if segment is None:
            return None
        self.pending = None
        if interrupted:
            self.reset()
        return segment

    def join_with_final(self, clean: str, original_content: str | None) -> str:
        if not self.parts:
            return clean
        return ("".join(self.parts) + _restore_outer_whitespace(clean, original_content)).strip()

    def join_with_terminal(self, terminal_content: str) -> tuple[str, str]:
        terminal_tail = f"\n\n{terminal_content.lstrip()}"
        final_content = ("".join(self.parts).rstrip() + terminal_tail).strip()
        return final_content, terminal_tail

    def record_truncation(
        self,
        *,
        context: AgentHookContext,
        response: LLMResponse,
        clean: str | None,
        original_content: str | None,
        reasoning_text: str | None,
        effective_effort: str | None,
    ) -> tuple[bool, str, str]:
        self.attempts += 1
        has_visible = not is_blank_text(clean)
        if response.has_tool_calls:
            self.parts.clear()
            tool_names = [tc.name for tc in response.tool_calls if tc.name]
            recovery_message = build_truncated_tool_call_recovery_message(
                tool_names,
                partial_content=clean or "",
            )
            if self.attempts >= 2 and _has_reasoning_pressure(effective_effort, response, reasoning_text):
                self.next_effort_override = lower_reasoning_effort(effective_effort)
            self.pending = _PendingLengthRecovery(context, recovery_message, continues_visible=False)
            return has_visible, "tool_call", "retrying"

        if has_visible:
            self.parts.append(_restore_outer_whitespace(clean or "", original_content))
            recovery_message = build_length_recovery_message(clean or "")
            self.pending = _PendingLengthRecovery(context, recovery_message, continues_visible=True)
            return True, "text", "continuing"

        if _has_reasoning_pressure(effective_effort, response, reasoning_text):
            self.next_effort_override = lower_reasoning_effort(effective_effort)
        if self.recovered_text:
            recovery_message = build_length_recovery_message(
                "".join(self.parts),
                brief_reasoning=True,
            )
            continues_visible = True
        else:
            recovery_message = build_empty_length_recovery_message()
            continues_visible = False
        self.pending = _PendingLengthRecovery(context, recovery_message, continues_visible)
        return (
            False,
            "empty",
            f"retrying with reasoning_effort={self.next_effort_override or effective_effort}",
        )


@dataclass(slots=True)
class _ModelStreamSession:
    hook: AgentHook
    context: AgentHookContext
    active_hosted_tools: dict[str, dict[str, Any]] | None = None
    native_reasoning_open: bool = False
    native_reasoning_close_task: asyncio.Task[None] | None = None
    request_started_at: float = 0.0
    first_output_at: float | None = None
    generation_started_at: float | None = None
    generation_elapsed_s: float = 0.0
    stream_buf: io.StringIO | None = None
    thinking_buf: str = ""
    prev_thinking_clean: str = ""

    def start(self) -> None:
        self.request_started_at = time.perf_counter()

    def end_stream_segment(self) -> None:
        if self.stream_buf is not None:
            text = self.stream_buf.getvalue()
            self.stream_buf.close()
            self.stream_buf = None
            if text:
                self.context.streamed_content_parts.append(text)

    def record_generation_delta(self) -> None:
        now = time.perf_counter()
        if self.first_output_at is None:
            self.first_output_at = now
        if self.generation_started_at is None:
            self.generation_started_at = now

    def pause_generation(self) -> None:
        if self.generation_started_at is None:
            return
        self.generation_elapsed_s += max(0.0, time.perf_counter() - self.generation_started_at)
        self.generation_started_at = None

    async def close_native_reasoning(self) -> None:
        if self.native_reasoning_close_task is None:
            if not self.native_reasoning_open:
                return
            self.native_reasoning_open = False
            self.native_reasoning_close_task = asyncio.create_task(
                self.hook.emit_reasoning_end()
            )

        close_task = self.native_reasoning_close_task
        cancellation: asyncio.CancelledError | None = None
        while not close_task.done():
            try:
                await asyncio.shield(close_task)
            except asyncio.CancelledError as exc:
                cancellation = cancellation or exc
        try:
            close_task.result()
        finally:
            if self.native_reasoning_close_task is close_task:
                self.native_reasoning_close_task = None
        if cancellation is not None:
            raise cancellation

    async def on_provider_tool_event(self, event: dict[str, Any]) -> None:
        if event.get("kind") != "hosted_tool":
            return
        await self.close_native_reasoning()
        if event.get("phase") == "start":
            self.end_stream_segment()
        await self.hook.on_provider_tool_event(self.context, event)
        call_id = event.get("call_id")
        if not call_id:
            return
        call_id_str = str(call_id)
        if event.get("phase") == "start":
            if self.active_hosted_tools is None:
                self.active_hosted_tools = {}
            self.active_hosted_tools[call_id_str] = dict(event)
        elif event.get("phase") in {"end", "error"} and self.active_hosted_tools is not None:
            self.active_hosted_tools.pop(call_id_str, None)

    async def on_content_delta(self, delta: str) -> None:
        if delta:
            if self.stream_buf is None:
                self.stream_buf = io.StringIO()
            self.stream_buf.write(delta)
            self.record_generation_delta()
            self.context.streamed_content = True
            await self.close_native_reasoning()
        await self.hook.on_stream(self.context, delta)

    async def on_thinking_delta(self, delta: str) -> None:
        if not delta:
            return
        self.record_generation_delta()
        prev_clean = self.prev_thinking_clean
        self.thinking_buf += delta
        new_clean = strip_reasoning_tags(self.thinking_buf)
        self.prev_thinking_clean = new_clean
        incremental = new_clean[len(prev_clean):]
        if incremental:
            self.context.streamed_reasoning = True
            self.native_reasoning_open = True
            await self.hook.emit_reasoning(incremental)

    async def on_stream_recover(self) -> None:
        self.pause_generation()
        await self.close_native_reasoning()
        self.end_stream_segment()
        await self.hook.on_stream_end(self.context, resuming=True)

    def attach_streaming_callbacks(self, kwargs: dict[str, Any]) -> None:
        if not self.hook.wants_streaming():
            return
        kwargs.update(
            on_content_delta=self.on_content_delta,
            on_thinking_delta=self.on_thinking_delta,
            on_tool_call_delta=self.on_provider_tool_event,
            on_stream_recover=self.on_stream_recover,
        )

    def record_timing(self, response: LLMResponse) -> None:
        self.pause_generation()
        if self.first_output_at is not None:
            response.ttft_ms = max(0, round((self.first_output_at - self.request_started_at) * 1000))
        if self.generation_elapsed_s > 0:
            response.generation_ms = max(1, round(self.generation_elapsed_s * 1000))

    async def on_cancelled(self) -> None:
        self.pause_generation()
        if self.stream_buf is not None:
            self.stream_buf.close()
            self.stream_buf = None
        await self.close_native_reasoning()

    async def finish(self) -> None:
        await self.close_native_reasoning()
        self.end_stream_segment()

    async def fail_active_hosted_tools(self, response: LLMResponse) -> None:
        if response.finish_reason != "error" or not self.active_hosted_tools:
            return
        error_text = (
            response.content
            or "Model request failed before the provider-hosted tool completed."
        )
        for event in list(self.active_hosted_tools.values()):
            await self.on_provider_tool_event({
                **event,
                "phase": "error",
                "result": None,
                "error": error_text,
            })


@dataclass(slots=True, weakref_slot=True)
class _AgentRunSession:
    spec: AgentRunSpec
    hook: AgentHook
    messages: list[dict[str, Any]]
    compaction: ContextCompactionState

    conversation_state: ProviderConversationStateController = field(init=False)
    governance_config: ContextGovernanceConfig = field(init=False)
    request_state: ModelRequestState = field(init=False)

    final_content: str | None = None
    tools_used: list[str] = field(default_factory=list)
    usage: LLMUsage | None = None
    round_usages: list[LLMUsage] = field(default_factory=list)
    stop_reason: str = "completed"
    error: str | None = None
    failure_error_kind: str | None = None
    tool_events: list[dict[str, str]] = field(default_factory=list)
    external_lookup_counts: dict[str, int] = field(default_factory=dict)
    workspace_violation_counts: dict[str, int] = field(default_factory=dict)
    empty_content_retries: int = 0
    length_recovery: _LengthRecoveryState = field(default_factory=_LengthRecoveryState)
    command_notice_sent: bool = False
    had_injections: bool = False
    sent_texts: set[str] = field(default_factory=set)
    pending_stream_content: str | None = None
    response_input_ids: tuple[str, ...] = ()
    iteration: int = -1
    last_tool_reply_state: Literal["all_replied_directly", "awaiting_model"] | None = None
    followup_requested: bool = False

    async def end_length_segment(self, *, interrupted: bool) -> None:
        segment = self.length_recovery.take_pending(interrupted=interrupted)
        if segment is None:
            return
        if not interrupted:
            self.messages.append({
                **segment.recovery_message,
                HIDDEN_HISTORY_META: internal_continuation_meta(),
            })
        if self.hook.wants_streaming():
            segment.context.stream_continues_current_message = (
                (not interrupted) and segment.continues_visible
            )
            await self.hook.on_stream_end(segment.context, resuming=True)

    async def build_result(
        self, finish_reason: str | None = None, *, question: PendingQuestion | None = None,
    ) -> AgentRunResult:
        digest = None
        if self.stop_reason == "completed" and self.spec.checkpoint_callback is not None:
            if (prefix := self.request_state.measured_prefix()) is not None:
                digest = await asyncio.to_thread(prefix.digest, self.spec.runtime)
        # A truncated or refused response can still have text to deliver.
        failure = self.stop_reason if self.error else None
        return AgentRunResult(
            archive_input_digest=digest,
            question=question,
            terminal_failure=finish_reason if finish_reason in _NON_NORMAL_FINISH_REASONS else failure,
            final_content=self.final_content,
            messages=self.messages,
            tools_used=self.tools_used,
            usage=self.usage,
            round_usages=self.round_usages,
            stop_reason=self.stop_reason,
            error=self.error,
            failure_error_kind=self.failure_error_kind,
            tool_events=self.tool_events,
            had_injections=self.had_injections,
            reply_delivered=self.stop_reason == "completed" and bool(self.sent_texts) and (
                is_blank_text(self.final_content)
                or (self.final_content or "").strip() in self.sent_texts
            ),
            pending_stream_content=self.pending_stream_content,
            provider_state=self.conversation_state.finish(self.messages),
            summary_checkpoint=self.request_state.compaction.summary_checkpoint,
            provider_compaction_applied=self.request_state.provider_compaction_applied,
        )


class AgentRunner:
    def __init__(self) -> None:
        self.context_governor = ContextGovernor()

    async def prepare_prompt(
        self, operation: Callable[_PromptArgs, _PromptResult],
        *args: _PromptArgs.args, **kwargs: _PromptArgs.kwargs,
    ) -> _PromptResult:
        return await self.context_governor.prepare_in_background(operation, *args, **kwargs)

    async def run(self, spec: AgentRunSpec) -> AgentRunResult:
        hook = spec.hook or AgentHook()
        has_run_hooks = hook.has_run_hooks()
        messages: list[dict[str, Any]] = []
        context = AgentRunHookContext(messages=[])
        llm_usage_source_token = bind_llm_usage_source(
            spec.llm_usage_source or source_from_session_key(spec.session_key)
        )

        def mark_cancelled(exc: asyncio.CancelledError) -> None:
            context.stop_reason = "cancelled"
            context.error = None
            context.exception = exc

        try:
            try:
                try:
                    messages, compaction = await self.prepare_prompt(
                        self._initial_transcript_and_compaction,
                        spec,
                    )
                    context.messages = await self._run_context_snapshot(hook, messages) if has_run_hooks else []
                    await hook.before_run(context)
                    result = await self._run_core(spec, hook, messages, compaction)
                except Exception as exc:
                    context.messages = await self._run_context_snapshot(hook, messages) if has_run_hooks else []
                    context.stop_reason = "error"
                    context.error = f"Error: {type(exc).__name__}: {exc}"
                    context.exception = exc
                    await hook.on_error(context)
                    raise
                else:
                    context.final_content = result.final_content
                    context.usage = result.usage
                    context.stop_reason = result.stop_reason
                    context.error = result.error
                    context.failure_error_kind = result.failure_error_kind
                    context.had_injections = result.had_injections
                    context.exception = None
                    if has_run_hooks:
                        context.messages = await self._run_context_snapshot(hook, result.messages)
                        context.tools_used = list(result.tools_used)
                        context.tool_events = deepcopy(result.tool_events)
                    else:
                        context.messages = []
                    if context.error is not None:
                        await hook.on_error(context)
                    await hook.after_run(context)
                    return result
            except asyncio.CancelledError as exc:
                mark_cancelled(exc)
                raise
            finally:
                if has_run_hooks:
                    try:
                        context.messages = await self._run_context_snapshot(hook, messages)
                    except asyncio.CancelledError as exc:
                        mark_cancelled(exc)
                        context.messages = await self._run_context_snapshot(hook, messages)
                        raise
        finally:
            try:
                if context.exception is None:
                    await hook.on_finally(context)
                else:
                    try:
                        await hook.on_finally(context)
                    except Exception:
                        logger.opt(exception=tool_log_content_allowed()).error(
                            "AgentHook.on_finally error after {}",
                            context.stop_reason or "run exception",
                        )
            finally:
                reset_llm_usage_source(llm_usage_source_token)

    async def _run_core(
        self,
        spec: AgentRunSpec,
        hook: AgentHook,
        messages: list[dict[str, Any]],
        compaction: ContextCompactionState,
    ) -> AgentRunResult:
        session = self._create_run_session(spec, hook, messages, compaction)
        while (
            session.iteration + 1 < spec.max_iterations
            or session.followup_requested
            or await self._continuation_prompt(spec) is not None
        ):
            context = await self._prepare_iteration(session)
            request_message_count = len(messages)
            request_messages = compaction.request_messages(messages)
            iteration_effort_override = session.length_recovery.take_effort_override()
            response, raw_usage = await self._request_model(
                spec,
                request_messages,
                hook,
                context,
                request_state=session.request_state,
                transcript=messages,
                reasoning_effort_override=iteration_effort_override,
            )
            assert session.request_state.messages is not None
            messages_for_model = session.request_state.messages
            session.conversation_state.observe_response(response, messages)
            compaction.accept_request(messages_for_model, raw_boundary=request_message_count)
            context.response = response
            context.tool_calls = list(response.tool_calls)

            original_content = response.content
            reasoning_text, cleaned_content = extract_reasoning(
                response.reasoning_content,
                response.thinking_blocks,
                response.content,
            )
            response.content = cleaned_content
            session.round_usages.append(raw_usage)
            context.usage = raw_usage
            session.usage = LLMUsage.combine(session.usage, raw_usage)
            if reasoning_text and not context.streamed_reasoning:
                await hook.emit_reasoning(reasoning_text)
                await hook.emit_reasoning_end()
                context.streamed_reasoning = True

            if response.should_execute_tools:
                await self._execute_tool_round(session, context, response, messages_for_model)
                if (
                    len(response.tool_calls) == 1
                    and len(context.tool_results) == 1
                    and isinstance(context.tool_results[0], QuestionResult)
                ):
                    question = context.tool_results[0].question
                    session.stop_reason = context.stop_reason = "ask_user"
                    session.final_content = context.final_content = question.render()
                    session.pending_stream_content = session.final_content
                    self._append_final_message(messages, session.final_content, session.response_input_ids)
                    await hook.after_iteration(context)
                    return await session.build_result(question=question)
                await hook.after_iteration(context)
                continue

            if response.has_tool_calls:
                logger.warning(
                    "Ignoring tool calls under finish_reason='{}' for {}",
                    response.finish_reason,
                    spec.session_key or "default",
                )

            clean = hook.finalize_content(context, response.content)
            recovered_text = session.length_recovery.recovered_text
            has_answer = bool(recovered_text or session.sent_texts)
            if (
                response.finish_reason not in _NON_NORMAL_FINISH_REASONS
                and is_blank_text(clean)
                and not has_answer
            ):
                recovered = await self._recover_empty_response(
                    session,
                    context,
                    raw_usage=raw_usage,
                    messages_for_model=messages_for_model,
                )
                if recovered is None:
                    continue
                response, original_content, clean = recovered

            if (
                response.finish_reason == "length"
                and session.length_recovery.attempts < _MAX_LENGTH_RECOVERIES
            ):
                effective_effort = (
                    iteration_effort_override
                    if iteration_effort_override is not None
                    else spec.runtime.generation.reasoning_effort
                )
                persist_assistant, kind, action = session.length_recovery.record_truncation(
                    context=context,
                    response=response,
                    clean=clean,
                    original_content=original_content,
                    reasoning_text=reasoning_text,
                    effective_effort=effective_effort,
                )
                if persist_assistant:
                    self._persist_assistant_message(session, response, clean)
                logger.info(
                    "Output truncated ({}) on turn {} for {} ({}/{}); {}",
                    kind,
                    session.iteration,
                    spec.session_key or "default",
                    session.length_recovery.attempts,
                    _MAX_LENGTH_RECOVERIES,
                    action,
                )
                await hook.after_iteration(context)
                continue

            if (
                session.length_recovery.has_parts
                and hook.wants_streaming()
                and not context.streamed_content
                and response.finish_reason != "error"
                and not is_blank_text(clean)
            ):
                await hook.on_stream(
                    context,
                    _restore_outer_whitespace(clean or "", original_content),
                )
                context.streamed_content = True

            assistant_message: dict[str, Any] | None = None
            if response.finish_reason != "error" and not is_blank_text(clean):
                assistant_message = self._persist_assistant_message(session, response, clean)
                await self._emit_phase_checkpoint(
                    session,
                    "final_response",
                    assistant_message=assistant_message,
                    provider_state=session.conversation_state.checkpoint(messages),
                )

            if response.finish_reason == "error":
                interrupted_parts = [
                    content
                    for part in context.streamed_content_parts
                    if (content := extract_reasoning(None, None, part)[1])
                ]
                interrupted_content = hook.finalize_content(
                    context,
                    "\n\n".join(interrupted_parts),
                )
                if not is_blank_text(interrupted_content):
                    messages.append(self._with_response_inputs(session.response_input_ids, {
                        **build_assistant_message(interrupted_content),
                        "_interrupted": True,
                    }))

            should_continue, can_make_followup_request = (
                await self._resolve_post_response_continuation(
                    session,
                    context,
                    response,
                    has_answer=has_answer,
                    assistant_message=assistant_message,
                )
            )
            if should_continue:
                continue

            if response.finish_reason == "error":
                kind = LLMProvider.public_error_kind(response)
                error = kind if LLMProvider.is_arrearage_response(response) else clean or kind
                self._append_model_error_placeholder(messages)
                if await self._try_recover_after_failure(
                    session,
                    context,
                    phase="after LLM error",
                    stop_reason="error",
                    error=error,
                    failure_kind=kind,
                    can_make_followup_request=can_make_followup_request,
                ):
                    continue
                return await session.build_result()
            if is_blank_text(clean) and not has_answer:
                if await self._try_recover_after_failure(
                    session,
                    context,
                    phase="after empty response",
                    stop_reason="empty_final_response",
                    error="empty_final_response",
                    failure_kind=_empty_final_kind(response),
                    can_make_followup_request=can_make_followup_request,
                    clear_final_content=True,
                ):
                    continue
                return await session.build_result(response.finish_reason)

            if is_blank_text(clean):
                session.final_content = recovered_text or None
            else:
                session.final_content = session.length_recovery.join_with_final(
                    clean or "",
                    original_content,
                )
            context.final_content = session.final_content
            context.stop_reason = session.stop_reason
            await hook.after_iteration(context)
            return await session.build_result(response.finish_reason)

        await self._finalize_budget_exhausted(session)
        return await session.build_result()

    def _create_run_session(
        self,
        spec: AgentRunSpec,
        hook: AgentHook,
        messages: list[dict[str, Any]],
        compaction: ContextCompactionState,
    ) -> _AgentRunSession:
        session = _AgentRunSession(
            spec=spec,
            hook=hook,
            messages=messages,
            compaction=compaction,
        )
        session_ref = weakref.ref(session) if spec.checkpoint_callback is not None else None
        session.conversation_state = ProviderConversationStateController(
            provider=spec.runtime.provider,
            model=spec.runtime.model,
            messages=messages,
            state=spec.provider_state,
            session_id=spec.session_key,
            checkpoint_callback=(
                partial(self._checkpoint_compaction, session_ref)
                if session_ref is not None
                else None
            ),
        )
        session.governance_config = ContextGovernanceConfig(
            provider=spec.runtime.provider,
            model=spec.runtime.model,
            tools=spec.tools,
            workspace=spec.workspace,
            session_key=spec.session_key,
            max_tool_result_chars=spec.max_tool_result_chars,
            context_window_tokens=spec.runtime.context_window_tokens,
            max_tokens=spec.runtime.generation.max_tokens,
        )
        session.request_state = ModelRequestState(
            config=session.governance_config,
            conversation=session.conversation_state,
            compaction=compaction,
            checkpoint_summary=(
                partial(self._checkpoint_summary, session_ref)
                if session_ref is not None
                else None
            ),
            events=spec.events,
        )
        return session

    @staticmethod
    def _initial_transcript_and_compaction(
        spec: AgentRunSpec,
    ) -> tuple[list[dict[str, Any]], ContextCompactionState]:
        consolidate_history = spec.consolidate_history
        if consolidate_history is None:
            raise ValueError("consolidate_history is required")
        transcript_input = spec.transcript_input
        if transcript_input is not None:
            if spec.initial_messages is not None:
                raise ValueError("provide either transcript_input or initial_messages, not both")
            transcript_builder = spec.transcript_builder
            if transcript_builder is None:
                raise ValueError("transcript_builder is required with transcript_input")
            return ContextCompactionState.from_transcript(
                transcript_input,
                transcript_builder,
                consolidate_history,
                spec.consolidate_provider_compaction,
            )
        if spec.initial_messages is None:
            raise ValueError("initial_messages is required without transcript_input")
        messages = list(spec.initial_messages)
        return messages, ContextCompactionState.from_messages(
            messages,
            consolidate_history,
            spec.consolidate_provider_compaction,
        )

    async def _run_context_snapshot(
        self, hook: AgentHook, messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        if not messages or not hook.has_run_hooks():
            return []
        return await asyncio.to_thread(deepcopy, messages)

    async def _prepare_iteration(self, session: _AgentRunSession) -> AgentHookContext:
        session.iteration += 1
        session.last_tool_reply_state = None
        session.followup_requested = False
        session.stop_reason = "completed"
        session.error = None
        drained_before_request = await self._drain_session_inputs(session, "before model call")
        if drained_before_request:
            session.had_injections = True
        await session.end_length_segment(interrupted=drained_before_request)
        if not session.command_notice_sent and (
            notice := repeated_command_notice(session.messages, session.tool_events)
        ):
            session.messages.append(_internal_continuation(notice))
            session.command_notice_sent = True
        session.response_input_ids = self._response_input_ids(session.messages)
        session.request_state.response_input_ids = session.response_input_ids
        if session.spec.events.accepts(ResponseInputsEvent):
            await session.spec.events.emit(ResponseInputsEvent(session.response_input_ids))
        context = AgentHookContext(
            iteration=session.iteration,
            messages=session.messages,
            session_key=session.spec.session_key,
            sent_texts=tuple(session.sent_texts),
        )
        await session.hook.before_iteration(context)
        return context

    async def _drain_session_inputs(
        self,
        session: _AgentRunSession,
        phase: str,
        *,
        terminal: bool = False,
    ) -> bool:
        injections = await self._drain_injections(session.spec, terminal=terminal)
        if not injections:
            return False
        session.sent_texts.clear()
        self._append_injected_messages(session.messages, injections)
        preview = "[content hidden]"
        if tool_log_content_allowed():
            preview = "\n\n".join(
                content for message in injections
                if isinstance(content := message.get("content"), str)
                and not is_hidden_history_message(message)
            )
            preview = preview[:80] + "..." if len(preview) > 80 else preview
        logger.info(
            "Injected {} follow-up message(s) {}: {}",
            len(injections), phase, preview,
        )
        return True

    async def _drain_injections(
        self,
        spec: AgentRunSpec,
        *,
        terminal: bool = False,
    ) -> list[dict[str, Any]]:
        callback = (
            spec.terminal_injection_callback
            if terminal
            else spec.injection_callback
        )
        if callback is None:
            return []
        try:
            items = await callback()
        except ExecutionControlError:
            raise
        except Exception:
            logger.opt(exception=tool_log_content_allowed()).error("injection_callback failed")
            return []
        if not items:
            return []
        injected_messages: list[dict[str, Any]] = []
        for item in items:
            if item.get("role") == "user" and self._has_injection_content(item.get("content")):
                injected_messages.append(item)
        return injected_messages

    @staticmethod
    def _has_injection_content(content: Any) -> bool:
        if content is None:
            return False
        if isinstance(content, str):
            return bool(content.strip())
        if isinstance(content, list):
            return bool(cast(list[Any], content))
        return True

    @staticmethod
    def _append_injected_messages(
        messages: list[dict[str, Any]],
        injections: list[dict[str, Any]],
    ) -> None:
        messages.extend(injections)

    @staticmethod
    def _response_input_ids(messages: list[dict[str, Any]]) -> tuple[str, ...]:
        identifiers: list[str] = []
        for message in reversed(messages):
            if message.get("role") != "user" or is_internal_continuation_message(message):
                if identifiers:
                    break
                continue
            metadata: dict[str, Any] = message.get("_meta") or {}
            input_id = metadata.get("input_id")
            if not isinstance(input_id, str) or not input_id:
                break
            identifiers.append(input_id)
        return tuple(reversed(identifiers))

    @staticmethod
    def _with_response_inputs(input_ids: tuple[str, ...], response: dict[str, Any]) -> dict[str, Any]:
        return {**response, "_meta": {**response.get("_meta", {}), "response_input_ids": list(input_ids)}}

    @staticmethod
    async def _continuation_prompt(spec: AgentRunSpec) -> str | None:
        prompt = await spec.continuation_callback() if spec.continuation_callback is not None else None
        _raise_if_cancelling()
        return prompt

    async def _request_model(
        self,
        spec: AgentRunSpec,
        messages: list[dict[str, Any]],
        hook: AgentHook,
        context: AgentHookContext,
        *,
        request_state: ModelRequestState,
        transcript: list[dict[str, Any]] | None,
        reasoning_effort_override: str | None = None,
    ) -> tuple[LLMResponse, LLMUsage]:
        prepared_messages, response, total_usage = await self._dispatch_streamed_request(
            spec,
            messages,
            hook,
            context,
            request_state=request_state,
            transcript=transcript,
            reasoning_effort_override=reasoning_effort_override,
            new_round=True,
        )
        dropped, all_dropped, original_finish_reason = self._drop_malformed_tool_calls(response)
        if not (all_dropped and original_finish_reason in _TOOL_CALL_FINISH_REASONS):
            return response, total_usage

        logger.warning(
            "Retrying LLM request after all {} malformed tool call(s) were dropped",
            dropped,
        )
        retry_messages = self._malformed_tool_call_retry_messages(
            prepared_messages,
            response.content,
        )
        retry_prepared, retry_response, retry_usage = await self._dispatch_streamed_request(
            spec,
            retry_messages,
            hook,
            context,
            request_state=request_state,
            transcript=None,
            reasoning_effort_override=reasoning_effort_override,
            new_round=False,
        )
        total_usage = total_usage + retry_usage
        _, retry_all_dropped, retry_finish_reason = self._drop_malformed_tool_calls(retry_response)
        if not (retry_all_dropped and retry_finish_reason in _TOOL_CALL_FINISH_REASONS):
            return retry_response, total_usage

        logger.warning(
            "Malformed tool calls persisted after retry; falling back to no-tools request",
        )
        fallback_messages = self._malformed_tool_call_retry_messages(
            retry_prepared,
            retry_response.content,
        )
        fallback_response = await self._request_no_tools(
            spec,
            fallback_messages,
            request_state=request_state,
            reasoning_effort_override=reasoning_effort_override,
            new_round=False,
        )
        fallback_usage = await self._record_request_usage(
            spec,
            request_state,
            fallback_response,
        )
        return fallback_response, total_usage + fallback_usage

    async def _dispatch_streamed_request(
        self,
        spec: AgentRunSpec,
        messages: list[dict[str, Any]],
        hook: AgentHook,
        context: AgentHookContext,
        *,
        request_state: ModelRequestState,
        transcript: list[dict[str, Any]] | None,
        reasoning_effort_override: str | None = None,
        new_round: bool,
    ) -> tuple[list[dict[str, Any]], LLMResponse, LLMUsage]:
        _raise_if_cancelling()
        prepared_messages, kwargs = await self._prepare_model_request(
            spec,
            messages,
            tools=spec.tools.get_definitions(),
            request_state=request_state,
            transcript=transcript,
            reasoning_effort_override=reasoning_effort_override,
        )
        stream = _ModelStreamSession(hook=hook, context=context)
        stream.attach_streaming_callbacks(kwargs)
        coro = self._invoke_model(
            spec,
            request_state,
            kwargs,
            record_timing=stream.record_timing,
            new_round=new_round,
        )
        stream.start()
        try:
            response = await coro
        except asyncio.CancelledError:
            await stream.on_cancelled()
            raise
        await stream.finish()
        await self.context_governor.summarize_provider_compaction(
            request_state,
            response,
            current_request_boundary=(len(transcript) if transcript is not None else None),
        )
        request_state.provider_compaction_applied |= response.provider_compaction_applied
        round_usage = await self._record_request_usage(spec, request_state, response)
        await stream.fail_active_hosted_tools(response)
        return prepared_messages, response, round_usage

    async def _prepare_model_request(
        self,
        spec: AgentRunSpec,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None,
        request_state: ModelRequestState,
        transcript: list[dict[str, Any]] | None,
        reasoning_effort_override: str | None = None,
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        messages, provider_context = await self.context_governor.prepare_request(
            request_state,
            messages,
            tool_definitions=tools,
            transcript=transcript,
        )
        generation = spec.runtime.generation
        effective_effort = (
            reasoning_effort_override
            if reasoning_effort_override is not None
            else generation.reasoning_effort
        )
        effective_options = (
            replace(spec.runtime.model_options, reasoning_effort=reasoning_effort_override)
            if reasoning_effort_override is not None
            else spec.runtime.model_options
        )
        return messages, {
            "messages": messages,
            "tools": tools,
            "model": spec.runtime.model,
            "retry_mode": spec.provider_retry_mode,
            "temperature": generation.temperature,
            "max_tokens": generation.request_limit(
                self.context_governor.input_budget(request_state.config), request_state.request_input_tokens,
            ),
            "reasoning_effort": effective_effort,
            "provider_context": replace(
                provider_context or ProviderCallContext(),
                response_preset=spec.runtime.model_preset or "",
                output_reserve=generation.max_tokens if generation.auto_output_limit else None,
                model_options=effective_options,
                turn_clock=spec.turn_clock,
            ),
        }

    async def _invoke_model(
        self, spec: AgentRunSpec, state: ModelRequestState, kwargs: dict[str, Any],
        *,
        record_timing: Callable[[LLMResponse], None] | None = None,
        new_round: bool,
    ) -> LLMResponse:
        _raise_if_cancelling()
        if new_round:
            state.recent_round_usages.append(None)
        request_id = uuid4().hex
        request_usage: LLMUsage | None = None

        async def emit(phase: Literal["started", "completed", "failed", "cancelled"]) -> None:
            state.request_sequence += 1
            if not spec.events.accepts(ModelRequestEvent):
                return
            await spec.events.emit(ModelRequestEvent(
                request_id=request_id, run_id=state.request_run_id,
                sequence=state.request_sequence, phase=phase,
                usage=state.request_usage,
                round_usages=tuple(usage for usage in state.recent_round_usages if usage is not None),
                context_window_tokens=spec.runtime.context_window_tokens,
                request_usage=request_usage,
                response_input_ids=state.response_input_ids if phase == "started" else (),
            ))

        try:
            if spec.hook is not None:
                await spec.hook.before_model_request()
            await emit("started")
            _raise_if_cancelling()
            response = await spec.runtime.provider.chat_stream_with_retry(**kwargs)
            _raise_if_cancelling()
        except asyncio.CancelledError:
            try:
                await shield_and_drain(emit("cancelled"))
            except asyncio.CancelledError:
                pass
            raise
        except Exception:
            await emit("failed")
            raise
        if record_timing is not None:
            record_timing(response)
        if response.usage is not None:
            reported_usage = response.usage.with_timing(
                generation_ms=response.generation_ms, ttft_ms=response.ttft_ms,
            )
            request_usage = reported_usage
            state.request_usage = LLMUsage.combine(state.request_usage, reported_usage)
            state.recent_round_usages[-1] = LLMUsage.combine(
                state.recent_round_usages[-1], reported_usage,
            )
        del state.recent_round_usages[:-8]
        await emit("failed" if response.finish_reason == "error" else "completed")
        _raise_if_cancelling()
        return response

    async def _request_no_tools(
        self,
        spec: AgentRunSpec,
        messages: list[dict[str, Any]],
        *,
        request_state: ModelRequestState,
        transcript: list[dict[str, Any]] | None = None,
        reasoning_effort_override: str | None = None,
        new_round: bool,
    ) -> LLMResponse:
        _raise_if_cancelling()
        _, kwargs = await self._prepare_model_request(
            spec,
            messages,
            tools=None,
            request_state=request_state,
            transcript=transcript,
            reasoning_effort_override=reasoning_effort_override,
        )
        response = await self._invoke_model(
            spec,
            request_state,
            kwargs,
            new_round=new_round,
        )
        await self.context_governor.summarize_provider_compaction(
            request_state,
            response,
            current_request_boundary=(len(transcript) if transcript is not None else None),
        )
        _raise_if_cancelling()
        request_state.provider_compaction_applied |= response.provider_compaction_applied
        return response

    @staticmethod
    def _drop_malformed_tool_calls(
        response: LLMResponse,
    ) -> tuple[int, bool, str]:
        calls = response.tool_calls
        if not calls:
            return (0, False, response.finish_reason)
        valid = [tc for tc in calls if tc.has_valid_name()]
        if len(valid) == len(calls):
            return (0, False, response.finish_reason)
        dropped = len(calls) - len(valid)
        original_finish_reason = response.finish_reason
        logger.warning(
            "Dropped {} malformed tool call(s) with missing/non-string name "
            "from LLM response (finish_reason={!r})",
            dropped,
            original_finish_reason,
        )
        response.tool_calls = valid
        response.provider_state = None
        if not valid and original_finish_reason in _TOOL_CALL_FINISH_REASONS:
            response.finish_reason = "stop"
        return (dropped, not valid, original_finish_reason)

    @staticmethod
    def _malformed_tool_call_retry_messages(
        messages: list[dict[str, Any]],
        assistant_text: str | None,
    ) -> list[dict[str, Any]]:
        retry_messages = list(messages)
        note = (
            "The previous model response attempted to call tools, but every tool call "
            "was malformed: the tool_use blocks had missing or non-string tool names. "
            "Do not answer with a promise to use tools. Either call the required tools again "
            "using valid tool names from the provided tool list and JSON object inputs, or give "
            "a final answer only if no tool is required."
        )
        if assistant_text:
            note += (
                f"\n\nPrevious assistant text before the malformed calls:\n"
                f"{assistant_text}"
            )
        retry_messages.append({"role": "user", "content": note})
        return retry_messages

    async def _execute_tool_round(
        self,
        session: _AgentRunSession,
        context: AgentHookContext,
        response: LLMResponse,
        messages_for_model: list[dict[str, Any]],
    ) -> None:
        if session.hook.wants_streaming():
            await session.hook.on_stream_end(context, resuming=True)

        assistant_message = self._persist_assistant_message(
            session,
            response,
            response.content or "",
            tool_calls=[tc.to_openai_tool_call() for tc in response.tool_calls],
        )
        await self._emit_phase_checkpoint(
            session,
            "awaiting_tools",
            assistant_message=assistant_message,
            pending_tool_calls=[tc.to_openai_tool_call() for tc in response.tool_calls],
        )

        await session.hook.before_execute_tools(context)

        with capture_message_reply(session.spec.reply_target, session.response_input_ids) as receipt:
            await execute_tool_calls(
                session.spec.tools,
                response.tool_calls,
                concurrent=session.spec.concurrent_tools,
                external_lookup_counts=session.external_lookup_counts,
                workspace_violation_counts=session.workspace_violation_counts,
                hook=session.hook,
                context=context,
                model_messages=messages_for_model,
                compacted_tool_results=session.request_state.compacted_tool_results,
                on_settled=partial(
                    self._settle_tool_results,
                    session,
                    context,
                    response,
                    assistant_message,
                ),
            )
        if context.tool_results:
            session.last_tool_reply_state = (
                "all_replied_directly"
                if len(receipt.sent_texts) == len(response.tool_calls)
                else "awaiting_model"
            )
        session.sent_texts.update(receipt.sent_texts)
        session.empty_content_retries = 0
        session.length_recovery.reset()

    async def _settle_tool_results(
        self,
        session: _AgentRunSession,
        context: AgentHookContext,
        response: LLMResponse,
        assistant_message: dict[str, Any],
        completed: list[ToolCallResult],
    ) -> None:
        session.tool_events.extend(entry.event for entry in completed)
        session.tools_used.extend(
            entry.event["name"] for entry in completed
            if entry.event.get("status") == "ok"
        )
        context.tool_results = [entry.result for entry in completed]
        context.tool_events = [entry.event for entry in completed]
        completed_by_id = {entry.tool_call.id: entry for entry in completed}
        interrupted = len(completed) != len(response.tool_calls)
        completed_tool_results: list[dict[str, Any]] = []
        for tool_call in response.tool_calls:
            entry = completed_by_id.get(tool_call.id)
            tool_message: dict[str, Any] = {
                "role": "tool",
                "tool_call_id": tool_call.id,
                "name": tool_call.name,
            }
            if entry is not None:
                tool_message["content"] = self.context_governor.normalize_tool_result(
                    session.governance_config,
                    tool_call.id,
                    tool_call.name,
                    entry.result,
                )
            else:
                tool_message["content"] = (
                    "Error: Task interrupted; this tool's outcome is unknown. "
                    "Check its effects before retrying."
                )
                tool_message["_recovery_interrupted"] = True
            session.messages.append(tool_message)
            completed_tool_results.append(tool_message)
        checkpoint_model_messages = (
            await self.prepare_prompt(
                self.context_governor.prepare_messages_for_model,
                session.governance_config,
                session.messages,
            )
            if response.provider_state is not None and not interrupted
            else None
        )
        await self._emit_phase_checkpoint(
            session,
            "tools_completed",
            assistant_message=assistant_message,
            completed_tool_results=completed_tool_results,
            provider_state=(
                session.conversation_state.checkpoint(
                    session.messages,
                    model_messages=checkpoint_model_messages,
                )
                if not interrupted
                else None
            ),
        )

    def _persist_assistant_message(
        self,
        session: _AgentRunSession,
        response: LLMResponse,
        content: str | None,
        *,
        tool_calls: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        assistant_message = build_assistant_message(
            content,
            tool_calls=tool_calls,
            reasoning_content=response.reasoning_content,
            thinking_blocks=response.thinking_blocks,
        )
        assistant_message = session.conversation_state.project_response_message(
            assistant_message,
            response,
        )
        assistant_message = self._with_response_inputs(
            session.response_input_ids,
            assistant_message,
        )
        session.messages.append(assistant_message)
        return assistant_message

    async def _recover_empty_response(
        self,
        session: _AgentRunSession,
        context: AgentHookContext,
        *,
        raw_usage: LLMUsage,
        messages_for_model: list[dict[str, Any]],
    ) -> tuple[LLMResponse, str | None, str | None] | None:
        session.empty_content_retries += 1
        if session.empty_content_retries < _MAX_EMPTY_RETRIES:
            logger.warning(
                "Empty response on turn {} for {} ({}/{}); retrying",
                session.iteration,
                session.spec.session_key or "default",
                session.empty_content_retries,
                _MAX_EMPTY_RETRIES,
            )
            if session.hook.wants_streaming():
                await session.hook.on_stream_end(context, resuming=False)
            await session.hook.after_iteration(context)
            return None

        logger.warning(
            "Empty response on turn {} for {} after {} retries; attempting finalization",
            session.iteration,
            session.spec.session_key or "default",
            session.empty_content_retries,
        )
        if session.hook.wants_streaming():
            await session.hook.on_stream_end(context, resuming=False)
        response = await self._request_finalization_retry(
            session.spec,
            messages_for_model,
            request_state=session.request_state,
            transcript=session.messages,
        )
        retry_usage = await self._record_request_usage(
            session.spec,
            session.request_state,
            response,
        )
        session.round_usages.append(retry_usage)
        session.usage = LLMUsage.combine(session.usage, retry_usage)
        combined_usage = LLMUsage.combine(raw_usage, retry_usage)
        context.response = response
        context.usage = combined_usage
        context.tool_calls = list(response.tool_calls)
        original_content = response.content
        clean = session.hook.finalize_content(context, response.content)
        return response, original_content, clean

    async def _request_finalization_retry(
        self,
        spec: AgentRunSpec,
        messages: list[dict[str, Any]],
        *,
        request_state: ModelRequestState,
        transcript: list[dict[str, Any]],
    ) -> LLMResponse:
        retry_messages = self._finalization_retry_messages(messages)
        response = await self._request_no_tools(
            spec,
            retry_messages,
            request_state=request_state,
            transcript=transcript,
            new_round=True,
        )
        request_state.conversation.observe_response(
            response,
            transcript,
            adopt_candidate_state=False,
        )
        return response

    @staticmethod
    def _finalization_retry_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        retry_messages = list(messages)
        retry_messages.append(build_finalization_retry_message())
        return retry_messages

    async def _resolve_post_response_continuation(
        self,
        session: _AgentRunSession,
        context: AgentHookContext,
        response: LLMResponse,
        *,
        has_answer: bool,
        assistant_message: dict[str, Any] | None,
    ) -> tuple[bool, bool]:
        normal_response = (
            (assistant_message is not None or has_answer)
            and response.finish_reason not in _NON_NORMAL_FINISH_REASONS
        )
        ordinary_budget_remaining = session.iteration + 1 < session.spec.max_iterations
        continuation_prompt: str | None = None
        if normal_response and not ordinary_budget_remaining:
            continuation_prompt = await self._continuation_prompt(session.spec)
        can_make_followup_request = ordinary_budget_remaining or continuation_prompt is not None
        should_continue = can_make_followup_request and await self._drain_session_inputs(
            session,
            "after final response",
        )
        if not should_continue and normal_response:
            if ordinary_budget_remaining:
                continuation_prompt = await self._continuation_prompt(session.spec)
            if continuation_prompt is not None:
                session.sent_texts.clear()
                self._append_injected_messages(
                    session.messages,
                    [_internal_continuation(continuation_prompt)],
                )
                should_continue = True
                logger.info("Injected caller-requested continuation after final response")
            elif can_make_followup_request:
                should_continue = await self._drain_session_inputs(
                    session,
                    "at terminal response",
                    terminal=True,
                )
        if should_continue:
            session.had_injections = True

        if session.hook.wants_streaming():
            await session.hook.on_stream_end(context, resuming=should_continue)

        if should_continue:
            session.followup_requested = True
            session.length_recovery.reset()
            await session.hook.after_iteration(context)
        return should_continue, can_make_followup_request

    async def _try_recover_after_failure(
        self,
        session: _AgentRunSession,
        context: AgentHookContext,
        *,
        phase: str,
        stop_reason: str,
        error: str,
        failure_kind: str,
        can_make_followup_request: bool,
        clear_final_content: bool = False,
    ) -> bool:
        if clear_final_content:
            session.final_content = None
            context.final_content = None
        session.stop_reason = stop_reason
        session.error = error
        context.error = error
        context.stop_reason = stop_reason
        await session.hook.after_iteration(context)
        if can_make_followup_request and await self._drain_session_inputs(session, phase):
            session.had_injections = True
            session.length_recovery.reset()
            return True
        session.failure_error_kind = failure_kind
        return False

    async def _finalize_budget_exhausted(self, session: _AgentRunSession) -> None:
        await session.end_length_segment(interrupted=False)
        session.stop_reason = (
            "completed"
            if session.last_tool_reply_state == "all_replied_directly"
            else "max_iterations"
        )
        goal_overrun = session.iteration + 1 > session.spec.max_iterations
        terminal_content: str | None = None
        if session.stop_reason == "max_iterations":
            handoff = session.spec.finalize_on_max_iterations == "handoff"
            if session.spec.finalize_on_max_iterations is True or (
                handoff and session.last_tool_reply_state == "awaiting_model"
            ):
                terminal_content, session.usage, finalization_failure = (
                    await self._try_finalize_after_max_iterations(
                        session.spec,
                        session.hook,
                        session.messages,
                        session.usage,
                        iteration=session.iteration + 1,
                        request_state=session.request_state,
                        round_usages=session.round_usages,
                    )
                )
                if goal_overrun:
                    session.failure_error_kind = finalization_failure
                    if finalization_failure is None:
                        session.stop_reason = "completed"
                        session.pending_stream_content = terminal_content
                    elif finalization_failure in _EMPTY_FINAL_ERROR_KINDS:
                        session.stop_reason = "empty_final_response"
                        session.error = session.stop_reason
                    else:
                        session.stop_reason = "error"
                        session.error = finalization_failure
                        self._append_model_error_placeholder(session.messages)
            if not handoff and session.stop_reason == "max_iterations" and terminal_content is None:
                terminal_content = self._max_iterations_fallback(session.spec)
        if session.length_recovery.has_parts and terminal_content is not None:
            session.final_content, session.pending_stream_content = (
                session.length_recovery.join_with_terminal(terminal_content)
            )
        else:
            session.final_content = terminal_content
        self._append_final_message(session.messages, terminal_content, session.response_input_ids)

    async def _try_finalize_after_max_iterations(
        self,
        spec: AgentRunSpec,
        hook: AgentHook,
        messages: list[dict[str, Any]],
        usage: LLMUsage | None,
        *,
        iteration: int,
        request_state: ModelRequestState,
        round_usages: list[LLMUsage],
    ) -> tuple[str | None, LLMUsage | None, str | None]:
        compaction = request_state.compaction
        request_messages = compaction.request_messages(messages)
        attempt_messages = (
            self._finalization_retry_messages(request_messages)
            if iteration > spec.max_iterations
            else self._budget_exhausted_finalization_messages(request_messages)
        )
        effort_override: str | None = None
        failure_kind = "empty_final_response"
        for attempt in (0, 1):
            try:
                response = await self._request_no_tools(
                    spec,
                    attempt_messages,
                    request_state=request_state,
                    transcript=messages,
                    reasoning_effort_override=effort_override,
                    new_round=True,
                )
            except ProviderStateCommitError:
                raise
            except Exception:
                logger.opt(exception=tool_log_content_allowed()).error(
                    "Budget-exhausted finalization{} failed for {}; using fallback",
                    " retry" if attempt else "",
                    spec.session_key or "default",
                )
                return None, usage, "unknown"

            raw_usage = await self._record_request_usage(spec, request_state, response)
            round_usages.append(raw_usage)
            usage = LLMUsage.combine(usage, raw_usage)
            if response.finish_reason == "error" or response.has_tool_calls:
                logger.warning(
                    "Budget-exhausted finalization{} returned finish_reason='{}' "
                    "with {} tool call(s) for {}; using fallback",
                    " retry" if attempt else "",
                    response.finish_reason,
                    len(response.tool_calls),
                    spec.session_key or "default",
                )
                kind = (
                    LLMProvider.public_error_kind(response)
                    if response.finish_reason == "error"
                    else "unknown"
                )
                return None, usage, kind

            context = AgentHookContext(
                iteration=iteration,
                messages=messages,
                response=response,
                usage=raw_usage,
                session_key=spec.session_key,
            )
            clean = hook.finalize_content(context, response.content)
            if not is_blank_text(clean):
                return clean, usage, None

            failure_kind = _empty_final_kind(response)
            if (
                attempt > 0
                or spec.finalize_on_max_iterations == "handoff"
                or response.finish_reason != "length"
                or not _has_reasoning_pressure(
                    spec.runtime.generation.reasoning_effort,
                    response,
                    extract_reasoning(response.reasoning_content, response.thinking_blocks, response.content)[0],
                )
            ):
                break

            effort_override = lower_reasoning_effort(spec.runtime.generation.reasoning_effort)
            logger.info(
                "Budget-exhausted finalization exhausted output length without visible content for {}; "
                "retrying with reasoning_effort={}",
                spec.session_key or "default",
                effort_override,
            )
            retry_note = build_empty_length_recovery_message()["content"]
            attempt_messages = [
                *attempt_messages[:-1],
                {
                    "role": "user",
                    "content": f"{attempt_messages[-1]['content']}\n\n{retry_note}",
                },
            ]
        return None, usage, failure_kind

    @staticmethod
    def _budget_exhausted_finalization_messages(
        messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        retry_messages = list(messages)
        retry_messages.append(build_budget_exhausted_finalization_message())
        return retry_messages

    @staticmethod
    def _max_iterations_fallback(spec: AgentRunSpec) -> str:
        if spec.max_iterations_message:
            return spec.max_iterations_message.format(
                max_iterations=spec.max_iterations,
            )
        return render_template(
            "agent/max_iterations_message.md",
            strip=True,
            max_iterations=spec.max_iterations,
        )

    async def _record_request_usage(
        self,
        spec: AgentRunSpec,
        state: ModelRequestState,
        response: LLMResponse,
    ) -> LLMUsage:
        assert state.messages is not None
        raw = response.usage
        if raw is None or raw.total_tokens == 0:
            usage = (
                LLMUsage.empty_request()
                if response.finish_reason == "error"
                else await self.prepare_prompt(
                    self._estimate_response_usage, spec, state.messages, response,
                    tool_definitions=state.tool_definitions,
                )
            )
        else:
            usage = raw
        usage = usage.with_timing(
            generation_ms=response.generation_ms,
            ttft_ms=response.ttft_ms,
        )
        state.usage = None if response.provider_compaction_applied or response.is_fallback else usage
        return usage

    def _estimate_response_usage(
        self,
        spec: AgentRunSpec,
        messages: list[dict[str, Any]],
        response: LLMResponse,
        *,
        tool_definitions: list[dict[str, Any]] | None,
    ) -> LLMUsage:
        prompt_tokens, _ = estimate_prompt_tokens_chain(
            spec.runtime.provider,
            spec.runtime.model,
            messages,
            tool_definitions,
        )
        assistant_message = build_assistant_message(
            response.content or "",
            tool_calls=[tc.to_openai_tool_call() for tc in response.tool_calls],
            reasoning_content=response.reasoning_content,
            thinking_blocks=response.thinking_blocks,
        )
        completion_tokens = estimate_message_tokens(assistant_message)
        return LLMUsage.estimated(
            input_tokens=max(0, prompt_tokens),
            output_tokens=max(0, completion_tokens),
        )

    async def _emit_phase_checkpoint(
        self,
        session: _AgentRunSession,
        phase: Literal["model_input", "awaiting_tools", "tools_completed", "final_response"],
        *,
        assistant_message: dict[str, Any] | None = None,
        completed_tool_results: list[dict[str, Any]] | None = None,
        pending_tool_calls: list[dict[str, Any]] | None = None,
        provider_state: ProviderConversationState | None | Literal[_OmitType.OMIT] = _OMIT,
        summary_checkpoint: SessionSummaryCheckpoint | None = None,
    ) -> None:
        payload: AgentCheckpointState = {
            "phase": phase,
            "iteration": session.iteration,
            "model": session.spec.runtime.model,
            "assistant_message": assistant_message,
            "completed_tool_results": [] if completed_tool_results is None else completed_tool_results,
            "pending_tool_calls": [] if pending_tool_calls is None else pending_tool_calls,
        }
        if provider_state is not _OMIT:
            payload["provider_state"] = provider_state
        if summary_checkpoint is not None:
            payload["summary_checkpoint"] = summary_checkpoint
        await self._emit_checkpoint(session.spec, payload, session.messages)

    async def _checkpoint_compaction(
        self,
        session_ref: weakref.ReferenceType[_AgentRunSession],
        state: ProviderConversationState | None,
        summary: SessionSummaryCheckpoint | None = None,
    ) -> None:
        session = session_ref()
        if session is None:
            return
        await self._emit_phase_checkpoint(
            session,
            "model_input",
            provider_state=state,
            summary_checkpoint=summary,
        )

    async def _checkpoint_summary(
        self,
        session_ref: weakref.ReferenceType[_AgentRunSession],
        summary: SessionSummaryCheckpoint,
    ) -> None:
        session = session_ref()
        if session is None:
            return
        await self._checkpoint_compaction(
            session_ref,
            session.conversation_state.checkpoint(session.messages),
            summary,
        )

    async def _emit_checkpoint(
        self,
        spec: AgentRunSpec,
        payload: AgentCheckpointState,
        messages: list[dict[str, Any]],
    ) -> None:
        callback = spec.checkpoint_callback
        if callback is not None:
            if spec.transcript_input is not None:
                start = spec.transcript_input.message_count
            else:
                assert spec.initial_messages is not None
                start = len(spec.initial_messages)
            current_round_message_count = (
                0 if payload["phase"] == "model_input"
                else 1 + len(payload["completed_tool_results"])
            )
            await callback({
                **payload,
                "preceding_messages": messages[start:len(messages) - current_round_message_count],
            })

    @classmethod
    def _append_final_message(
        cls,
        messages: list[dict[str, Any]], content: str | None, input_ids: tuple[str, ...],
    ) -> None:
        if not content:
            return
        if (
            messages
            and messages[-1].get("role") == "assistant"
            and not messages[-1].get("tool_calls")
        ):
            if messages[-1].get("content") == content:
                return
            messages[-1] = cls._with_response_inputs(input_ids, build_assistant_message(content))
            return
        messages.append(cls._with_response_inputs(input_ids, build_assistant_message(content)))

    @staticmethod
    def _append_model_error_placeholder(messages: list[dict[str, Any]]) -> None:
        if messages and messages[-1].get("role") == "assistant" and not messages[-1].get("tool_calls"):
            return
        messages.append(build_assistant_message(_PERSISTED_MODEL_ERROR_PLACEHOLDER))
