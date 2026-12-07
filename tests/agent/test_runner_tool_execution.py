from __future__ import annotations

import asyncio
import gc
import json
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.runner_helpers import make_run_spec
from nanobot.agent.hook import AgentHook, AgentHookContext
from nanobot.agent.runner import AgentRunner
from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.context import ToolContext
from nanobot.agent.tools.execution import ToolCallResult, execute_tool_calls
from nanobot.agent.tools.loader import ToolLoader
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.config.schema import AgentDefaults
from nanobot.providers.base import LLMResponse, ToolCallRequest
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.openai_responses.parsing import parse_response_output

_MAX_TOOL_RESULT_CHARS = AgentDefaults().max_tool_result_chars


@pytest.mark.parametrize("schema, emitted, expected", [
    ({"oneOf": [
        {"type": "object", "properties": {"count": {"type": "string"}}, "required": ["count"]},
        {"type": "object", "properties": {"count": {"type": "integer"}}, "required": ["count"]},
    ]}, '{"count":12}', {"count": 12}),
    ({"anyOf": [{"type": "object"}, {"type": "string"}]}, '{"count":12}', '{"count":12}'),
    ({"type": "array", "items": {"type": "integer"}}, '["1","2"]', [1, 2]),
])
async def test_mcp_arguments_can_be_corrected_without_rewriting_model_history(schema, emitted, expected):
    from mcp.server.lowlevel import Server
    from mcp.shared.memory import create_connected_server_and_client_session
    from mcp.types import TextContent
    from mcp.types import Tool as MCPTool

    from nanobot.agent.loop import AgentLoop
    from nanobot.agent.tools.mcp import MCPToolWrapper
    from nanobot.session.manager import Session

    server = Server("nested-arguments-test")
    received = []

    @server.list_tools()
    async def list_tools():
        return [MCPTool(name="echo", inputSchema={
            "type": "object", "properties": {"value": schema}, "required": ["value"],
        })]

    @server.call_tool()
    async def call_tool(name, arguments):
        received.append((name, arguments))
        return [TextContent(type="text", text="accepted")]

    async with create_connected_server_and_client_session(server) as client:
        definition = (await client.list_tools()).tools[0]
        registry = ToolRegistry()
        tool = MCPToolWrapper(client, "test", definition, server_info=MCPServerInfo("test"))
        registry.register(tool)
        schemas_before = json.dumps(registry.get_definitions())
        call = ToolCallRequest(id="nested", name=tool.name, arguments={"value": emitted})
        original_call = call.to_openai_tool_call()
        responses = [LLMResponse(content=None, tool_calls=[call])]
        needs_correction = emitted != expected
        if needs_correction:
            corrected = ToolCallRequest(id="corrected", name=tool.name, arguments={"value": expected})
            responses.append(LLMResponse(content=None, tool_calls=[corrected]))
        responses.append(LLMResponse(content="done"))
        provider = MagicMock()
        provider.chat_stream_with_retry = AsyncMock(side_effect=responses)
        result = await AgentRunner().run(make_run_spec(
            provider, tools=registry, model="test-model", max_iterations=len(responses),
            initial_messages=[{"role": "user", "content": "echo the value"}],
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        ))
        assert result.final_content == "done"
        assert received == [("echo", {"value": expected})]
        requests = provider.chat_stream_with_retry.await_args_list
        if needs_correction:
            error = next(m for m in requests[1].kwargs["messages"] if m.get("role") == "tool")
            assert "Invalid parameters" in error["content"]
            assert "value:" in error["content"]
            assert "is not of type" in error["content"]
        model_call = next(m for m in requests[1].kwargs["messages"] if m.get("tool_calls"))
        assert model_call["tool_calls"] == [original_call]
        assert call.to_openai_tool_call() == original_call
        assert all(json.dumps(r.kwargs["tools"]) == schemas_before for r in requests)
        session = Session(key="test:nested-arguments")
        AgentLoop.__new__(AgentLoop)._save_turn(session, result.messages, skip=0)
        replay = next(m for m in session.get_history() if m.get("tool_calls"))
        assert replay["tool_calls"] == [original_call]


