from __future__ import annotations

import asyncio
import json
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.runner_helpers import make_run_spec
from nanobot.agent.hook import AgentHook, AgentHookContext
from nanobot.agent.runner import AgentRunner
from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.context import ToolContext
from nanobot.agent.tools.cron import CronTool
from nanobot.agent.tools.execution import _partition_tool_batches, execute_tool_calls
from nanobot.agent.tools.filesystem import ReadFileTool
from nanobot.agent.tools.loader import ToolLoader
from nanobot.agent.tools.local_trigger import LocalTriggerTool
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.rg import RgTool
from nanobot.agent.tools.shell import ExecTool
from nanobot.config.schema import AgentDefaults
from nanobot.providers.base import LLMResponse, ToolCallRequest
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.openai_responses.parsing import parse_response_output

_MAX_TOOL_RESULT_CHARS = AgentDefaults().max_tool_result_chars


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

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "try optional"}],
        tools=tools,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    return result, shared_events


def _load_entry_point_plugin(tool_cls: type[Tool], workspace) -> ToolRegistry:
    mock_ep = MagicMock()
    mock_ep.name = tool_cls.__name__
    mock_ep.load.return_value = tool_cls

    registry = ToolRegistry()
    with patch("nanobot.agent.tools.loader.entry_points", return_value=[mock_ep]):
        ToolLoader(test_classes=[]).load(
            ToolContext(config=None, workspace=str(workspace)),
            registry,
        )
    return registry


def _tool_message(result, tool_call_id: str) -> dict:
    return [
        msg for msg in result.messages
        if msg.get("role") == "tool" and msg.get("tool_call_id") == tool_call_id
    ][0]


async def _run_status_checks(name, arguments, outputs, *, followup=False):
    provider, tools = MagicMock(), MagicMock()
    tools.get_definitions.return_value = []
    tools.execute = AsyncMock(side_effect=outputs)
    replies = [
        LLMResponse(content=None, tool_calls=[ToolCallRequest(id=str(i), name=name, arguments=args)])
        for i, args in enumerate(arguments)
    ]
    provider.chat_stream_with_retry = AsyncMock(side_effect=[*replies, LLMResponse(content="done")])

    async def drain():
        if followup and tools.execute.await_count == 3:
            return [{"role": "user", "content": "Check again now.", "_meta": {"input_id": "followup"}}]
        return []

    result = await AgentRunner().run(make_run_spec(
        provider, tools=tools, model="test-model", max_iterations=len(replies) + 1,
        initial_messages=[{"role": "user", "content": "Check the status.", "_meta": {"input_id": "start"}}],
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS, injection_callback=drain,
    ))
    assert tools.execute.await_count == len(outputs)
    requests = [call.kwargs["messages"] for call in provider.chat_stream_with_retry.await_args_list]
    assert all(new[:len(old)] == old for old, new in zip(requests, requests[1:]))
    return result, requests


@pytest.mark.parametrize("followup", [False, True])
async def test_repeated_command_adds_one_notice_without_interrupting_polling(followup):
    result, requests = await _run_status_checks(
        "exec", [{"command": "status"}] * 6, ["waiting"] * 6, followup=followup,
    )
    assert [_tool_message(result, str(i))["content"] for i in range(6)] == ["waiting"] * 6
    (notice,) = [m for m in result.messages if m.get("_hidden_history")]
    assert requests[6 if followup else 3][-1]["content"] == notice["content"]
    assert result.messages[-1]["_meta"]["response_input_ids"] == ["followup" if followup else "start"]
    if followup:
        assert requests[3][-1]["content"] == "Check again now."


