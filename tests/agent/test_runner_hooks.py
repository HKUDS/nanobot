from __future__ import annotations

import asyncio
from copy import deepcopy
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from loguru import logger

from agent.runner_helpers import make_run_spec
from agent.session_helpers import make_agent_loop, mock_session_manager
from nanobot.agent.context import TranscriptInput
from nanobot.agent.hook import (
    AgentHook,
    AgentHookContext,
    AgentRunHookContext,
    AgentTurnHookContext,
    CompositeHook,
    SDKCaptureHook,
)
from nanobot.agent.hooks.file_edit_activity import FileEditActivityHook
from nanobot.agent.progress_hook import AgentProgressHook
from nanobot.agent.runner import AgentRunner
from nanobot.agent.tools.context import RequestContext
from nanobot.agent.turn_hooks import AgentTurnHookSpec, build_agent_turn_hook
from nanobot.config.schema import AgentDefaults
from nanobot.events import NO_EVENTS, EventSink, ModelRequestEvent
from nanobot.providers.base import LLMProvider, LLMResponse, LLMUsage, ToolCallRequest
from nanobot.utils.progress_events import output_events

_MAX_TOOL_RESULT_CHARS = AgentDefaults().max_tool_result_chars


def _make_tools(execute_return: str | None = None, definitions: list | None = None) -> MagicMock:
    tools = MagicMock()
    tools.get_definitions.return_value = [] if definitions is None else definitions
    if execute_return is not None:
        tools.execute = AsyncMock(return_value=execute_return)
    return tools


@pytest.mark.asyncio
async def test_runner_hook_lifecycle_ordering():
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


class _TurnRecordingHook(AgentHook):
    def __init__(self, events: list[str], label: str = "hook") -> None:
        super().__init__()
        self._events = events
        self._label = label

    async def before_iteration(self, context: AgentHookContext) -> None:
        self._events.append(f"{self._label}:{context.iteration}")


@pytest.mark.parametrize("ephemeral", [True, False])
@pytest.mark.parametrize("hosted", [True, False])
async def test_tool_log_privacy_preserves_user_visible_progress(ephemeral, hosted) -> None:
    secret = "synthetic-private-argument-测试"
    events: list[dict] = []

    async def on_progress(content, **kwargs):
        events.extend(kwargs.get("tool_events") or [])

    hook = build_agent_turn_hook(AgentTurnHookSpec(
        ephemeral=ephemeral, events=output_events(on_progress=on_progress),
    ))
    context = AgentHookContext(iteration=1, messages=[], tool_calls=[
        ToolCallRequest(id="private-call", name="web_search", arguments={"query": secret}),
    ])
    logs: list[str] = []
    sink = logger.add(lambda message: logs.append(str(message)), format="{message}")
    try:
        if hosted:
            await hook.on_provider_tool_event(context, {
                "phase": "start", "name": "web_search", "call_id": "private-call",
                "arguments": {"query": secret},
            })
        else:
            await hook.before_execute_tools(context)
            await hook.on_tool_execution_event(context)
    finally:
        logger.remove(sink)

    assert events[0]["arguments"] == {"query": secret}
    assert "web_search" in "\n".join(logs)
    assert (secret in "\n".join(logs)) is not ephemeral


def test_turn_hook_context_preserves_legacy_positional_arguments(tmp_path) -> None:
    context = AgentTurnHookContext(
        None,
        tmp_path,
        "sdk",
        "chat-a",
        "message-1",
        "sdk:chat-a",
        {"trusted": True},
        True,
    )

    assert context.metadata == {"trusted": True}
    assert context.ephemeral is True
    assert context.attributes == {}