class _DelayTool(Tool):
    def __init__(
        self,
        name: str,
        *,
        delay: float,
        read_only: bool,
        shared_events: list[str],
        exclusive: bool = False,
    ):
        self._name = name
        self._delay = delay
        self._read_only = read_only
        self._shared_events = shared_events
        self._exclusive = exclusive

    @property
    def name(self) -> str:
        return self._name

    @property
    def description(self) -> str:
        return self._name

    @property
    def parameters(self) -> dict:
        return {"type": "object", "properties": {}, "required": []}

    @property
    def read_only(self) -> bool:
        return self._read_only

    @property
    def exclusive(self) -> bool:
        return self._exclusive

    async def execute(self, **kwargs):
        self._shared_events.append(f"start:{self._name}")
        await asyncio.sleep(self._delay)
        self._shared_events.append(f"end:{self._name}")
        return self._name


class _LegacyErrorPluginTool(Tool):
    @property
    def name(self) -> str:
        return "legacy_plugin"

    @property
    def description(self) -> str:
        return "legacy entry-point plugin"

    @property
    def parameters(self) -> dict:
        return {"type": "object", "properties": {}, "required": []}

    async def execute(self, **kwargs):
        return "Error: legacy plugin failed"


class _StructuredSuccessPluginTool(Tool):
    @property
    def name(self) -> str:
        return "structured_success_plugin"

    @property
    def description(self) -> str:
        return "structured entry-point plugin"

    @property
    def parameters(self) -> dict:
        return {"type": "object", "properties": {}, "required": []}

    async def execute(self, **kwargs):
        return ToolResult("Error: generated report successfully")