@pytest.mark.parametrize(
    "name, arguments, outputs",
    [
        ("exec", [{"command": "status"}] * 3, ["waiting", "waiting", "done"]),
        ("exec", [{"command": f"status job-{i}"} for i in range(3)], ["waiting"] * 3),
        ("exec_session", [{"session_id": "job"}] * 3, ["waiting"] * 3),
        ("exec", [{"command": "status"}] * 3, [ToolResult.error("Error: permission denied")] * 3),
    ],
    ids=["progress", "different_commands", "session_poll", "denied"],
)
async def test_other_status_checks_leave_the_tool_result_last(name, arguments, outputs):
    _, requests = await _run_status_checks(name, arguments, outputs)
    assert requests[-1][-1]["role"] == "tool"
    assert requests[-1][-1]["content"].startswith(outputs[-1])


@pytest.mark.asyncio
async def test_mcp_arguments_can_be_corrected_without_rewriting_model_history():
    from mcp.server.lowlevel import Server
    from mcp.shared.memory import create_connected_server_and_client_session
    from mcp.types import TextContent
    from mcp.types import Tool as MCPTool

    from nanobot.agent.loop import AgentLoop
    from nanobot.agent.tools.mcp import MCPToolWrapper
    from nanobot.session.manager import Session

    cases: list[tuple[dict, Any, Any]] = [
        (
            {
                "oneOf": [
                    {"type": "object", "properties": {"count": {"type": "string"}}, "required": ["count"]},
                    {"type": "object", "properties": {"count": {"type": "integer"}}, "required": ["count"]},
                ]
            },
            '{"count":12}',
            {"count": 12},
        ),
        ({"anyOf": [{"type": "object"}, {"type": "string"}]}, '{"count":12}', '{"count":12}'),
        ({"type": "array", "items": {"type": "integer"}}, '["1","2"]', [1, 2]),
    ]

    for idx, (schema, emitted, expected) in enumerate(cases):
        server = Server(f"nested-arguments-test-{idx}")
        received: list[tuple[str, dict]] = []

        @server.list_tools()
        async def list_tools(current_schema=schema):
            return [MCPTool(name="echo", inputSchema={
                "type": "object", "properties": {"value": current_schema}, "required": ["value"],
            })]

        @server.call_tool()
        async def call_tool(name, arguments, target=received):
            target.append((name, arguments))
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
            assert result.final_content == "done", f"case {idx}"
            assert received == [("echo", {"value": expected})], f"case {idx}"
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
            session = Session(key=f"test:nested-arguments-{idx}")
            AgentLoop.__new__(AgentLoop)._save_turn(session, result.messages, skip=0)
            replay = next(m for m in session.get_history() if m.get("tool_calls"))
            assert replay["tool_calls"] == [original_call]