@pytest.mark.asyncio
async def test_turn_hook_builder_ordering_factories_and_ephemeral_policy(tmp_path) -> None:
    events: list[str] = []
    hook = build_agent_turn_hook(AgentTurnHookSpec(
        registered_hooks=[_TurnRecordingHook(events, "registered")],
        turn_hooks=[_TurnRecordingHook(events, "turn")],
    ))
    await hook.before_iteration(AgentHookContext(iteration=2, messages=[]))
    assert events == ["registered:2", "turn:2"]

    events.clear()
    captured: list[AgentTurnHookContext] = []

    def factory(label: str):
        def _create(context: AgentTurnHookContext) -> AgentHook:
            captured.append(context)
            return _TurnRecordingHook(events, label)

        return _create

    hook = build_agent_turn_hook(AgentTurnHookSpec(
        channel="websocket",
        chat_id="chat-1",
        message_id="msg-1",
        session_key="websocket:chat-1",
        workspace=tmp_path,
        metadata={"source": "test"},
        attributes={"tenant": "acme"},
        registered_hook_factories=[factory("registered_factory")],
        registered_hooks=[_TurnRecordingHook(events, "registered")],
        turn_hook_factories=[factory("turn_factory")],
        turn_hooks=[_TurnRecordingHook(events, "turn")],
    ))
    await hook.before_iteration(AgentHookContext(iteration=2, messages=[]))
    assert events == ["registered_factory:2", "registered:2", "turn_factory:2", "turn:2"]
    assert [context.workspace for context in captured] == [tmp_path, tmp_path]
    assert [context.channel for context in captured] == ["websocket", "websocket"]
    assert [context.chat_id for context in captured] == ["chat-1", "chat-1"]
    assert [context.message_id for context in captured] == ["msg-1", "msg-1"]
    assert [context.session_key for context in captured] == ["websocket:chat-1", "websocket:chat-1"]
    assert [context.metadata for context in captured] == [{"source": "test"}, {"source": "test"}]
    assert [context.attributes for context in captured] == [{"tenant": "acme"}, {"tenant": "acme"}]

    eph_events: list[str] = []
    factory_calls: list[str] = []

    def eph_factory(context: AgentTurnHookContext) -> AgentHook:
        factory_calls.append(context.channel)
        return _TurnRecordingHook(eph_events, "factory")

    eph_hook = build_agent_turn_hook(AgentTurnHookSpec(
        registered_hook_factories=[eph_factory],
        registered_hooks=[_TurnRecordingHook(eph_events)],
        ephemeral=True,
    ))
    await eph_hook.before_iteration(AgentHookContext(iteration=1, messages=[]))
    assert eph_events == []
    assert factory_calls == []

    inc_hook = build_agent_turn_hook(AgentTurnHookSpec(
        registered_hooks=[_TurnRecordingHook(eph_events)],
        ephemeral=True,
        run_extra_hooks_for_ephemeral=True,
    ))
    await inc_hook.before_iteration(AgentHookContext(iteration=1, messages=[]))
    assert eph_events == ["hook:1"]


def _hook_ctx() -> AgentHookContext:
    return AgentHookContext(iteration=0, messages=[])


def _hook_run_ctx() -> AgentRunHookContext:
    return AgentRunHookContext(messages=[])


def _make_hook_loop(tmp_path, hooks=None, hook_factories=None):
    from nanobot.bus.queue import MessageBus

    bus = MessageBus()
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    provider.generation.max_tokens = 4096

    with patch("nanobot.agent.loop.Consolidator"):
        loop = make_agent_loop(
            context_builder=MagicMock(workspace=tmp_path),
            session_manager=mock_session_manager(),
            bus=bus,
            provider=provider,
            workspace=tmp_path,
            hooks=hooks,
            hook_factories=hook_factories,
        )
    return loop