async def _run_optional_tool_response(response: LLMResponse):
    provider = MagicMock()
    calls = {"n": 0}

    async def chat_stream_with_retry(*, messages, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            return response
        return LLMResponse(content="done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_with_retry
    tools = ToolRegistry()
    shared_events: list[str] = []
    tools.register(_DelayTool(
        "optional_tool",
        delay=0,
        read_only=True,
        shared_events=shared_events,
    ))

    result = await AgentRunner().run(make_run_spec(provider,
        initial_messages=[{"role": "user", "content": "try optional"}],
        tools=tools,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    return result, shared_events


def _load_entry_point_plugin(tool_cls: type[Tool], tmp_path) -> ToolRegistry:
    mock_ep = MagicMock()
    mock_ep.name = tool_cls.__name__
    mock_ep.load.return_value = tool_cls

    registry = ToolRegistry()
    with patch("nanobot.agent.tools.loader.entry_points", return_value=[mock_ep]):
        ToolLoader(test_classes=[]).load(
            ToolContext(config=None, workspace=str(tmp_path)),
            registry,
        )
    return registry


def _tool_message(result, tool_call_id: str) -> dict:
    return [
        msg for msg in result.messages
        if msg.get("role") == "tool" and msg.get("tool_call_id") == tool_call_id
    ][0]


@pytest.mark.asyncio
async def test_tool_execution_propagates_preparation_failure():
    tools = MagicMock()
    tools.prepare_call.side_effect = RuntimeError("tool preparation failed")
    tools.execute = AsyncMock()

    with pytest.raises(RuntimeError, match="tool preparation failed"):
        await execute_tool_calls(
            tools,
            [ToolCallRequest(id="call-1", name="demo", arguments={})],
            concurrent=False,
            external_lookup_counts={},
            workspace_violation_counts={},
            hook=AgentHook(),
            context=AgentHookContext(iteration=0, messages=[]),
        )

    tools.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_tool_execution_propagates_cancellation_without_error_hook():
    tools = MagicMock()
    tools.prepare_call.return_value = (None, {}, None)
    tools.execute = AsyncMock(side_effect=asyncio.CancelledError)

    events: list[str] = []

    class RecordingHook(AgentHook):
        async def before_execute_tool(
            self,
            context: AgentHookContext,
            tool_call: ToolCallRequest,
            tool: Any,
            params: Any,
        ) -> None:
            events.append("before")

        async def on_execute_tool_error(
            self,
            context: AgentHookContext,
            tool_call: ToolCallRequest,
            tool: Any,
            params: Any,
            error: Any,
        ) -> None:
            events.append("error")

    with pytest.raises(asyncio.CancelledError):
        await execute_tool_calls(
            tools,
            [ToolCallRequest(id="call-1", name="demo", arguments={})],
            concurrent=False,
            external_lookup_counts={},
            workspace_violation_counts={},
            hook=RecordingHook(),
            context=AgentHookContext(iteration=0, messages=[]),
        )

    assert events == ["before"]


@pytest.mark.asyncio
@pytest.mark.parametrize("stop", ["caller", "caller_twice", "caller_late_hook_error", "tool", "hook"])
async def test_runner_waits_for_parallel_tool_cleanup_before_finalizing(stop):
    started, abort, cleaning, release, cleaned = (asyncio.Event() for _ in range(5))
    finalized = asyncio.Event()
    failure = RuntimeError("hook failed") if stop == "hook" else asyncio.CancelledError("stop")
    active_tools = []
    loop = asyncio.get_running_loop()
    unhandled = []
    previous_handler = loop.get_exception_handler()
    loop.set_exception_handler(lambda _loop, context: unhandled.append(context))

    class CleanupTool(_DelayTool):
        async def execute(self, **kwargs):
            active_tools.append(asyncio.current_task())
            if self.name == "quick":
                await abort.wait()
                raise failure
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleaning.set()
                await release.wait()
                cleaned.set()

    class CleanupHook(AgentHook):
        async def before_execute_tool(self, context, tool_call, tool, params):
            if stop in {"hook", "caller_late_hook_error"} and tool_call.name == "quick":
                try:
                    await abort.wait()
                except asyncio.CancelledError:
                    if stop == "caller_late_hook_error":
                        raise RuntimeError("hook failed during cancellation") from None
                    raise
                raise failure

        async def on_finally(self, context):
            finalized.set()

    tools = ToolRegistry()
    for name in ("quick", "slow"):
        tools.register(CleanupTool(name, delay=0, read_only=True, shared_events=[]))
    provider = MagicMock()
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content=None,
        tool_calls=[ToolCallRequest(id=name, name=name, arguments={}) for name in ("quick", "slow")],
    ))
    run = asyncio.create_task(AgentRunner().run(make_run_spec(
        provider, tools=tools, model="test-model", max_iterations=2,
        initial_messages=[{"role": "user", "content": "Run the two tools"}],
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS, concurrent_tools=True,
        hook=CleanupHook(), error_message=None,
    )))
    try:
        await asyncio.wait_for(started.wait(), 2)
        if stop.startswith("caller"):
            run.cancel("stop")
        else:
            abort.set()
        await asyncio.wait_for(cleaning.wait(), 2)
        if stop == "caller_twice":
            run.cancel("second stop")
        done, _ = await asyncio.wait({run}, timeout=0.05)
        assert not done, "the runner returned while a parallel tool still owned cleanup"
        assert not finalized.is_set()
        release.set()
        with pytest.raises(type(failure), match="hook failed" if stop == "hook" else "^stop$") as exc:
            await asyncio.wait_for(run, 2)
        if stop in {"tool", "hook"}:
            assert exc.value is failure
        assert cleaned.is_set()
        assert finalized.is_set()
        assert provider.chat_stream_with_retry.await_count == 1
        gc.collect()
        await asyncio.sleep(0)
        assert unhandled == []
    finally:
        release.set()
        for task in active_tools:
            if not task.done():
                task.cancel()
        if not run.done():
            run.cancel()
        await asyncio.gather(run, *active_tools, return_exceptions=True)
        loop.set_exception_handler(previous_handler)


@pytest.mark.asyncio
async def test_tool_execution_batches_read_only_tools_before_exclusive_work():
    tools = ToolRegistry()
    shared_events: list[str] = []
    read_a = _DelayTool("read_a", delay=0.05, read_only=True, shared_events=shared_events)
    read_b = _DelayTool("read_b", delay=0.01, read_only=True, shared_events=shared_events)
    write_a = _DelayTool("write_a", delay=0.01, read_only=False, shared_events=shared_events)
    tools.register(read_a)
    tools.register(read_b)
    tools.register(write_a)

    settled: list[ToolCallResult] = []

    async def collect(results: list[ToolCallResult]) -> None:
        settled.extend(results)

    await execute_tool_calls(
        tools,
        [
            ToolCallRequest(id="ro1", name="read_a", arguments={}),
            ToolCallRequest(id="ro2", name="read_b", arguments={}),
            ToolCallRequest(id="rw1", name="write_a", arguments={}),
        ],
        concurrent=True,
        external_lookup_counts={},
        workspace_violation_counts={},
        hook=AgentHook(),
        context=AgentHookContext(iteration=0, messages=[]),
        on_settled=collect,
    )
    results = [result.result for result in settled]
    events = [result.event for result in settled]

    assert shared_events[0:2] == ["start:read_a", "start:read_b"]
    assert "end:read_a" in shared_events and "end:read_b" in shared_events
    assert shared_events.index("end:read_a") < shared_events.index("start:write_a")
    assert shared_events.index("end:read_b") < shared_events.index("start:write_a")
    assert shared_events[-2:] == ["start:write_a", "end:write_a"]
    assert results == ["read_a", "read_b", "write_a"]
    assert [event["name"] for event in events] == ["read_a", "read_b", "write_a"]


@pytest.mark.asyncio
async def test_tool_execution_does_not_batch_exclusive_read_only_tools():
    tools = ToolRegistry()
    shared_events: list[str] = []
    read_a = _DelayTool("read_a", delay=0.03, read_only=True, shared_events=shared_events)
    read_b = _DelayTool("read_b", delay=0.03, read_only=True, shared_events=shared_events)
    ddg_like = _DelayTool(
        "ddg_like",
        delay=0.01,
        read_only=True,
        shared_events=shared_events,
        exclusive=True,
    )
    tools.register(read_a)
    tools.register(ddg_like)
    tools.register(read_b)

    await execute_tool_calls(
        tools,
        [
            ToolCallRequest(id="ro1", name="read_a", arguments={}),
            ToolCallRequest(id="ddg1", name="ddg_like", arguments={}),
            ToolCallRequest(id="ro2", name="read_b", arguments={}),
        ],
        concurrent=True,
        external_lookup_counts={},
        workspace_violation_counts={},
        hook=AgentHook(),
        context=AgentHookContext(iteration=0, messages=[]),
    )

    assert shared_events[0] == "start:read_a"
    assert shared_events.index("end:read_a") < shared_events.index("start:ddg_like")
    assert shared_events.index("end:ddg_like") < shared_events.index("start:read_b")


@pytest.mark.asyncio
async def test_runner_rejects_near_miss_tool_name_without_executing():
    provider = MagicMock()
    call_count = {"n": 0}
    captured_second_call: list[dict] = []

    async def chat_stream_with_retry(*, messages, **kwargs):
        call_count["n"] += 1
        if call_count["n"] == 1:
            return LLMResponse(
                content="",
                tool_calls=[
                    ToolCallRequest(
                        id="call_1",
                        name="readFile",
                        arguments={"path": "notes.txt"},
                    )
                ],
                finish_reason="tool_calls",
                usage=None,
            )
        captured_second_call[:] = messages
        return LLMResponse(content="done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_with_retry
    tools = ToolRegistry()
    shared_events: list[str] = []
    tools.register(_DelayTool(
        "read_file",
        delay=0,
        read_only=True,
        shared_events=shared_events,
    ))

    runner = AgentRunner()
    result = await runner.run(make_run_spec(provider,
        initial_messages=[{"role": "user", "content": "read notes"}],
        tools=tools,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))

    assert result.final_content == "done"
    assert result.tools_used == []
    assert shared_events == []
    assistant_message = [
        msg for msg in result.messages
        if msg.get("role") == "assistant" and msg.get("tool_calls")
    ][0]
    assert assistant_message["tool_calls"][0]["function"]["name"] == "readFile"
    tool_message = [
        msg for msg in result.messages
        if msg.get("role") == "tool" and msg.get("tool_call_id") == "call_1"
    ][0]
    assert tool_message["name"] == "readFile"
    assert "Tool 'readFile' not found" in tool_message["content"]
    assert "Did you mean 'read_file'?" in tool_message["content"]
    replayed_assistant = [
        msg for msg in captured_second_call
        if msg.get("role") == "assistant" and msg.get("tool_calls")
    ][0]
    assert replayed_assistant["tool_calls"][0]["function"]["name"] == "readFile"


@pytest.mark.asyncio
@pytest.mark.parametrize("arguments", ['{path:"notes.txt"}', "null"])
async def test_runner_rejects_openai_compat_invalid_arguments_without_executing(arguments):
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        parsed = OpenAICompatProvider()._parse({
            "choices": [{
                "message": {
                    "tool_calls": [{
                        "id": "call_1",
                        "type": "function",
                        "function": {
                            "name": "optional_tool",
                            "arguments": arguments,
                        },
                    }],
                },
                "finish_reason": "tool_calls",
            }],
            "usage": {},
        })

    result, shared_events = await _run_optional_tool_response(parsed)

    assert result.final_content == "done"
    assert parsed.tool_calls[0].arguments == arguments
    assert result.tools_used == []
    assert shared_events == []
    tool_message = _tool_message(result, "call_1")
    assert "parameters must be a JSON object" in tool_message["content"]


@pytest.mark.asyncio
async def test_runner_rejects_openai_responses_malformed_arguments_without_executing():
    parsed = parse_response_output({
        "output": [{
            "type": "function_call",
            "call_id": "call_1",
            "id": "fc_1",
            "name": "optional_tool",
            "arguments": "{bad",
        }],
        "status": "completed",
        "usage": {},
    })

    result, shared_events = await _run_optional_tool_response(parsed)

    assert result.final_content == "done"
    assert parsed.tool_calls[0].arguments == "{bad"
    assert result.tools_used == []
    assert shared_events == []
    tool_message = _tool_message(result, "call_1|fc_1")
    assert "parameters must be a JSON object" in tool_message["content"]


@pytest.mark.asyncio
async def test_runner_rejects_openai_responses_array_arguments_without_executing():
    parsed = parse_response_output({
        "output": [{
            "type": "function_call",
            "call_id": "call_1",
            "id": "fc_1",
            "name": "optional_tool",
            "arguments": [],
        }],
        "status": "completed",
        "usage": {},
    })

    result, shared_events = await _run_optional_tool_response(parsed)

    assert result.final_content == "done"
    assert parsed.tool_calls[0].arguments == []
    assert result.tools_used == []
    assert shared_events == []
    tool_message = _tool_message(result, "call_1|fc_1")
    assert "parameters must be a JSON object" in tool_message["content"]


@pytest.mark.asyncio
async def test_runner_returns_legacy_entry_point_error_to_model(tmp_path):
    provider = MagicMock()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="working",
            tool_calls=[ToolCallRequest(id="call_1", name="legacy_plugin", arguments={})],
            usage=None,
        ),
        LLMResponse(content="reported plugin failure", tool_calls=[], usage=None),
    ])

    result = await AgentRunner().run(make_run_spec(provider,
        initial_messages=[{"role": "user", "content": "run plugin"}],
        tools=_load_entry_point_plugin(_LegacyErrorPluginTool, tmp_path),
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))

    assert result.stop_reason == "completed"
    assert result.final_content == "reported plugin failure"
    assert result.tool_events == [
        {"name": "legacy_plugin", "status": "error", "detail": "Error: legacy plugin failed"}
    ]


