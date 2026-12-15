from __future__ import annotations

import asyncio
from copy import deepcopy
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.runner_helpers import make_run_spec
from nanobot.agent.hook import AgentHook, AgentHookContext, AgentRunHookContext, CompositeHook
from nanobot.agent.progress_hook import AgentProgressHook
from nanobot.agent.runner import AgentRunner
from nanobot.config.schema import AgentDefaults
from nanobot.events import EventSink, ModelRequestEvent
from nanobot.providers.base import LLMProvider, LLMResponse, LLMUsage, ToolCallRequest

_MAX_TOOL_RESULT_CHARS = AgentDefaults().max_tool_result_chars


def _make_tools(execute_return: str | None = None, definitions: list | None = None) -> MagicMock:
    tools = MagicMock()
    tools.get_definitions.return_value = [] if definitions is None else definitions
    if execute_return is not None:
        tools.execute = AsyncMock(return_value=execute_return)
    return tools


@pytest.mark.asyncio
async def test_runner_hook_lifecycle_ordering():
    # Per-iteration, tool, and finalize_content hook ordering across a tool round + final reply.
    provider = MagicMock(spec=LLMProvider)
    call_count = {"n": 0}
    events: list[tuple] = []

    async def chat_stream_with_retry(**kwargs):
        call_count["n"] += 1
        if call_count["n"] == 1:
            return LLMResponse(
                content="thinking",
                tool_calls=[ToolCallRequest(id="call_1", name="list_dir", arguments={"path": "."})],
            )
        return LLMResponse(content="done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_with_retry
    tools = _make_tools(execute_return="tool result")

    class RecordingHook(AgentHook):
        async def before_iteration(self, context: AgentHookContext) -> None:
            events.append(("before_iteration", context.iteration))

        async def before_execute_tools(self, context: AgentHookContext) -> None:
            events.append((
                "before_execute_tools",
                context.iteration,
                [tc.name for tc in context.tool_calls],
            ))

        async def before_execute_tool(self, context, tool_call, tool, params) -> None:
            events.append(("before_execute_tool", context.iteration, tool_call.name, params))

        async def after_execute_tool(self, context, tool_call, tool, params, result) -> None:
            events.append(("after_execute_tool", context.iteration, tool_call.name, result))

        async def after_iteration(self, context: AgentHookContext) -> None:
            events.append((
                "after_iteration",
                context.iteration,
                context.final_content,
                list(context.tool_results),
                list(context.tool_events),
                context.stop_reason,
            ))

        def finalize_content(self, context: AgentHookContext, content: str | None) -> str | None:
            events.append(("finalize_content", context.iteration, content))
            return content.upper() if content else content

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[],
        tools=tools,
        model="test-model",
        max_iterations=3,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=RecordingHook(),
    ))

    assert result.final_content == "DONE"
    assert events == [
        ("before_iteration", 0),
        ("before_execute_tools", 0, ["list_dir"]),
        ("before_execute_tool", 0, "list_dir", {"path": "."}),
        ("after_execute_tool", 0, "list_dir", "tool result"),
        (
            "after_iteration",
            0,
            None,
            ["tool result"],
            [{"name": "list_dir", "status": "ok", "detail": "tool result"}],
            None,
        ),
        ("before_iteration", 1),
        ("finalize_content", 1, "done"),
        ("after_iteration", 1, "DONE", [], [], "completed"),
    ]

    # Run-level hook ordering on success (before_run -> provider -> after_run -> on_finally).
    provider = MagicMock(spec=LLMProvider)
    run_events: list[tuple] = []

    async def chat_stream_run(**kwargs):
        run_events.append(("request_messages", list(kwargs["messages"])))
        return LLMResponse(
            content="done",
            tool_calls=[],
            usage=LLMUsage.reported(input_tokens=3, output_tokens=2),
        )

    provider.chat_stream_with_retry = chat_stream_run

    class RunHook(AgentHook):
        async def before_run(self, context: AgentRunHookContext) -> None:
            run_events.append(("before_run", list(context.messages), context.stop_reason))
            context.messages.append({"role": "user", "content": "hook-only"})

        async def after_run(self, context: AgentRunHookContext) -> None:
            run_events.append((
                "after_run",
                context.final_content,
                context.stop_reason,
                context.error,
                context.usage,
                [msg["role"] for msg in context.messages],
            ))

        async def on_error(self, context: AgentRunHookContext) -> None:
            run_events.append(("on_error", context.error))

        async def on_finally(self, context: AgentRunHookContext) -> None:
            run_events.append(("on_finally", context.stop_reason, context.exception))

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "hi"}],
        tools=_make_tools(),
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=RunHook(),
    ))

    assert result.final_content == "done"
    assert run_events == [
        ("before_run", [{"role": "user", "content": "hi"}], None),
        ("request_messages", [{"role": "user", "content": "hi"}]),
        (
            "after_run",
            "done",
            "completed",
            None,
            LLMUsage.reported(input_tokens=3, output_tokens=2),
            ["user", "assistant"],
        ),
        ("on_finally", "completed", None),
    ]