@pytest.mark.asyncio
async def test_composite_async_fanout_and_error_isolation():
    assert await AgentHook().emit_reasoning("should not raise") is None

    iter_calls: list[str] = []

    class H1(AgentHook):
        async def before_iteration(self, context: AgentHookContext) -> None:
            iter_calls.append(f"A:{context.iteration}")

    class H2(AgentHook):
        async def before_iteration(self, context: AgentHookContext) -> None:
            iter_calls.append(f"B:{context.iteration}")

    await CompositeHook([H1(), H2()]).before_iteration(_hook_ctx())
    assert iter_calls == ["A:0", "B:0"]

    events: list[str] = []

    class RecordingHook(AgentHook):
        async def before_run(self, context: AgentRunHookContext) -> None:
            events.append("before_run")

        async def before_iteration(self, context: AgentHookContext) -> None:
            events.append("before_iteration")

        async def emit_reasoning(self, reasoning_content: str | None) -> None:
            events.append(f"emit_reasoning:{reasoning_content}")

        async def emit_reasoning_end(self) -> None:
            events.append("emit_reasoning_end")

        async def on_stream(self, context: AgentHookContext, delta: str) -> None:
            events.append(f"on_stream:{delta}")

        async def on_stream_end(self, context: AgentHookContext, *, resuming: bool) -> None:
            events.append(f"on_stream_end:{resuming}")

        async def before_execute_tools(self, context: AgentHookContext) -> None:
            events.append("before_execute_tools")

        async def before_execute_tool(self, context, tool_call, tool, params) -> None:
            events.append("before_execute_tool")

        async def after_execute_tool(self, context, tool_call, tool, params, result) -> None:
            events.append("after_execute_tool")

        async def on_execute_tool_error(self, context, tool_call, tool, params, error) -> None:
            events.append("on_execute_tool_error")

        async def after_iteration(self, context: AgentHookContext) -> None:
            events.append("after_iteration")

        async def after_run(self, context: AgentRunHookContext) -> None:
            events.append("after_run")

        async def on_error(self, context: AgentRunHookContext) -> None:
            events.append("on_error")

        async def on_finally(self, context: AgentRunHookContext) -> None:
            events.append("on_finally")

    hook = CompositeHook([RecordingHook(), RecordingHook()])
    ctx = _hook_ctx()
    run_ctx = _hook_run_ctx()

    await hook.before_run(run_ctx)
    await hook.before_iteration(ctx)
    await hook.emit_reasoning("thinking...")
    await hook.emit_reasoning_end()
    await hook.on_stream(ctx, "hi")
    await hook.on_stream_end(ctx, resuming=True)
    await hook.before_execute_tools(ctx)
    await hook.before_execute_tool(ctx, object(), object(), {})
    await hook.after_execute_tool(ctx, object(), object(), {}, "ok")
    await hook.on_execute_tool_error(ctx, object(), object(), {}, "err")
    await hook.after_iteration(ctx)
    await hook.after_run(run_ctx)
    await hook.on_error(run_ctx)
    await hook.on_finally(run_ctx)

    assert events == [
        "before_run", "before_run",
        "before_iteration", "before_iteration",
        "emit_reasoning:thinking...", "emit_reasoning:thinking...",
        "emit_reasoning_end", "emit_reasoning_end",
        "on_stream:hi", "on_stream:hi",
        "on_stream_end:True", "on_stream_end:True",
        "before_execute_tools", "before_execute_tools",
        "before_execute_tool", "before_execute_tool",
        "after_execute_tool", "after_execute_tool",
        "on_execute_tool_error", "on_execute_tool_error",
        "after_iteration", "after_iteration",
        "after_run", "after_run",
        "on_error", "on_error",
        "on_finally", "on_finally",
    ]

    iso_calls: list[str] = []

    class Bad(AgentHook):
        async def before_run(self, context):
            raise RuntimeError("err")

        async def before_iteration(self, context):
            raise RuntimeError("boom")

        async def emit_reasoning(self, reasoning_content):
            raise RuntimeError("err")

        async def emit_reasoning_end(self):
            raise RuntimeError("err")

        async def on_stream(self, context, delta):
            raise RuntimeError("stream-boom")

        async def on_stream_end(self, context, *, resuming):
            raise RuntimeError("err")

        async def before_execute_tools(self, context):
            raise RuntimeError("err")

        async def before_execute_tool(self, context, tool_call, tool, params):
            raise RuntimeError("err")

        async def after_execute_tool(self, context, tool_call, tool, params, result):
            raise RuntimeError("err")

        async def on_execute_tool_error(self, context, tool_call, tool, params, error):
            raise RuntimeError("err")

        async def after_iteration(self, context):
            raise RuntimeError("err")

        async def after_run(self, context):
            raise RuntimeError("err")

        async def on_error(self, context):
            raise RuntimeError("err")

        async def on_finally(self, context):
            raise RuntimeError("err")

    class Good(AgentHook):
        async def before_run(self, context):
            iso_calls.append("before_run")

        async def before_iteration(self, context):
            iso_calls.append("before_iteration")

        async def emit_reasoning(self, reasoning_content):
            iso_calls.append("emit_reasoning")

        async def emit_reasoning_end(self):
            iso_calls.append("emit_reasoning_end")

        async def on_stream(self, context, delta):
            iso_calls.append(f"on_stream:{delta}")

        async def on_stream_end(self, context, *, resuming):
            iso_calls.append("on_stream_end")

        async def before_execute_tools(self, context):
            iso_calls.append("before_execute_tools")

        async def before_execute_tool(self, context, tool_call, tool, params):
            iso_calls.append("before_execute_tool")

        async def after_execute_tool(self, context, tool_call, tool, params, result):
            iso_calls.append("after_execute_tool")

        async def on_execute_tool_error(self, context, tool_call, tool, params, error):
            iso_calls.append("on_execute_tool_error")

        async def after_iteration(self, context):
            iso_calls.append("after_iteration")

        async def after_run(self, context):
            iso_calls.append("after_run")

        async def on_error(self, context):
            iso_calls.append("on_error")

        async def on_finally(self, context):
            iso_calls.append("on_finally")

    iso_hook = CompositeHook([Bad(), Good()])
    await iso_hook.before_run(run_ctx)
    await iso_hook.before_iteration(ctx)
    await iso_hook.emit_reasoning("test")
    await iso_hook.emit_reasoning_end()
    await iso_hook.on_stream(ctx, "delta")
    await iso_hook.on_stream_end(ctx, resuming=False)
    await iso_hook.before_execute_tools(ctx)
    await iso_hook.before_execute_tool(ctx, object(), object(), {})
    await iso_hook.after_execute_tool(ctx, object(), object(), {}, "ok")
    await iso_hook.on_execute_tool_error(ctx, object(), object(), {}, "err")
    await iso_hook.after_iteration(ctx)
    await iso_hook.after_run(run_ctx)
    await iso_hook.on_error(run_ctx)
    await iso_hook.on_finally(run_ctx)
    assert iso_calls == [
        "before_run",
        "before_iteration",
        "emit_reasoning",
        "emit_reasoning_end",
        "on_stream:delta",
        "on_stream_end",
        "before_execute_tools",
        "before_execute_tool",
        "after_execute_tool",
        "on_execute_tool_error",
        "after_iteration",
        "after_run",
        "on_error",
        "on_finally",
    ]