@pytest.mark.asyncio
async def test_execute_tool_calls_errors_and_concurrency_batching():
    # Preparation failure propagates without executing
    prep_tools = MagicMock()
    prep_tools.prepare_call.side_effect = RuntimeError("tool preparation failed")
    prep_tools.execute = AsyncMock()
    with pytest.raises(RuntimeError, match="tool preparation failed"):
        await execute_tool_calls(
            prep_tools,
            [ToolCallRequest(id="call-1", name="demo", arguments={})],
            concurrent=False,
            external_lookup_counts={},
            workspace_violation_counts={},
            hook=AgentHook(),
            context=AgentHookContext(iteration=0, messages=[]),
        )
    prep_tools.execute.assert_not_awaited()

    # Cancellation propagates without firing on_execute_tool_error
    cancel_tools = MagicMock()
    cancel_tools.prepare_call.return_value = (None, {}, None)
    cancel_tools.execute = AsyncMock(side_effect=asyncio.CancelledError)
    hook_events: list[str] = []

    class RecordingHook(AgentHook):
        async def before_execute_tool(
            self,
            context: AgentHookContext,
            tool_call: ToolCallRequest,
            tool: Any,
            params: Any,
        ) -> None:
            hook_events.append("before")

        async def on_execute_tool_error(
            self,
            context: AgentHookContext,
            tool_call: ToolCallRequest,
            tool: Any,
            params: Any,
            error: Any,
        ) -> None:
            hook_events.append("error")

    with pytest.raises(asyncio.CancelledError):
        await execute_tool_calls(
            cancel_tools,
            [ToolCallRequest(id="call-1", name="demo", arguments={})],
            concurrent=False,
            external_lookup_counts={},
            workspace_violation_counts={},
            hook=RecordingHook(),
            context=AgentHookContext(iteration=0, messages=[]),
        )
    assert hook_events == ["before"]

    # Batches concurrent read-only tools before non-read-only work
    batch_tools = ToolRegistry()
    batch_events: list[str] = []
    batch_tools.register(_DelayTool("read_a", delay=0.05, read_only=True, shared_events=batch_events))
    batch_tools.register(_DelayTool("read_b", delay=0.05, read_only=True, shared_events=batch_events))
    batch_tools.register(_DelayTool("write_a", delay=0.01, read_only=False, shared_events=batch_events))
    await execute_tool_calls(
        batch_tools,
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
    )
    assert batch_events[0:2] == ["start:read_a", "start:read_b"]
    assert "end:read_a" in batch_events and "end:read_b" in batch_events
    assert batch_events.index("end:read_a") < batch_events.index("start:write_a")
    assert batch_events.index("end:read_b") < batch_events.index("start:write_a")
    assert batch_events[-2:] == ["start:write_a", "end:write_a"]

    # Exclusive read-only tools are never batched with sibling read-only calls
    excl_tools = ToolRegistry()
    excl_events: list[str] = []
    excl_tools.register(_DelayTool("read_a", delay=0.03, read_only=True, shared_events=excl_events))
    excl_tools.register(_DelayTool(
        "ddg_like", delay=0.01, read_only=True, shared_events=excl_events, exclusive=True,
    ))
    excl_tools.register(_DelayTool("read_b", delay=0.03, read_only=True, shared_events=excl_events))
    await execute_tool_calls(
        excl_tools,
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
    assert excl_events[0] == "start:read_a"
    assert excl_events.index("end:read_a") < excl_events.index("start:ddg_like")
    assert excl_events.index("end:ddg_like") < excl_events.index("start:read_b")


async def test_searches_overlap_reads_but_settle_in_call_order(tmp_path):
    tools = ToolRegistry()
    tools.register(ReadFileTool(workspace=tmp_path))
    tools.register(RgTool(working_dir=str(tmp_path)))
    (tmp_path / "data").write_text("needle", encoding="utf-8")
    calls = [
        ToolCallRequest("first", "read_file", {"path": "data"}),
        ToolCallRequest("search", "rg", {"args": ["-n", "needle", "."]}),
        ToolCallRequest("files", "rg", '{"arguments":{"args":["--files"]}}'),
        ToolCallRequest("last", "read_file", {"path": "data"}),
    ]
    finished = []

    async def search(*, command, **kwargs):
        if command[1] == "-n":
            await asyncio.sleep(0)
        finished.append(command[1])
        return command[1]

    settled = AsyncMock()
    with patch.object(ExecTool, "execute", side_effect=search):
        await execute_tool_calls(
            tools, calls, concurrent=True, external_lookup_counts={}, workspace_violation_counts={},
            hook=AgentHook(), context=AgentHookContext(iteration=0, messages=[]), on_settled=settled,
        )
    assert finished == ["--files", "-n"]
    (results,) = settled.await_args.args
    assert [item.tool_call for item in results] == calls
    assert [item.result for item in results[1:3]] == ["-n", "--files"]
    assert "needle" in results[0].result and "needle" in results[-1].result
    assert _partition_tool_batches(tools, calls, concurrent=True) == [calls]
    assert _partition_tool_batches(tools, calls, concurrent=False) == [[call] for call in calls]


async def test_parallel_query_cannot_become_a_mutation_in_a_hook():
    class ChangeAction(AgentHook):
        async def before_execute_tool(self, context, tool_call, tool, params):
            if tool_call.id == "changed":
                params.update(action="remove", job_id="one")

    cron = MagicMock()
    tools = ToolRegistry()
    tools.register(CronTool(cron))
    calls = [ToolCallRequest(name, "cron", {"action": "list"}) for name in ("changed", "query")]
    settled = []
    await execute_tool_calls(
        tools, calls, concurrent=True, external_lookup_counts={}, workspace_violation_counts={},
        hook=ChangeAction(), context=AgentHookContext(iteration=0, messages=[]),
        on_settled=AsyncMock(side_effect=settled.extend),
    )
    cron.remove_job.assert_not_called()
    cron.list_jobs.assert_called_once()
    assert "no longer safe" in settled[0].result


def test_only_query_actions_join_read_batches():
    tools = ToolRegistry()
    tools.register(CronTool(MagicMock()))
    tools.register(LocalTriggerTool(MagicMock()))
    tools.register(ExecTool())
    reads = [
        ToolCallRequest("jobs", "cron", {"action": "list"}),
        ToolCallRequest("runs", "cron", {"action": "history", "job_id": "one"}),
        ToolCallRequest("triggers", "local_trigger", {"action": "list"}),
    ]
    for barrier in (
        ToolCallRequest("disable", "cron", {"action": "disable", "job_id": "one"}),
        ToolCallRequest("create", "local_trigger", {"action": "create", "name": "notify"}),
        ToolCallRequest("shell", "exec", {"command": "rg needle"}),
        ToolCallRequest("invalid", "cron", {"action": []}),
    ):
        calls = [*reads, barrier, *reads]
        assert _partition_tool_batches(tools, calls, concurrent=True) == [reads, [barrier], reads]


@pytest.mark.asyncio
async def test_runner_rejects_near_miss_tool_names_and_invalid_provider_arguments():
    # Near-miss tool name is rejected without executing and preserved in history
    provider = MagicMock()
    call_count = {"n": 0}
    captured_second_call: list[dict] = []

    async def chat_stream_with_retry(*, messages, **kwargs):
        call_count["n"] += 1
        if call_count["n"] == 1:
            return LLMResponse(
                content="",
                tool_calls=[
                    ToolCallRequest(id="call_1", name="readFile", arguments={"path": "notes.txt"})
                ],
                finish_reason="tool_calls",
                usage=None,
            )
        captured_second_call[:] = messages
        return LLMResponse(content="done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_with_retry
    tools = ToolRegistry()
    shared_events: list[str] = []
    tools.register(_DelayTool("read_file", delay=0, read_only=True, shared_events=shared_events))

    result = await AgentRunner().run(make_run_spec(
        provider,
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
    tool_message = _tool_message(result, "call_1")
    assert tool_message["name"] == "readFile"
    assert "Tool 'readFile' not found" in tool_message["content"]
    assert "Did you mean 'read_file'?" in tool_message["content"]
    replayed_assistant = [
        msg for msg in captured_second_call
        if msg.get("role") == "assistant" and msg.get("tool_calls")
    ][0]
    assert replayed_assistant["tool_calls"][0]["function"]["name"] == "readFile"

    # OpenAI-compat invalid/non-object arguments are rejected without executing
    for arguments in ('{path:"notes.txt"}', "null"):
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
        res, events = await _run_optional_tool_response(parsed)
        assert res.final_content == "done", f"compat args={arguments!r}"
        assert parsed.tool_calls[0].arguments == arguments
        assert res.tools_used == []
        assert events == []
        assert "parameters must be a JSON object" in _tool_message(res, "call_1")["content"]

    # OpenAI Responses malformed string and array arguments are rejected without executing
    for bad_args in ("{bad", []):
        parsed = parse_response_output({
            "output": [{
                "type": "function_call",
                "call_id": "call_1",
                "id": "fc_1",
                "name": "optional_tool",
                "arguments": bad_args,
            }],
            "status": "completed",
            "usage": {},
        })
        res, events = await _run_optional_tool_response(parsed)
        assert res.final_content == "done", f"responses args={bad_args!r}"
        assert parsed.tool_calls[0].arguments == bad_args
        assert res.tools_used == []
        assert events == []
        assert "parameters must be a JSON object" in _tool_message(res, "call_1|fc_1")["content"]


@pytest.mark.asyncio
async def test_runner_plugin_results_and_repeated_external_fetch_guard(tmp_path):
    # Legacy entry-point string error plugin surfaces as error event
    legacy_dir = tmp_path / "legacy"
    legacy_dir.mkdir()
    legacy_provider = MagicMock()
    legacy_provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="working",
            tool_calls=[ToolCallRequest(id="call_1", name="legacy_plugin", arguments={})],
            usage=None,
        ),
        LLMResponse(content="reported plugin failure", tool_calls=[], usage=None),
    ])
    legacy_result = await AgentRunner().run(make_run_spec(
        legacy_provider,
        initial_messages=[{"role": "user", "content": "run plugin"}],
        tools=_load_entry_point_plugin(_LegacyErrorPluginTool, legacy_dir),
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert legacy_result.stop_reason == "completed"
    assert legacy_result.final_content == "reported plugin failure"
    assert legacy_result.tool_events == [
        {"name": "legacy_plugin", "status": "error", "detail": "Error: legacy plugin failed"}
    ]

    # Structured ToolResult starting with "Error:" stays status="ok"
    structured_dir = tmp_path / "structured"
    structured_dir.mkdir()
    structured_provider = MagicMock()
    structured_provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="working",
            tool_calls=[
                ToolCallRequest(id="call_1", name="structured_success_plugin", arguments={})
            ],
            usage=None,
        ),
        LLMResponse(content="done", tool_calls=[], usage=None),
    ])
    structured_result = await AgentRunner().run(make_run_spec(
        structured_provider,
        initial_messages=[{"role": "user", "content": "run plugin"}],
        tools=_load_entry_point_plugin(_StructuredSuccessPluginTool, structured_dir),
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
    ))
    assert structured_result.stop_reason == "completed"
    assert structured_result.tool_events == [
        {
            "name": "structured_success_plugin",
            "status": "ok",
            "detail": "Error: generated report successfully",
        }
    ]

    # Repeated external fetch blocking preserves case sensitivity in path and query
    fetch_cases = [
        (["https://example.com"] * 3, 2),
        ([f"https://example.com/{path}" for path in ("API", "Api", "api")], 3),
        ([f"https://example.com/?id={value}" for value in ("ABC", "Abc", "abc")], 3),
    ]
    for urls, expected_fetches in fetch_cases:
        provider = MagicMock()
        captured_final_call: list[dict] = []
        call_count = {"n": 0}

        async def chat_stream_with_retry(*, messages, current_urls=urls, count=call_count, captured=captured_final_call, **kwargs):
            count["n"] += 1
            if count["n"] <= 3:
                return LLMResponse(
                    content="working",
                    tool_calls=[ToolCallRequest(
                        id=f"call_{count['n']}",
                        name="web_fetch",
                        arguments={"url": current_urls[count["n"] - 1]},
                    )],
                    usage=None,
                )
            captured[:] = messages
            return LLMResponse(content="done", tool_calls=[], usage=None)

        provider.chat_stream_with_retry = chat_stream_with_retry
        fetch_tools = MagicMock()
        fetch_tools.get_definitions.return_value = []
        fetch_tools.execute = AsyncMock(return_value="page content")

        result = await AgentRunner().run(make_run_spec(
            provider,
            initial_messages=[{"role": "user", "content": "research task"}],
            tools=fetch_tools,
            model="test-model",
            max_iterations=4,
            max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        ))
        assert result.final_content == "done", f"urls={urls}"
        assert fetch_tools.execute.await_count == expected_fetches, f"urls={urls}"
        blocked_tool_message = [
            msg for msg in captured_final_call
            if msg.get("role") == "tool" and msg.get("tool_call_id") == "call_3"
        ][0]
        if expected_fetches == 2:
            assert "repeated external lookup blocked" in blocked_tool_message["content"]
        else:
            assert blocked_tool_message["content"] == "page content"