@pytest.mark.asyncio
async def test_runner_streaming_deltas_timing_and_length_recovery():
    # Basic streaming delivers deltas and a non-resuming end signal.
    provider = MagicMock(spec=LLMProvider)
    streamed: list[str] = []
    endings: list[bool] = []

    async def chat_stream_basic(*, on_content_delta, **kwargs):
        await on_content_delta("he")
        await on_content_delta("llo")
        return LLMResponse(content="hello", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_basic
    provider.chat_with_retry = AsyncMock()

    class BasicStreamingHook(AgentHook):
        def wants_streaming(self) -> bool:
            return True

        async def on_stream(self, context: AgentHookContext, delta: str) -> None:
            streamed.append(delta)

        async def on_stream_end(self, context: AgentHookContext, *, resuming: bool) -> None:
            endings.append(resuming)

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[],
        tools=_make_tools(),
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=BasicStreamingHook(),
    ))
    assert result.final_content == "hello"
    assert streamed == ["he", "llo"]
    assert endings == [False]
    provider.chat_with_retry.assert_not_awaited()

    # Streaming records TTFT and generation timing separately on result and ModelRequestEvent.
    provider = MagicMock(spec=LLMProvider)
    publish = AsyncMock()

    async def chat_stream_timed(*, on_content_delta, **kwargs):
        await on_content_delta("he")
        await on_content_delta("llo")
        return LLMResponse(
            content="hello",
            usage=LLMUsage.reported(input_tokens=100, output_tokens=12, cache_read_tokens=4),
        )

    provider.chat_stream_with_retry = chat_stream_timed
    provider.chat_with_retry = AsyncMock()

    class MinimalStreamingHook(AgentHook):
        def wants_streaming(self) -> bool:
            return True

    with patch("nanobot.agent.runner.time.perf_counter", side_effect=[10.0, 10.2, 10.4, 10.8]):
        result = await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=[],
            tools=_make_tools(),
            model="test-model",
            max_iterations=1,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            hook=MinimalStreamingHook(),
            events=EventSink(publish),
        ))
    assert result.usage is not None
    assert result.usage.generation_ms == 600
    assert result.usage.measured_output_tokens == 12
    assert result.usage.ttft_ms == 200
    assert result.usage.timed_requests == 1
    assert result.usage.cache_read_tokens == 4
    [completed] = [
        call.args[0]
        for call in publish.await_args_list
        if isinstance(call.args[0], ModelRequestEvent) and call.args[0].phase == "completed"
    ]
    assert completed.usage == result.usage
    assert completed.round_usages == tuple(result.round_usages)

    # Length recovery streams each continuation segment once and merges final content.
    provider = MagicMock(spec=LLMProvider)
    streamed_segments: list[str] = []
    segment_endings: list[bool] = []
    merge_next: list[bool] = []
    responses = iter([
        LLMResponse(content="first ", finish_reason="length"),
        LLMResponse(content="second", finish_reason="stop"),
    ])

    async def chat_stream_recovery(*, on_content_delta, **kwargs):
        response = next(responses)
        await on_content_delta(response.content or "")
        return response

    provider.chat_stream_with_retry = chat_stream_recovery
    provider.chat_with_retry = AsyncMock()

    class RecoveryStreamingHook(AgentHook):
        def wants_streaming(self) -> bool:
            return True

        async def on_stream(self, context: AgentHookContext, delta: str) -> None:
            streamed_segments.append(delta)

        async def on_stream_end(self, context: AgentHookContext, *, resuming: bool) -> None:
            segment_endings.append(resuming)
            merge_next.append(context.stream_continues_current_message)

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "give a long answer"}],
        tools=_make_tools(),
        model="test-model",
        max_iterations=3,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=RecoveryStreamingHook(),
    ))
    assert result.final_content == "first second"
    assert streamed_segments == ["first ", "second"]
    assert segment_endings == [True, False]
    assert merge_next == [True, False]
    provider.chat_with_retry.assert_not_awaited()