@pytest.mark.asyncio
async def test_composite_finalize_streaming_run_hooks_and_nesting():
    assert CompositeHook([AgentHook()]).finalize_content(_hook_ctx(), None) is None

    steps: list[str] = []

    class UpperHook(AgentHook):
        def finalize_content(self, context, content):
            steps.append(f"H1:{content}")
            return content.upper()

    class ExclaimHook(AgentHook):
        def finalize_content(self, context, content):
            steps.append(f"H2:{content}")
            return content + "!"

    assert CompositeHook([UpperHook(), ExclaimHook()]).finalize_content(_hook_ctx(), "hi") == "HI!"
    assert steps == ["H1:hi", "H2:HI"]

    class NoStream(AgentHook):
        def wants_streaming(self):
            return False

    class YesStream(AgentHook):
        def wants_streaming(self):
            return True

    assert CompositeHook([NoStream(), YesStream(), NoStream()]).wants_streaming() is True
    assert CompositeHook([AgentHook(), AgentHook()]).wants_streaming() is False
    assert CompositeHook([]).wants_streaming() is False

    assert AgentHook().has_run_hooks() is False
    progress = AgentProgressHook()
    assert progress.has_run_hooks() is False
    assert SDKCaptureHook().has_run_hooks() is True
    assert FileEditActivityHook(events=NO_EVENTS, workspace=None).has_run_hooks() is True
    assert CompositeHook([AgentHook(), CompositeHook([progress])]).has_run_hooks() is False
    assert CompositeHook([progress, CompositeHook([SDKCaptureHook()])]).has_run_hooks() is True

    empty = CompositeHook([])
    assert empty.has_run_hooks() is False
    ctx = _hook_ctx()
    run_ctx = _hook_run_ctx()
    await empty.before_run(run_ctx)
    await empty.before_iteration(ctx)
    await empty.on_stream(ctx, "delta")
    await empty.on_stream_end(ctx, resuming=False)
    await empty.before_execute_tools(ctx)
    await empty.before_execute_tool(ctx, object(), object(), {})
    await empty.after_execute_tool(ctx, object(), object(), {}, None)
    await empty.on_execute_tool_error(ctx, object(), object(), {}, "err")
    await empty.after_iteration(ctx)
    await empty.after_run(run_ctx)
    await empty.on_error(run_ctx)
    await empty.on_finally(run_ctx)
    assert empty.finalize_content(ctx, "test") == "test"

    nested_calls: list[str] = []

    class LegacyHook(AgentHook):
        def __init__(self, label: str) -> None:
            self.label = label

        async def before_iteration(self, context: AgentHookContext) -> None:
            nested_calls.append(self.label)

    class Inner(AgentHook):
        async def before_iteration(self, context: AgentHookContext) -> None:
            nested_calls.append("inner")

    await CompositeHook([LegacyHook("legacy"), CompositeHook([Inner()])]).before_iteration(_hook_ctx())
    assert nested_calls == ["legacy", "inner"]