@pytest.mark.asyncio
async def test_runner_preserves_structured_plugin_success_that_starts_with_error(tmp_path):
    provider = MagicMock()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="working",
            tool_calls=[
                ToolCallRequest(id="call_1", name="structured_success_plugin", arguments={})
            ],
            usage=None,
        ),
        LLMResponse(content="done", tool_calls=[], usage=None),
    ])

    result = await AgentRunner().run(make_run_spec(provider,
        initial_messages=[{"role": "user", "content": "run plugin"}],
        tools=_load_entry_point_plugin(_StructuredSuccessPluginTool, tmp_path),
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))

    assert result.stop_reason == "completed"
    assert result.tool_events == [
        {
            "name": "structured_success_plugin",
            "status": "ok",
            "detail": "Error: generated report successfully",
        }
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(("urls", "expected_fetches"), [
    (["https://example.com"] * 3, 2),
    ([f"https://example.com/{path}" for path in ("API", "Api", "api")], 3),
    ([f"https://example.com/?id={value}" for value in ("ABC", "Abc", "abc")], 3),
])
async def test_runner_blocks_repeated_external_fetches(urls, expected_fetches):
    provider = MagicMock()
    captured_final_call: list[dict] = []
    call_count = {"n": 0}

    async def chat_stream_with_retry(*, messages, **kwargs):
        call_count["n"] += 1
        if call_count["n"] <= 3:
            return LLMResponse(
                content="working",
                tool_calls=[ToolCallRequest(id=f"call_{call_count['n']}", name="web_fetch", arguments={"url": urls[call_count['n'] - 1]})],
                usage=None,
            )
        captured_final_call[:] = messages
        return LLMResponse(content="done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_with_retry
    tools = MagicMock()
    tools.get_definitions.return_value = []
    tools.execute = AsyncMock(return_value="page content")

    runner = AgentRunner()
    result = await runner.run(make_run_spec(provider,
        initial_messages=[{"role": "user", "content": "research task"}],
        tools=tools,
        model="test-model",
        max_iterations=4,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))

    assert result.final_content == "done"
    assert tools.execute.await_count == expected_fetches
    blocked_tool_message = [
        msg for msg in captured_final_call
        if msg.get("role") == "tool" and msg.get("tool_call_id") == "call_3"
    ][0]
    if expected_fetches == 2:
        assert "repeated external lookup blocked" in blocked_tool_message["content"]
    else:
        assert blocked_tool_message["content"] == "page content"