@pytest.mark.asyncio
async def test_runner_reports_and_estimates_usage_for_hooks(monkeypatch):
    # Reported usage including cache_read_tokens is forwarded to after_iteration hook context.
    provider = MagicMock(spec=LLMProvider)
    captured_usage: list[LLMUsage] = []

    class UsageHook(AgentHook):
        async def after_iteration(self, context: AgentHookContext) -> None:
            assert context.usage is not None
            captured_usage.append(context.usage)

    async def chat_stream_reported(**kwargs):
        return LLMResponse(
            content="done",
            tool_calls=[],
            usage=LLMUsage.reported(input_tokens=200, output_tokens=20, cache_read_tokens=150),
        )

    provider.chat_stream_with_retry = chat_stream_reported
    await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[],
        tools=_make_tools(),
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=UsageHook(),
    ))
    assert len(captured_usage) == 1
    assert captured_usage[0].cache_read_tokens == 150
    assert captured_usage[0].reported_tokens == 220

    # Estimated usage is computed and forwarded when the provider omits usage.
    provider = MagicMock(spec=LLMProvider)
    captured_usage.clear()

    async def chat_stream_omitted(**kwargs):
        return LLMResponse(content="done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_omitted
    tools = _make_tools(definitions=[{"type": "function", "function": {"name": "lookup"}}])
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.agent.runner.estimate_prompt_tokens_chain",
            lambda provider, model, messages, tools: (123, "test"),
        )
        mp.setattr("nanobot.agent.runner.estimate_message_tokens", lambda message: 7)
        result = await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=[{"role": "user", "content": "hi"}],
            tools=tools,
            model="test-model",
            max_iterations=1,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            hook=UsageHook(),
        ))
    assert result.usage == LLMUsage.estimated(input_tokens=123, output_tokens=7)
    assert captured_usage[0].estimated_tokens == 130