@pytest.mark.asyncio
async def test_agent_loop_extra_hooks_and_turn_factories(tmp_path):
    ws1 = tmp_path / "extra"
    ws1.mkdir()
    events: list[str] = []

    class LifecycleHook(AgentHook):
        async def before_run(self, context):
            events.append("before_run")

        async def before_iteration(self, context):
            events.append(f"before_iter:{context.iteration}")

        async def after_iteration(self, context):
            events.append(f"after_iter:{context.iteration}")

        async def after_run(self, context):
            events.append(f"after_run:{context.stop_reason}")

    loop = _make_hook_loop(ws1, hooks=[LifecycleHook()])
    loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
        return_value=LLMResponse(content="done", tool_calls=[], usage=None)
    )
    loop.tools.get_definitions = MagicMock(return_value=[])

    result = await loop._run_agent_loop(
        TranscriptInput(history=[{"role": "user", "content": "hi"}], current_message=None),
        runtime=loop.llm_runtime(),
    )
    assert result.final_content == "done"
    assert "before_run" in events
    assert "before_iter:0" in events
    assert "after_iter:0" in events
    assert "after_run:completed" in events

    ws2 = tmp_path / "factories"
    ws2.mkdir()
    captured: list[tuple[str, AgentTurnHookContext]] = []
    factory_events: list[str] = []

    class FactoryHook(AgentHook):
        def __init__(self, label: str) -> None:
            super().__init__()
            self._label = label

        async def before_iteration(self, context):
            factory_events.append(f"{self._label}:{context.iteration}")

    def factory(label: str):
        def _create(context: AgentTurnHookContext) -> AgentHook:
            captured.append((label, context))
            return FactoryHook(label)

        return _create

    f_loop = _make_hook_loop(ws2, hook_factories=[factory("registered")])
    f_loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
        return_value=LLMResponse(content="done", tool_calls=[], usage=None)
    )
    f_loop.tools.get_definitions = MagicMock(return_value=[])

    async def on_progress(*args, **kwargs):
        pass

    runtime = f_loop.llm_runtime()
    await f_loop._run_agent_loop(
        TranscriptInput(history=[{"role": "user", "content": "hi"}], current_message=None),
        runtime=runtime,
        events=output_events(on_progress=on_progress),
        request_context=RequestContext(
            channel="websocket",
            chat_id="chat-1",
            message_id="msg-1",
            session_key="websocket:chat-1",
            runtime=runtime,
            metadata={"source": "test"},
        ),
        hook_factories=[factory("turn")],
    )
    assert factory_events == ["registered:0", "turn:0"]
    assert [label for label, _ in captured] == ["registered", "turn"]
    assert captured[0][1].events is captured[1][1].events
    assert captured[0][1].events.publish is not None
    assert [context.workspace for _, context in captured] == [ws2, ws2]
    assert [context.channel for _, context in captured] == ["websocket", "websocket"]
    assert [context.chat_id for _, context in captured] == ["chat-1", "chat-1"]
    assert [context.message_id for _, context in captured] == ["msg-1", "msg-1"]
    assert [context.session_key for _, context in captured] == ["websocket:chat-1", "websocket:chat-1"]
    assert [context.metadata for _, context in captured] == [{"source": "test"}, {"source": "test"}]


