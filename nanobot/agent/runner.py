from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable, Iterable
from copy import deepcopy
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal, NotRequired, ParamSpec, TypedDict, TypeVar, cast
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
from nanobot.providers.compaction import ProviderStateCommitError
from nanobot.providers.conversation_state import ProviderConversationStateController
from nanobot.session.history_visibility import HIDDEN_HISTORY_META, is_hidden_history_message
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
)


def _empty_final_kind(response: LLMResponse) -> str:
    return "empty_final_response_length" if response.finish_reason == "length" else "empty_final_response"


def _has_reasoning_pressure(
    effort: str | None,
    response: LLMResponse,
    reasoning_text: str | None,
) -> bool:
    """Return True when reasoning effort or reasoning output likely consumed max_tokens."""
    normalized = effort.strip().lower() if isinstance(effort, str) else ""
    if normalized and normalized not in {"none", "minimal", "minimum", "low"}:
        return True
    return bool(reasoning_text or response.reasoning_content or response.thinking_blocks)


def _raise_if_cancelling() -> None:
    """Do not resume model work when a dependency suppresses cancellation."""
    task = asyncio.current_task()
    if task is not None and task.cancelling():
        raise asyncio.CancelledError


class AgentCheckpointState(TypedDict):
    """Runner state at a recovery boundary; omission retains private provider state."""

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
InjectionCallback = Callable[[], Awaitable[Iterable[Any] | None]]

_PERSISTED_MODEL_ERROR_PLACEHOLDER = "[Assistant reply unavailable due to model error.]"
_MAX_EMPTY_RETRIES = 2
_MAX_LENGTH_RECOVERIES = 3
_PromptArgs = ParamSpec("_PromptArgs")
_PromptResult = TypeVar("_PromptResult")


def _restore_outer_whitespace(content: str, original: str | None) -> str:
    if not original:
        return content
    leading_size = len(original) - len(original.lstrip())
    trailing_size = len(original) - len(original.rstrip())
    leading = original[:leading_size]
    trailing = original[-trailing_size:] if trailing_size else ""
    return f"{leading}{content}{trailing}"


@dataclass(frozen=True, slots=True)
class _PendingLengthRecovery:
    """Deferred length-recovery transition finalized at the next iteration."""

    context: AgentHookContext
    recovery_message: dict[str, str]
    continues_visible: bool


@dataclass(slots=True)
class _LengthRecoveryState:
    """State machine for one uninterrupted ``finish_reason='length'`` chain.

    Tool execution, injected user input, or a completed answer resets the chain.
    """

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
        """Record one truncated response and queue its recovery transition.

        Returns ``(persist_assistant, kind, action)`` where *persist_assistant*
        indicates whether the visible text should be appended to the transcript.
        """
        self.attempts += 1
        has_visible = not is_blank_text(clean)
        if response.has_tool_calls:
            # An aborted tool call breaks any prior prose continuation chain.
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
            # Mid-continuation reasoning exhaustion: keep the streaming bubble
            # alive and preserve the delivered tail anchor so the model continues
            # rather than restarting from scratch.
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
class AgentRunSpec:
    """Configuration for a single agent execution."""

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


@dataclass(slots=True)
class AgentRunResult:
    """Outcome of a shared agent execution."""

    final_content: str | None
    messages: list[dict[str, Any]]
    tools_used: list[str] = field(default_factory=list)
    usage: LLMUsage | None = None
    # One entry per runner-visible model round. Recovery dispatches needed to
    # produce that round's response are folded into the same usage value.
    round_usages: list[LLMUsage] = field(default_factory=list)
    stop_reason: str = "completed"
    error: str | None = None
    failure_error_kind: str | None = None
    tool_events: list[dict[str, str]] = field(default_factory=list)
    had_injections: bool = False
    # A successful MessageTool send already answered the terminal input batch.
    reply_delivered: bool = False
    # Unstreamed terminal content or tail; excludes any prefix already delivered.
    pending_stream_content: str | None = None
    provider_state: ProviderConversationState | None = field(default=None, repr=False)
    summary_checkpoint: SessionSummaryCheckpoint | None = field(default=None, repr=False)
    provider_compaction_applied: bool = field(default=False, repr=False)