@pytest.mark.asyncio
async def test_runner_run_context_snapshot_isolation_and_elision():
    # Direct and CompositeHook run callbacks receive detached snapshots.
    class MutatingRunHook(AgentHook):
        async def before_run(self, context: AgentRunHookContext) -> None:
            context.messages[0]["content"] = "mutated-before"

        async def after_run(self, context: AgentRunHookContext) -> None:
            context.messages[0]["content"] = "mutated-after"
            context.tool_events[0]["status"] = "mutated"
            context.tools_used.append("mutated")

        async def on_finally(self, context: AgentRunHookContext) -> None:
            context.messages[0]["content"] = "mutated-finally"

    for composite in (False, True):
        provider = MagicMock(spec=LLMProvider)
        call_count = {"n": 0}
        request_messages: list[list[dict]] = []

        async def chat_stream_with_retry(**kwargs):
            call_count["n"] += 1
            request_messages.append([dict(msg) for msg in kwargs["messages"]])
            if call_count["n"] == 1:
                return LLMResponse(
                    content="thinking",
                    tool_calls=[ToolCallRequest(id="call_1", name="list_dir", arguments={"path": "."})],
                )
            return LLMResponse(content="done", tool_calls=[], usage=None)

        provider.chat_stream_with_retry = chat_stream_with_retry
        hook = MutatingRunHook()
        result = await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=[{"role": "user", "content": "hi"}],
            tools=_make_tools(execute_return="tool result"),
            model="test-model",
            max_iterations=2,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            hook=CompositeHook([hook]) if composite else hook,
        ))
        assert request_messages[0][0]["content"] == "hi", f"composite={composite}"
        assert result.messages[0]["content"] == "hi", f"composite={composite}"
        assert result.tools_used == ["list_dir"], f"composite={composite}"
        assert result.tool_events == [
            {"name": "list_dir", "status": "ok", "detail": "tool result"}
        ], f"composite={composite}"

    # CompositeHook subclass overriding a run callback still triggers snapshot creation.
    provider = MagicMock(spec=LLMProvider)
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
    snapshots: list[list[dict]] = []

    class CaptureCompositeHook(CompositeHook):
        async def after_run(self, context: AgentRunHookContext) -> None:
            snapshots.append([dict(message) for message in context.messages])
            context.messages[0]["content"] = "hook-only"

    subclass_hook = CaptureCompositeHook([AgentProgressHook()])
    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "hi"}],
        tools=_make_tools(),
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=subclass_hook,
    ))
    assert subclass_hook.has_run_hooks() is True
    assert snapshots == [result.messages]
    assert result.messages[0]["content"] == "hi"
    assert result.final_content == "done"

    # Hooks without run-level consumers skip deepcopy snapshots on error and cancellation.
    for outcome in ("error", "cancelled"):
        error = RuntimeError("provider exploded") if outcome == "error" else asyncio.CancelledError()
        provider = MagicMock(spec=LLMProvider)
        provider.chat_stream_with_retry = AsyncMock(side_effect=error)

        with patch("nanobot.agent.runner.deepcopy", wraps=deepcopy) as copy_state:
            with pytest.raises(type(error)):
                await AgentRunner().run(make_run_spec(
                    provider,
                    initial_messages=[{"role": "user", "content": "hi"}],
                    tools=_make_tools(),
                    model="test-model",
                    max_iterations=1,
                    max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
                    hook=AgentProgressHook(),
                ))
        provider.chat_stream_with_retry.assert_awaited_once()
        assert copy_state.call_count == 0, f"outcome={outcome}"