@pytest.mark.asyncio
async def test_agent_loop_hook_error_isolation_propagation_and_default(tmp_path):
    ws1 = tmp_path / "isolated"
    ws1.mkdir()

    class BadHook(AgentHook):
        async def before_iteration(self, context):
            raise RuntimeError("I am broken")

    loop1 = _make_hook_loop(ws1, hooks=[BadHook()])
    loop1.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
        return_value=LLMResponse(content="still works", tool_calls=[], usage=None)
    )
    loop1.tools.get_definitions = MagicMock(return_value=[])
    res1 = await loop1._run_agent_loop(
        TranscriptInput(history=[{"role": "user", "content": "hi"}], current_message=None),
        runtime=loop1.llm_runtime(),
    )
    assert res1.final_content == "still works"

    ws2 = tmp_path / "propagate"
    ws2.mkdir()
    loop2 = _make_hook_loop(ws2, hooks=[AgentHook()])
    loop2.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="working",
        tool_calls=[ToolCallRequest(id="c1", name="list_dir", arguments={"path": "."})],
        usage=None,
    ))
    loop2.tools.get_definitions = MagicMock(return_value=[])
    loop2.tools.execute = AsyncMock(return_value="ok")

    async def bad_progress(*args, **kwargs):
        raise RuntimeError("progress failed")

    with pytest.raises(RuntimeError, match="progress failed"):
        await loop2._run_agent_loop(
            TranscriptInput(history=[], current_message=None),
            runtime=loop2.llm_runtime(),
            events=output_events(on_progress=bad_progress),
        )

    ws3 = tmp_path / "no_hooks"
    ws3.mkdir()
    loop3 = _make_hook_loop(ws3)
    loop3.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="working",
        tool_calls=[ToolCallRequest(id="c1", name="list_dir", arguments={"path": "."})],
    ))
    loop3.tools.get_definitions = MagicMock(return_value=[])
    loop3.tools.execute = AsyncMock(return_value="ok")
    loop3.settings_store.update(max_tool_iterations=2)

    res3 = await loop3._run_agent_loop(
        TranscriptInput(history=[], current_message=None),
        runtime=loop3.llm_runtime(),
    )
    assert res3.final_content == (
        "I reached the maximum number of tool call iterations (2) "
        "without completing the task. You can try breaking the task into smaller steps."
    )
    assert res3.tools_used == ["list_dir", "list_dir"]