class AgentRunner:
    """Run a tool-capable LLM loop without product-layer concerns."""

    def __init__(self) -> None:
        self.context_governor = ContextGovernor()

    async def prepare_prompt(
        self, operation: Callable[_PromptArgs, _PromptResult],
        *args: _PromptArgs.args, **kwargs: _PromptArgs.kwargs,
    ) -> _PromptResult:
        """Share the bounded context worker for prompt filesystem preparation."""
        return await self.context_governor.prepare_in_background(operation, *args, **kwargs)

    async def _run_context_snapshot(
        self, hook: AgentHook, messages: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        if not messages or not hook.has_run_hooks():
            return []
        return await asyncio.to_thread(deepcopy, messages)

    @staticmethod
    def _append_injected_messages(
        messages: list[dict[str, Any]],
        injections: list[dict[str, Any]],
    ) -> None:
        """Append injected messages without rewriting the raw transcript."""
        messages.extend(injections)

    @staticmethod
    def _response_input_ids(messages: list[dict[str, Any]]) -> tuple[str, ...]:
        """Consecutive inputs share an answer; tool rounds keep their input owner."""
        identifiers: list[str] = []
        for message in reversed(messages):
            if message.get("role") != "user":
                if identifiers:
                    break
                continue
            marker = message.get(HIDDEN_HISTORY_META)
            if isinstance(marker, dict) and cast(dict[str, Any], marker).get("kind") == "internal_continuation":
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
            if item is None:
                continue
            if isinstance(item, dict):
                message_item = cast(dict[str, Any], item)
                if message_item.get("role") == "user" and "content" in message_item:
                    if self._has_injection_content(message_item.get("content")):
                        injected_messages.append(message_item)
                continue
            content = getattr(item, "content") if hasattr(item, "content") else str(item)
            if self._has_injection_content(content):
                injected_messages.append({"role": "user", "content": content})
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

    async def run(self, spec: AgentRunSpec) -> AgentRunResult:
        hook = spec.hook or AgentHook()
        has_run_hooks = hook.has_run_hooks()
        messages: list[dict[str, Any]] = []
        context = AgentRunHookContext(messages=[])
        llm_usage_source_token = bind_llm_usage_source(
            spec.llm_usage_source or source_from_session_key(spec.session_key)
        )

        try:
            try:
                try:
                    messages, compaction = await self.prepare_prompt(self._initial_transcript_and_compaction, spec)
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
                    context.messages = await self._run_context_snapshot(hook, result.messages) if has_run_hooks else []
                    context.final_content = result.final_content
                    context.tools_used = list(result.tools_used)
                    context.usage = result.usage
                    context.stop_reason = result.stop_reason
                    context.error = result.error
                    context.failure_error_kind = result.failure_error_kind
                    context.tool_events = deepcopy(result.tool_events)
                    context.had_injections = result.had_injections
                    context.exception = None
                    if context.error is not None:
                        await hook.on_error(context)
                    await hook.after_run(context)
                    return result
            except asyncio.CancelledError as exc:
                context.stop_reason = "cancelled"
                context.error = None
                context.exception = exc
                raise
            finally:
                if has_run_hooks:
                    try:
                        if isinstance(context.exception, asyncio.CancelledError):
                            context.messages = await self._run_context_snapshot(hook, messages)
                        else:
                            context.messages = await self._run_context_snapshot(hook, messages)
                    except asyncio.CancelledError as exc:
                        context.stop_reason = "cancelled"
                        context.error = None
                        context.exception = exc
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

    @staticmethod
    def _initial_transcript_and_compaction(
        spec: AgentRunSpec,
    ) -> tuple[list[dict[str, Any]], ContextCompactionState]:
        """Build the initial transcript and its compaction state."""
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

    async def _run_core(
        self,
        spec: AgentRunSpec,
        hook: AgentHook,
        messages: list[dict[str, Any]],
        compaction: ContextCompactionState,
    ) -> AgentRunResult:
        final_content: str | None = None
        tools_used: list[str] = []
        usage: LLMUsage | None = None
        round_usages: list[LLMUsage] = []
        error: str | None = None
        failure_error_kind: str | None = None
        tool_events: list[dict[str, str]] = []
        external_lookup_counts: dict[str, int] = {}
        workspace_violation_counts: dict[str, int] = {}
        empty_content_retries = 0
        length_recovery = _LengthRecoveryState()
        had_injections = False
        reply_delivered = False
        pending_stream_content: str | None = None

        async def checkpoint_compaction(
            state: ProviderConversationState | None, summary: SessionSummaryCheckpoint | None = None,
        ) -> None:
            payload: AgentCheckpointState = {
                "phase": "model_input",
                "iteration": iteration,
                "model": spec.runtime.model,
                "assistant_message": None,
                "completed_tool_results": [],
                "pending_tool_calls": [],
                "provider_state": state,
            }
            if summary is not None:
                payload["summary_checkpoint"] = summary
            await self._emit_checkpoint(spec, payload, messages)

        async def checkpoint_summary(summary: SessionSummaryCheckpoint) -> None:
            await checkpoint_compaction(conversation_state.checkpoint(messages), summary)

        conversation_state = ProviderConversationStateController(
            provider=spec.runtime.provider,
            model=spec.runtime.model,
            messages=messages,
            state=spec.provider_state,
            session_id=spec.session_key,
            checkpoint_callback=checkpoint_compaction,
        )
        governance_config = ContextGovernanceConfig(
            provider=spec.runtime.provider,
            model=spec.runtime.model,
            tools=spec.tools,
            workspace=spec.workspace,
            session_key=spec.session_key,
            max_tool_result_chars=spec.max_tool_result_chars,
            context_window_tokens=spec.runtime.context_window_tokens,
            max_tokens=spec.runtime.generation.max_tokens,
        )
        request_state = ModelRequestState(
            config=governance_config,
            conversation=conversation_state,
            compaction=compaction,
            checkpoint_summary=checkpoint_summary if spec.checkpoint_callback is not None else None,
            events=spec.events,
        )

        def admit_inputs(inputs: list[dict[str, Any]]) -> None:
            nonlocal reply_delivered
            # A user follow-up or new goal step owns its own reply, even without public IDs.
            reply_delivered = False
            self._append_injected_messages(messages, inputs)

        async def drain_inputs(phase: str, *, terminal: bool = False) -> bool:
            injections = await self._drain_injections(spec, terminal=terminal)
            if not injections:
                return False
            admit_inputs(injections)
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

        async def end_length_segment(*, interrupted: bool) -> None:
            segment = length_recovery.take_pending(interrupted=interrupted)
            if segment is None:
                return
            if not interrupted:
                messages.append({
                    **segment.recovery_message,
                    HIDDEN_HISTORY_META: {"kind": "internal_continuation"},
                })
            if hook.wants_streaming():
                segment.context.stream_continues_current_message = (
                    (not interrupted) and segment.continues_visible
                )
                await hook.on_stream_end(segment.context, resuming=True)

        response_input_ids: tuple[str, ...] = ()
        iteration = -1
        unread_tool_results = False
        followup_requested = False
        while (
            iteration + 1 < spec.max_iterations
            or followup_requested
            or await self._continuation_prompt(spec) is not None
        ):
            iteration += 1
            unread_tool_results = False
            # A response boundary already admitted its follow-up request. Do not
            # reread continuation state for that same decision at loop entry.
            followup_requested = False
            # A resumed iteration must not inherit a previous iteration's failure.
            stop_reason = "completed"
            error = None
            # The session inbox cuts a finite snapshot before every model call.
            # This includes follow-ups that arrived before the first request and
            # messages received while the previous request or tools were running.
            drained_before_request = await drain_inputs("before model call")
            if drained_before_request:
                had_injections = True
            await end_length_segment(interrupted=drained_before_request)
            response_input_ids = self._response_input_ids(messages)
            request_state.response_input_ids = response_input_ids
            if spec.events.accepts(ResponseInputsEvent):
                await spec.events.emit(ResponseInputsEvent(response_input_ids))
            context = AgentHookContext(
                iteration=iteration,
                messages=messages,
                session_key=spec.session_key,
            )
            await hook.before_iteration(context)
            request_message_count = len(messages)
            request_messages = await self.prepare_prompt(
                request_state.compaction.request_messages, messages,
            )
            request_state.recent_round_usages.append(None)
            iteration_effort_override = length_recovery.take_effort_override()
            response, raw_usage = await self._request_model(
                spec,
                request_messages,
                hook,
                context,
                request_state=request_state,
                transcript=messages,
                reasoning_effort_override=iteration_effort_override,
            )
            assert request_state.messages is not None
            messages_for_model = request_state.messages
            conversation_state.observe_response(response, messages)
            await self.context_governor.accept_request(
                request_state, messages_for_model,
                raw_boundary=request_message_count,
            )
            context.response = response
            context.tool_calls = list(response.tool_calls)

            original_content = response.content
            reasoning_text, cleaned_content = extract_reasoning(
                response.reasoning_content,
                response.thinking_blocks,
                response.content,
            )
            response.content = cleaned_content
            round_usages.append(raw_usage)
            context.usage = raw_usage
            usage = LLMUsage.combine(usage, raw_usage)
            if reasoning_text and not context.streamed_reasoning:
                await hook.emit_reasoning(reasoning_text)
                await hook.emit_reasoning_end()
                context.streamed_reasoning = True

            if response.should_execute_tools:
                context.tool_calls = list(response.tool_calls)
                if hook.wants_streaming():
                    await hook.on_stream_end(context, resuming=True)

                assistant_message = build_assistant_message(
                    response.content or "",
                    tool_calls=[tc.to_openai_tool_call() for tc in response.tool_calls],
                    reasoning_content=response.reasoning_content,
                    thinking_blocks=response.thinking_blocks,
                )
                assistant_message = conversation_state.project_response_message(
                    assistant_message,
                    response,
                )
                assistant_message = self._with_response_inputs(response_input_ids, assistant_message)
                messages.append(assistant_message)
                await self._emit_checkpoint(
                    spec,
                    {
                        "phase": "awaiting_tools",
                        "iteration": iteration,
                        "model": spec.runtime.model,
                        "assistant_message": assistant_message,
                        "completed_tool_results": [],
                        "pending_tool_calls": [tc.to_openai_tool_call() for tc in response.tool_calls],
                    },
                    messages,
                )

                await hook.before_execute_tools(context)

                async def settle_tool_results(completed: list[ToolCallResult]) -> None:
                    tool_events.extend(entry.event for entry in completed)
                    tools_used.extend(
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
                                governance_config,
                                tool_call.id,
                                tool_call.name,
                                entry.result,
                            )
                        else:
                            # Close interrupted calls as recovery does, without
                            # inventing a result or permitting an implicit retry.
                            tool_message["content"] = (
                                "Error: Task interrupted; this tool's outcome is unknown. "
                                "Check its effects before retrying."
                            )
                            tool_message["_recovery_interrupted"] = True
                        messages.append(tool_message)
                        completed_tool_results.append(tool_message)
                    checkpoint_model_messages = (
                        await self.prepare_prompt(
                            self.context_governor.prepare_messages_for_model, governance_config,
                            messages,
                        )
                        if response.provider_state is not None and not interrupted
                        else None
                    )
                    await self._emit_checkpoint(
                        spec,
                        {
                            "phase": "tools_completed",
                            "iteration": iteration,
                            "model": spec.runtime.model,
                            "assistant_message": assistant_message,
                            "completed_tool_results": completed_tool_results,
                            "pending_tool_calls": [],
                            "provider_state": conversation_state.checkpoint(
                                messages,
                                model_messages=checkpoint_model_messages,
                            ) if not interrupted else None,
                        },
                        messages,
                    )

                with capture_message_reply(spec.reply_target, response_input_ids) as receipt:
                    await execute_tool_calls(
                        spec.tools,
                        response.tool_calls,
                        concurrent=spec.concurrent_tools,
                        external_lookup_counts=external_lookup_counts,
                        workspace_violation_counts=workspace_violation_counts,
                        hook=hook,
                        context=context,
                        model_messages=messages_for_model,
                        compacted_tool_results=request_state.compacted_tool_results,
                        on_settled=settle_tool_results,
                    )
                unread_tool_results = bool(context.tool_results)
                reply_delivered |= receipt.delivered
                empty_content_retries = 0
                length_recovery.reset()
                await hook.after_iteration(context)
                continue

            if response.has_tool_calls:
                logger.warning(
                    "Ignoring tool calls under finish_reason='{}' for {}",
                    response.finish_reason,
                    spec.session_key or "default",
                )

            clean = hook.finalize_content(context, response.content)
            recovered_text = length_recovery.recovered_text
            has_recovered_text = bool(recovered_text)
            if (
                response.finish_reason
                not in {"error", "length", "refusal", "content_filter"}
                and is_blank_text(clean)
                and not reply_delivered
                and not has_recovered_text
            ):
                empty_content_retries += 1
                if empty_content_retries < _MAX_EMPTY_RETRIES:
                    logger.warning(
                        "Empty response on turn {} for {} ({}/{}); retrying",
                        iteration,
                        spec.session_key or "default",
                        empty_content_retries,
                        _MAX_EMPTY_RETRIES,
                    )
                    if hook.wants_streaming():
                        await hook.on_stream_end(context, resuming=False)
                    await hook.after_iteration(context)
                    continue
                logger.warning(
                    "Empty response on turn {} for {} after {} retries; attempting finalization",
                    iteration,
                    spec.session_key or "default",
                    empty_content_retries,
                )
                if hook.wants_streaming():
                    await hook.on_stream_end(context, resuming=False)
                request_state.recent_round_usages.append(None)
                response = await self._request_finalization_retry(
                    spec,
                    messages_for_model,
                    request_state=request_state,
                    transcript=messages,
                )
                retry_usage = await self._record_request_usage(spec, request_state, response)
                round_usages.append(retry_usage)
                usage = LLMUsage.combine(usage, retry_usage)
                raw_usage = LLMUsage.combine(raw_usage, retry_usage)
                context.response = response
                context.usage = raw_usage
                context.tool_calls = list(response.tool_calls)
                original_content = response.content
                clean = hook.finalize_content(context, response.content)

            if response.finish_reason == "length" and length_recovery.attempts < _MAX_LENGTH_RECOVERIES:
                effective_effort = (
                    iteration_effort_override
                    if iteration_effort_override is not None
                    else spec.runtime.generation.reasoning_effort
                )
                persist_assistant, kind, action = length_recovery.record_truncation(
                    context=context,
                    response=response,
                    clean=clean,
                    original_content=original_content,
                    reasoning_text=reasoning_text,
                    effective_effort=effective_effort,
                )
                if persist_assistant:
                    messages.append(self._with_response_inputs(
                        response_input_ids,
                        conversation_state.project_response_message(
                            build_assistant_message(
                                clean,
                                reasoning_content=response.reasoning_content,
                                thinking_blocks=response.thinking_blocks,
                            ),
                            response,
                        ),
                    ))
                logger.info(
                    "Output truncated ({}) on turn {} for {} ({}/{}); {}",
                    kind,
                    iteration,
                    spec.session_key or "default",
                    length_recovery.attempts,
                    _MAX_LENGTH_RECOVERIES,
                    action,
                )
                await hook.after_iteration(context)
                continue

            # Some streaming providers recover with a complete response but no
            # content deltas. When an earlier length segment is already visible,
            # emit this terminal segment into the same stream; otherwise the
            # regular full response would duplicate the visible prefix.
            if (
                length_recovery.has_parts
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
                assistant_message = build_assistant_message(
                    clean,
                    reasoning_content=response.reasoning_content,
                    thinking_blocks=response.thinking_blocks,
                )
                assistant_message = conversation_state.project_response_message(
                    assistant_message,
                    response,
                )
                assistant_message = self._with_response_inputs(response_input_ids, assistant_message)
                messages.append(assistant_message)
                await self._emit_checkpoint(
                    spec,
                    {
                        "phase": "final_response",
                        "iteration": iteration,
                        "model": spec.runtime.model,
                        "assistant_message": assistant_message,
                        "completed_tool_results": [],
                        "pending_tool_calls": [],
                        "provider_state": conversation_state.checkpoint(messages),
                    },
                    messages,
                )

            if response.finish_reason == "error":
                interrupted_parts = [
                    content
                    for part in context.streamed_content_parts
                    if (content := extract_reasoning(None, None, part)[1])
                ]
                interrupted_content = hook.finalize_content(
                    context, "\n\n".join(interrupted_parts),
                )
                if not is_blank_text(interrupted_content):
                    # This is unsynchronized output, not a completed response or
                    # provider-owned projection. Keep it in the next native delta.
                    messages.append(self._with_response_inputs(response_input_ids, {
                        **build_assistant_message(interrupted_content),
                        "_interrupted": True,
                    }))

            # Check for mid-turn injections BEFORE signaling stream end.
            # If injections are found we keep the stream alive (resuming=True)
            # so streaming channels don't prematurely finalize the card.
            normal_response = (
                (assistant_message is not None or reply_delivered or has_recovered_text)
                and response.finish_reason not in {"error", "length", "refusal", "content_filter"}
            )
            ordinary_budget_remaining = iteration + 1 < spec.max_iterations
            continuation_prompt = None
            if normal_response and not ordinary_budget_remaining:
                continuation_prompt = await self._continuation_prompt(spec)
            can_make_followup_request = ordinary_budget_remaining or continuation_prompt is not None
            should_continue = can_make_followup_request and await drain_inputs("after final response")
            if not should_continue and normal_response:
                if ordinary_budget_remaining:
                    continuation_prompt = await self._continuation_prompt(spec)
                if continuation_prompt is not None:
                    admit_inputs([{
                        "role": "user", "content": continuation_prompt,
                        HIDDEN_HISTORY_META: {"kind": "internal_continuation"},
                    }])
                    should_continue = True
                    logger.info("Injected caller-requested continuation after final response")
                elif can_make_followup_request:
                    should_continue = await drain_inputs("at terminal response", terminal=True)
            if should_continue:
                had_injections = True

            if hook.wants_streaming():
                await hook.on_stream_end(context, resuming=should_continue)

            if should_continue:
                followup_requested = True
                length_recovery.reset()
                await hook.after_iteration(context)
                continue

            if response.finish_reason == "error":
                kind = LLMProvider.public_error_kind(response)
                # Diagnostics belong to error consumers, never to the assistant reply.
                error = kind if LLMProvider.is_arrearage_response(response) else clean or kind
                stop_reason = "error"
                self._append_model_error_placeholder(messages)
                context.error = error
                context.stop_reason = stop_reason
                await hook.after_iteration(context)
                if can_make_followup_request and await drain_inputs("after LLM error"):
                    had_injections = True
                    length_recovery.reset()
                    continue
                failure_error_kind = kind
                break
            if is_blank_text(clean) and not reply_delivered:
                if has_recovered_text:
                    final_content = recovered_text
                    context.final_content = final_content
                    context.stop_reason = stop_reason
                    await hook.after_iteration(context)
                    break
                final_content = None
                stop_reason = "empty_final_response"
                error = stop_reason
                context.final_content = None
                context.error = error
                context.stop_reason = stop_reason
                await hook.after_iteration(context)
                if can_make_followup_request and await drain_inputs("after empty response"):
                    had_injections = True
                    length_recovery.reset()
                    continue
                failure_error_kind = _empty_final_kind(response)
                break

            if is_blank_text(clean):
                final_content = None  # Answered by MessageTool, not by terminal text.
            else:
                final_content = length_recovery.join_with_final(clean or "", original_content)
            context.final_content = final_content
            context.stop_reason = stop_reason
            await hook.after_iteration(context)
            break
        else:
            await end_length_segment(interrupted=False)
            stop_reason = "completed" if reply_delivered else "max_iterations"
            # Once a goal allowed tool work beyond the ordinary budget, its
            # closure deserves an answer, not a claim that work is unfinished.
            goal_overrun = iteration + 1 > spec.max_iterations
            terminal_content = None
            if not reply_delivered:
                handoff = spec.finalize_on_max_iterations == "handoff"
                if spec.finalize_on_max_iterations is True or (handoff and unread_tool_results):
                    terminal_content, usage, finalization_failure = await self._try_finalize_after_max_iterations(
                        spec,
                        hook,
                        messages,
                        usage,
                        iteration=iteration + 1,
                        request_state=request_state,
                        round_usages=round_usages,
                    )
                    if goal_overrun:
                        failure_error_kind = finalization_failure
                        if finalization_failure is None:
                            stop_reason = "completed"
                            pending_stream_content = terminal_content
                        elif finalization_failure in {"empty_final_response", "empty_final_response_length"}:
                            stop_reason = "empty_final_response"
                            error = stop_reason
                        else:
                            stop_reason = "error"
                            error = finalization_failure
                            self._append_model_error_placeholder(messages)
                # A child with no handoff keeps its existing partial findings.
                if not handoff and stop_reason == "max_iterations" and terminal_content is None:
                    terminal_content = self._max_iterations_fallback(spec)
            if length_recovery.has_parts and terminal_content is not None:
                final_content, pending_stream_content = length_recovery.join_with_terminal(
                    terminal_content
                )
            else:
                final_content = terminal_content
            self._append_final_message(messages, terminal_content, response_input_ids)

        return AgentRunResult(
            final_content=final_content,
            messages=messages,
            tools_used=tools_used,
            usage=usage,
            round_usages=round_usages,
            stop_reason=stop_reason,
            error=error,
            failure_error_kind=failure_error_kind,
            tool_events=tool_events,
            had_injections=had_injections,
            reply_delivered=reply_delivered and stop_reason == "completed",
            pending_stream_content=pending_stream_content,
            provider_state=conversation_state.finish(messages),
            summary_checkpoint=request_state.compaction.summary_checkpoint,
            provider_compaction_applied=request_state.provider_compaction_applied,
        )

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
            "max_tokens": generation.max_tokens,
            "reasoning_effort": effective_effort,
            "provider_context": replace(
                provider_context or ProviderCallContext(),
                response_preset=spec.runtime.model_preset or "",
                model_options=effective_options,
            ),
        }

    async def _invoke_model(
        self, spec: AgentRunSpec, state: ModelRequestState, kwargs: dict[str, Any],
        *, record_timing: Callable[[LLMResponse], None] | None = None,
    ) -> LLMResponse:
        """Observe the logical provider invocation, after request preparation.

        Physical retries/fallbacks and provider-internal pre-request compaction
        remain inside the call. Post-return compaction summarization is outside.
        Only provider-returned usage is published here, never estimated zeros.
        Callers reserve a live round slot; recovery invocations update it.
        """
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
        return response

    async def _request_model(
        self,
        spec: AgentRunSpec,
        messages: list[dict[str, Any]],
        hook: AgentHook,
        context: AgentHookContext,
        *,
        request_state: ModelRequestState,
        malformed_retry: bool = False,
        transcript: list[dict[str, Any]] | None,
        reasoning_effort_override: str | None = None,
    ) -> tuple[LLMResponse, LLMUsage]:
        _raise_if_cancelling()
        messages, kwargs = await self._prepare_model_request(
            spec,
            messages,
            tools=spec.tools.get_definitions(),
            request_state=request_state,
            transcript=transcript,
            reasoning_effort_override=reasoning_effort_override,
        )
        _raise_if_cancelling()
        wants_streaming = hook.wants_streaming()

        active_hosted_tools: dict[str, dict[str, Any]] = {}
        native_reasoning_open = False
        native_reasoning_close_task: asyncio.Task[None] | None = None
        request_started_at = 0.0
        first_output_at: float | None = None
        generation_started_at: float | None = None
        generation_elapsed_s = 0.0
        stream_buf = ""

        def _end_stream_segment() -> None:
            nonlocal stream_buf
            if stream_buf:
                context.streamed_content_parts.append(stream_buf)
                stream_buf = ""

        def _generation_delta(delta: str) -> None:
            nonlocal first_output_at, generation_started_at
            if not delta:
                return
            now = time.perf_counter()
            if first_output_at is None:
                first_output_at = now
            if generation_started_at is None:
                generation_started_at = now

        def _pause_generation() -> None:
            nonlocal generation_elapsed_s, generation_started_at
            if generation_started_at is None:
                return
            generation_elapsed_s += max(0.0, time.perf_counter() - generation_started_at)
            generation_started_at = None

        async def _close_native_reasoning() -> None:
            nonlocal native_reasoning_open, native_reasoning_close_task
            if native_reasoning_close_task is None:
                if not native_reasoning_open:
                    return
                native_reasoning_open = False
                native_reasoning_close_task = asyncio.create_task(
                    hook.emit_reasoning_end()
                )

            close_task = native_reasoning_close_task
            cancellation: asyncio.CancelledError | None = None
            while not close_task.done():
                try:
                    await asyncio.shield(close_task)
                except asyncio.CancelledError as exc:
                    cancellation = cancellation or exc
            try:
                close_task.result()
            finally:
                if native_reasoning_close_task is close_task:
                    native_reasoning_close_task = None
            if cancellation is not None:
                raise cancellation

        async def _provider_tool_event(event: dict[str, Any]) -> None:
            if event.get("kind") != "hosted_tool":
                return
            await _close_native_reasoning()
            if event.get("phase") == "start":
                _end_stream_segment()
            await hook.on_provider_tool_event(context, event)
            call_id = event.get("call_id")
            if not call_id:
                return
            call_id = str(call_id)
            if event.get("phase") == "start":
                active_hosted_tools[call_id] = dict(event)
            elif event.get("phase") in {"end", "error"}:
                active_hosted_tools.pop(call_id, None)

        if wants_streaming:
            thinking_buf = ""

            async def _stream(delta: str) -> None:
                nonlocal stream_buf
                stream_buf += delta
                _generation_delta(delta)
                if delta:
                    context.streamed_content = True
                    await _close_native_reasoning()
                await hook.on_stream(context, delta)

            async def _thinking(delta: str) -> None:
                nonlocal native_reasoning_open, thinking_buf
                if not delta:
                    return
                _generation_delta(delta)
                prev_clean = strip_reasoning_tags(thinking_buf)
                thinking_buf += delta
                new_clean = strip_reasoning_tags(thinking_buf)
                incremental = new_clean[len(prev_clean):]
                if incremental:
                    context.streamed_reasoning = True
                    native_reasoning_open = True
                    await hook.emit_reasoning(incremental)

            async def _stream_recover() -> None:
                _pause_generation()
                await _close_native_reasoning()
                _end_stream_segment()
                await hook.on_stream_end(context, resuming=True)

            kwargs.update(
                on_content_delta=_stream,
                on_thinking_delta=_thinking,
                on_tool_call_delta=_provider_tool_event,
                on_stream_recover=_stream_recover,
            )
        def record_timing(response: LLMResponse) -> None:
            _pause_generation()
            if first_output_at is not None:
                response.ttft_ms = max(0, round((first_output_at - request_started_at) * 1000))
            if generation_elapsed_s > 0:
                response.generation_ms = max(1, round(generation_elapsed_s * 1000))

        coro = self._invoke_model(spec, request_state, kwargs, record_timing=record_timing)

        # Providers bound the wait for each stream event, including reasoning and tool deltas.
        request_started_at = time.perf_counter()
        try:
            response = await coro
            _raise_if_cancelling()
        except asyncio.CancelledError:
            _pause_generation()
            await _close_native_reasoning()
            raise
        _pause_generation()
        await _close_native_reasoning()
        _end_stream_segment()
        await self.context_governor.summarize_provider_compaction(
            request_state,
            response,
            current_request_boundary=(len(transcript) if transcript is not None else None),
        )
        request_state.provider_compaction_applied |= response.provider_compaction_applied
        round_usage = await self._record_request_usage(spec, request_state, response)
        # chat_stream_with_retry may recover internally, so only fail unfinished
        # hosted calls after the provider returns its final error response.
        if response.finish_reason == "error":
            for event in list(active_hosted_tools.values()):
                await _provider_tool_event({
                    **event,
                    "phase": "error",
                    "result": None,
                    "error": response.content
                    or "Model request failed before the provider-hosted tool completed.",
                })
        dropped, all_dropped, original_finish_reason = (
            self._drop_malformed_tool_calls(response)
        )
        if (
            all_dropped
            and original_finish_reason in ("tool_calls", "function_call")
            and not malformed_retry
        ):
            logger.warning(
                "Retrying LLM request after all {} malformed tool call(s) were dropped",
                dropped,
            )
            retry_messages = self._malformed_tool_call_retry_messages(
                messages, response.content,
            )
            retry_response, retry_usage = await self._request_model(
                spec, retry_messages, hook, context,
                request_state=request_state,
                malformed_retry=True,
                transcript=None,
                reasoning_effort_override=reasoning_effort_override,
            )
            return retry_response, round_usage + retry_usage
        if (
            all_dropped
            and original_finish_reason in ("tool_calls", "function_call")
            and malformed_retry
        ):
            logger.warning(
                "Malformed tool calls persisted after retry; falling back to no-tools request",
            )
            fallback_messages = self._malformed_tool_call_retry_messages(
                messages, response.content,
            )
            fallback_response = await self._request_no_tools(
                spec,
                fallback_messages,
                request_state=request_state,
                reasoning_effort_override=reasoning_effort_override,
            )
            fallback_usage = await self._record_request_usage(
                spec,
                request_state,
                fallback_response,
            )
            return fallback_response, round_usage + fallback_usage
        return response, round_usage

    @staticmethod
    def _drop_malformed_tool_calls(
        response: LLMResponse,
    ) -> tuple[int, bool, str | None]:
        """Strip tool calls whose name is missing/non-string from the response.

        Returns (dropped_count, all_dropped, original_finish_reason).

        A degenerate call (name=None or "") cannot be executed, and if it were
        persisted into the assistant message it would be replayed on every
        subsequent turn, causing upstream validation errors
        (``tool_use.name: Input should be a valid string``) that permanently
        wedge the session. Dropping it here keeps it out of execution, the
        assistant message, and the saved history in one place.
        """
        calls = getattr(response, "tool_calls", None)
        if not calls:
            return (0, False, getattr(response, "finish_reason", None))
        valid = [tc for tc in calls if tc.has_valid_name()]
        if len(valid) == len(calls):
            return (0, False, getattr(response, "finish_reason", None))
        dropped = len(calls) - len(valid)
        original_finish_reason = getattr(response, "finish_reason", None)
        logger.warning(
            "Dropped {} malformed tool call(s) with missing/non-string name "
            "from LLM response (finish_reason={!r})",
            dropped,
            original_finish_reason,
        )
        response.tool_calls = valid
        # The opaque candidate still contains every raw function_call item.
        # Advancing it after dropping even one call would replay an unmatched
        # call without a corresponding tool output on the next request.
        response.provider_state = None
        if not valid and original_finish_reason in ("tool_calls", "function_call"):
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
        request_messages = await self.prepare_prompt(compaction.request_messages, messages)
        attempt_messages = (
            self._finalization_retry_messages(request_messages)
            if iteration > spec.max_iterations
            else self._budget_exhausted_finalization_messages(request_messages)
        )
        effort_override: str | None = None
        for attempt in range(2):
            request_state.recent_round_usages.append(None)
            try:
                response = await self._request_no_tools(
                    spec,
                    attempt_messages,
                    request_state=request_state,
                    transcript=messages,
                    reasoning_effort_override=effort_override,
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
                kind = LLMProvider.public_error_kind(response) if response.finish_reason == "error" else "unknown"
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
            if (
                attempt == 0
                and spec.finalize_on_max_iterations != "handoff"
                and response.finish_reason == "length"
                and _has_reasoning_pressure(
                    spec.runtime.generation.reasoning_effort,
                    response,
                    extract_reasoning(response.reasoning_content, response.thinking_blocks, response.content)[0],
                )
            ):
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
                continue
            return None, usage, _empty_final_kind(response)
        return None, usage, "unknown"

    async def _request_no_tools(
        self,
        spec: AgentRunSpec,
        messages: list[dict[str, Any]],
        *,
        request_state: ModelRequestState,
        transcript: list[dict[str, Any]] | None = None,
        reasoning_effort_override: str | None = None,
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
        _raise_if_cancelling()
        response = await self._invoke_model(spec, request_state, kwargs)
        _raise_if_cancelling()
        await self.context_governor.summarize_provider_compaction(
            request_state,
            response,
            current_request_boundary=(len(transcript) if transcript is not None else None),
        )
        _raise_if_cancelling()
        request_state.provider_compaction_applied |= response.provider_compaction_applied
        return response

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

    def _usage_or_estimate(
        self,
        spec: AgentRunSpec,
        messages: list[dict[str, Any]],
        response: LLMResponse,
        *,
        tool_definitions: list[dict[str, Any]] | None,
    ) -> LLMUsage:
        usage = response.usage
        if response.finish_reason == "error":
            if usage is None or usage.total_tokens == 0:
                usage = LLMUsage.empty_request()
        elif usage is None or usage.total_tokens == 0:
            usage = self._estimate_response_usage(
                spec,
                messages,
                response,
                tool_definitions=tool_definitions,
            )
        return usage.with_timing(
            generation_ms=response.generation_ms,
            ttft_ms=response.ttft_ms,
        )

    async def _record_request_usage(
        self,
        spec: AgentRunSpec,
        state: ModelRequestState,
        response: LLMResponse,
    ) -> LLMUsage:
        assert state.messages is not None
        if response.finish_reason != "error" and (
            response.usage is None or response.usage.total_tokens == 0
        ):
            usage = await self.prepare_prompt(
                self._usage_or_estimate, spec, state.messages, response,
                tool_definitions=state.tool_definitions,
            )
        else:
            usage = self._usage_or_estimate(
                spec, state.messages, response, tool_definitions=state.tool_definitions,
            )
        # A rewritten input or another model's count cannot bound the next request.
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
            # Replacing the checkpoint must retain every earlier round of this
            # run, including follow-ups consumed since the accepted input.
            batch_size = (
                0 if payload["phase"] == "model_input"
                else 1 + len(payload["completed_tool_results"])
            )
            await callback({
                **payload,
                "preceding_messages": messages[start:len(messages) - batch_size],
            })

    @staticmethod
    def _append_final_message(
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
            messages[-1] = AgentRunner._with_response_inputs(input_ids, build_assistant_message(content))
            return
        messages.append(AgentRunner._with_response_inputs(input_ids, build_assistant_message(content)))

    @staticmethod
    def _append_model_error_placeholder(messages: list[dict[str, Any]]) -> None:
        if messages and messages[-1].get("role") == "assistant" and not messages[-1].get("tool_calls"):
            return
        messages.append(build_assistant_message(_PERSISTED_MODEL_ERROR_PLACEHOLDER))