@pytest.mark.asyncio
async def test_runner_error_cancellation_and_finally_hook_semantics():
    # Model finish_reason="error" triggers on_error, after_run, and on_finally.
    provider = MagicMock(spec=LLMProvider)
    events: list[tuple] = []

    async def chat_stream_model_error(**kwargs):
        return LLMResponse(content="model failed", finish_reason="error", tool_calls=[])

    provider.chat_stream_with_retry = chat_stream_model_error

    class ErrorHook(AgentHook):
        async def before_run(self, context: AgentRunHookContext) -> None:
            events.append(("before_run", context.stop_reason))

        async def on_error(self, context: AgentRunHookContext) -> None:
            events.append(("on_error", context.stop_reason, context.error, context.exception))

        async def after_run(self, context: AgentRunHookContext) -> None:
            events.append(("after_run", context.stop_reason, context.error))

        async def on_finally(self, context: AgentRunHookContext) -> None:
            events.append(("on_finally", context.stop_reason, context.error))

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[],
        tools=_make_tools(),
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=ErrorHook(),
    ))
    assert result.stop_reason == "error"
    assert result.error == "model failed"
    assert events == [
        ("before_run", None),
        ("on_error", "error", "model failed", None),
        ("after_run", "error", "model failed"),
        ("on_finally", "error", "model failed"),
    ]

    # Unhandled exception triggers on_error and on_finally (not after_run) and re-raises.
    provider = MagicMock(spec=LLMProvider)
    exc_events: list[tuple] = []

    async def chat_stream_raises(**kwargs):
        raise RuntimeError("provider exploded")

    provider.chat_stream_with_retry = chat_stream_raises

    class ExceptionHook(AgentHook):
        async def before_run(self, context: AgentRunHookContext) -> None:
            exc_events.append(("before_run", list(context.messages)))

        async def on_error(self, context: AgentRunHookContext) -> None:
            exc_events.append((
                "on_error",
                context.stop_reason,
                context.error,
                type(context.exception).__name__ if context.exception else None,
            ))

        async def after_run(self, context: AgentRunHookContext) -> None:
            exc_events.append(("after_run", context.stop_reason))

        async def on_finally(self, context: AgentRunHookContext) -> None:
            exc_events.append(("on_finally", context.stop_reason))

    with pytest.raises(RuntimeError, match="provider exploded"):
        await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=[{"role": "user", "content": "hi"}],
            tools=_make_tools(),
            model="test-model",
            max_iterations=1,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            hook=ExceptionHook(),
        ))
    assert exc_events == [
        ("before_run", [{"role": "user", "content": "hi"}]),
        ("on_error", "error", "Error: RuntimeError: provider exploded", "RuntimeError"),
        ("on_finally", "error"),
    ]

    # Cancellation invokes on_finally with stop_reason="cancelled" and skips on_error/after_run.
    provider = MagicMock(spec=LLMProvider)
    cancel_events: list[tuple] = []

    async def chat_stream_cancelled(**kwargs):
        raise asyncio.CancelledError()

    provider.chat_stream_with_retry = chat_stream_cancelled

    class CancellationHook(AgentHook):
        async def before_run(self, context: AgentRunHookContext) -> None:
            cancel_events.append(("before_run", context.stop_reason))

        async def on_error(self, context: AgentRunHookContext) -> None:
            cancel_events.append(("on_error", context.stop_reason, context.error))

        async def after_run(self, context: AgentRunHookContext) -> None:
            cancel_events.append(("after_run", context.stop_reason))

        async def on_finally(self, context: AgentRunHookContext) -> None:
            cancel_events.append((
                "on_finally",
                context.stop_reason,
                context.error,
                type(context.exception).__name__ if context.exception else None,
            ))

    with pytest.raises(asyncio.CancelledError):
        await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=[{"role": "user", "content": "hi"}],
            tools=_make_tools(),
            model="test-model",
            max_iterations=1,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
            hook=CancellationHook(),
        ))
    assert cancel_events == [
        ("before_run", None),
        ("on_finally", "cancelled", None, "CancelledError"),
    ]

    # Failing on_finally preserves both original runtime exceptions and CancelledError.
    class BadFinallyHook(AgentHook):
        async def on_finally(self, context: AgentRunHookContext) -> None:
            raise RuntimeError("finally exploded")

    for raised, expected_match in (
        (RuntimeError("provider exploded"), "provider exploded"),
        (asyncio.CancelledError(), None),
    ):
        provider = MagicMock(spec=LLMProvider)
        provider.chat_stream_with_retry = AsyncMock(side_effect=raised)
        with pytest.raises(type(raised), match=expected_match):
            await AgentRunner().run(make_run_spec(
                provider,
                initial_messages=[{"role": "user", "content": "hi"}],
                tools=_make_tools(),
                model="test-model",
                max_iterations=1,
                max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
                hook=BadFinallyHook(),
            ))
