from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

import pytest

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
from nanobot.agent.tools.context import RequestContext
from nanobot.events import NO_EVENTS
from nanobot.utils.progress_events import output_events


def _ctx() -> AgentHookContext:
    return AgentHookContext(iteration=0, messages=[])


def _run_ctx() -> AgentRunHookContext:
    return AgentRunHookContext(messages=[])


def _make_loop(tmp_path, hooks=None, hook_factories=None):
    from nanobot.bus.queue import MessageBus

    bus = MessageBus()
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    provider.generation.max_tokens = 4096

    with patch("nanobot.agent.loop.SubagentManager") as mock_sub_mgr, \
         patch("nanobot.agent.loop.Consolidator"):
        mock_sub_mgr.return_value.cancel_by_session = AsyncMock(return_value=0)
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
    # 1. Base hook emit_reasoning is a no-op
    assert await AgentHook().emit_reasoning("should not raise") is None

    # 2. Composite fans out before_iteration in order with context
    iter_calls: list[str] = []

    class H1(AgentHook):
        async def before_iteration(self, context: AgentHookContext) -> None:
            iter_calls.append(f"A:{context.iteration}")

    class H2(AgentHook):
        async def before_iteration(self, context: AgentHookContext) -> None:
            iter_calls.append(f"B:{context.iteration}")

    await CompositeHook([H1(), H2()]).before_iteration(_ctx())
    assert iter_calls == ["A:0", "B:0"]

    # 3. Composite fans out all async hook methods across multiple hooks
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
    ctx = _ctx()
    run_ctx = _run_ctx()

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

    # 4. Composite isolates errors across all async hook methods so subsequent hooks still run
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
    # 1. finalize_content passthrough for None and chaining order
    assert CompositeHook([AgentHook()]).finalize_content(_ctx(), None) is None

    steps: list[str] = []

    class UpperHook(AgentHook):
        def finalize_content(self, context, content):
            steps.append(f"H1:{content}")
            return content.upper()

    class ExclaimHook(AgentHook):
        def finalize_content(self, context, content):
            steps.append(f"H2:{content}")
            return content + "!"

    assert CompositeHook([UpperHook(), ExclaimHook()]).finalize_content(_ctx(), "hi") == "HI!"
    assert steps == ["H1:hi", "H2:HI"]

    # 2. wants_streaming (any true, all false, empty)
    class NoStream(AgentHook):
        def wants_streaming(self):
            return False

    class YesStream(AgentHook):
        def wants_streaming(self):
            return True

    assert CompositeHook([NoStream(), YesStream(), NoStream()]).wants_streaming() is True
    assert CompositeHook([AgentHook(), AgentHook()]).wants_streaming() is False
    assert CompositeHook([]).wants_streaming() is False

    # 3. has_run_hooks detection on builtins and nested composites
    assert AgentHook().has_run_hooks() is False
    progress = AgentProgressHook()
    assert progress.has_run_hooks() is False
    assert SDKCaptureHook().has_run_hooks() is True
    assert FileEditActivityHook(events=NO_EVENTS, workspace=None).has_run_hooks() is True
    assert CompositeHook([AgentHook(), CompositeHook([progress])]).has_run_hooks() is False
    assert CompositeHook([progress, CompositeHook([SDKCaptureHook()])]).has_run_hooks() is True

    # 4. Empty composite is a safe no-op for all methods
    empty = CompositeHook([])
    assert empty.has_run_hooks() is False
    ctx = _ctx()
    run_ctx = _run_ctx()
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

    # 5. Legacy hook without super().__init__ and nested CompositeHook wrapping
    nested_calls: list[str] = []

    class LegacyHook(AgentHook):
        def __init__(self, label: str) -> None:
            self.label = label

        async def before_iteration(self, context: AgentHookContext) -> None:
            nested_calls.append(self.label)

    class Inner(AgentHook):
        async def before_iteration(self, context: AgentHookContext) -> None:
            nested_calls.append("inner")

    await CompositeHook([LegacyHook("legacy"), CompositeHook([Inner()])]).before_iteration(_ctx())
    assert nested_calls == ["legacy", "inner"]


@pytest.mark.asyncio
async def test_agent_loop_extra_hooks_and_turn_factories(tmp_path):
    from nanobot.providers.base import LLMResponse

    # 1. Extra hook receives run and iteration lifecycle calls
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

    loop = _make_loop(ws1, hooks=[LifecycleHook()])
    loop.provider.chat_stream_with_retry = AsyncMock(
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

    # 2. Registered and per-turn hook factories receive full AgentTurnHookContext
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

    f_loop = _make_loop(ws2, hook_factories=[factory("registered")])
    f_loop.provider.chat_stream_with_retry = AsyncMock(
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
    from nanobot.providers.base import LLMResponse, ToolCallRequest

    # 1. Broken extra hook is isolated so turn completes
    ws1 = tmp_path / "isolated"
    ws1.mkdir()

    class BadHook(AgentHook):
        async def before_iteration(self, context):
            raise RuntimeError("I am broken")

    loop1 = _make_loop(ws1, hooks=[BadHook()])
    loop1.provider.chat_stream_with_retry = AsyncMock(
        return_value=LLMResponse(content="still works", tool_calls=[], usage=None)
    )
    loop1.tools.get_definitions = MagicMock(return_value=[])
    res1 = await loop1._run_agent_loop(
        TranscriptInput(history=[{"role": "user", "content": "hi"}], current_message=None),
        runtime=loop1.llm_runtime(),
    )
    assert res1.final_content == "still works"

    # 2. Extra hooks do not swallow loop progress hook errors
    ws2 = tmp_path / "propagate"
    ws2.mkdir()
    loop2 = _make_loop(ws2, hooks=[AgentHook()])
    loop2.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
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

    # 3. No hooks backward compatibility with max_tool_iterations
    ws3 = tmp_path / "no_hooks"
    ws3.mkdir()
    loop3 = _make_loop(ws3)
    loop3.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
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
