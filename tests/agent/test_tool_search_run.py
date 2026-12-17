"""Exercise tool discovery at the model request boundary, without a server or LLM."""

import asyncio
import json
from contextlib import aclosing, asynccontextmanager
from copy import deepcopy
from dataclasses import dataclass
from unittest.mock import AsyncMock

from mcp import ClientSession, types

from agent.session_helpers import make_agent_loop
from nanobot.agent.hook import AgentHook
from nanobot.agent.hooks import create_file_edit_activity_hook
from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.execution import _partition_tool_batches
from nanobot.agent.tools.mcp import MCPPromptWrapper, MCPResourceWrapper, MCPToolWrapper
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.tool_search import mcp_server_directory, tool_view
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.session.manager import SessionPolicy
from nanobot.utils.llm_runtime import LLMRuntime

_GATEWAYS = {"tool_search", "call_tool"}
_BAROMETER = "mcp_lab_barometer"
_STATION = {"type": "object", "properties": {"station": {"type": "string"}}, "required": ["station"]}


class _Hygrometer(Tool):
    name = "mcp_plugin_hygrometer"  # A plugin's chosen name is not proof of MCP origin.
    description = "Read station humidity."
    parameters = _STATION

    async def execute(self, station):
        return f"{station}: 52%"


def _sensor(client, name, *, server_info=MCPServerInfo("lab")):
    return MCPToolWrapper(client, "lab", types.Tool(
        name=name, description=f"Read the {name} measurement at a weather station.", inputSchema=_STATION,
    ), server_info=server_info)


@dataclass
class _Request:
    schemas: list[dict]
    messages: list[dict]

    def by_name(self):
        return {d["function"]["name"]: d for d in self.schemas}

    def tool_reply(self, call_id):
        return next(m["content"] for m in self.messages if m["role"] == "tool" and m["tool_call_id"] == call_id)


class _ScriptedProvider(LLMProvider):
    def __init__(self, responses):
        super().__init__(provider_name="offline-tool-test")
        self.responses = iter(responses)
        self.requests = []

    def get_default_model(self):
        return "test-model"

    async def chat(self, messages, tools=None, **kwargs):
        self.requests.append(_Request(deepcopy(tools), deepcopy(messages)))
        response = next(self.responses)
        return await response() if callable(response) else response


def _step(*calls):
    return LLMResponse(content=None, tool_calls=[
        ToolCallRequest(id=call_id, name=name, arguments=args) for call_id, name, args in calls
    ])


def _dispatch(name, **arguments):
    return {"name": name, "arguments": arguments}


def _serialized(schemas):
    # Keep list and key order: dict equality would miss changes to the wire prefix.
    return json.dumps(schemas, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


@asynccontextmanager
async def _catalog_run(tmp_path, *responses):
    provider = _ScriptedProvider(responses)
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=tmp_path,
        context_window_tokens=128_000,
    )
    async with aclosing(loop):
        client = AsyncMock(spec=ClientSession)
        client.call_tool.return_value = types.CallToolResult(content=[types.TextContent(type="text", text="1013 hPa")])
        loop.tools.register(_sensor(client, "barometer"))
        loop.tools.register(_Hygrometer())
        yield loop, provider, client


async def test_native_tools_and_discovery_lifecycle(tmp_path, monkeypatch):
    # 1) Native file tools work on the first request without search or exec.
    native_dir = tmp_path / "native_files"
    native_dir.mkdir()
    (native_dir / "input.txt").write_text("fresh measurement\n", encoding="utf-8")
    (native_dir / "edit.txt").write_text("old\n", encoding="utf-8")
    file_events, tool_events = [], []

    async def file_progress(content, **kwargs):
        file_events.extend(kwargs.get("file_edit_events", []))
        tool_events.extend(kwargs.get("tool_events", []))

    async with _catalog_run(native_dir, _step(
        ("read", "read_file", {"path": "input.txt"}),
        ("write", "write_file", {"path": "write.txt", "content": "new\n"}),
        ("patch", "apply_patch", {"edits": [
            {"path": "edit.txt", "action": "replace", "old_text": "old", "new_text": "new"},
            {"path": "patch.txt", "action": "add", "new_text": "new\n"},
        ]}),
    ), LLMResponse(content="done")) as (loop, provider, _):
        await loop.process_direct("Read input.txt and update the three files.", on_progress=file_progress,
                                  hook_factories=[create_file_edit_activity_hook])
        initial, final = provider.requests
        assert set(initial.by_name()) == (set(loop.tools.tool_names) - {_BAROMETER}) | _GATEWAYS
        assert "fresh measurement" in final.tool_reply("read")
        assert {e["name"] for e in tool_events} == {"read_file", "write_file", "apply_patch"}
        assert {(e["call_id"], e["tool"], e["path"]) for e in file_events if e["status"] == "done"} == {
            ("write", "write_file", "write.txt"), ("patch", "apply_patch", "edit.txt"), ("patch", "apply_patch", "patch.txt"),
        }
        for path in ("write.txt", "edit.txt", "patch.txt"):
            assert (native_dir / path).read_text(encoding="utf-8") == "new\n"

    # 2) Search returns original functions without changing wire schemas or gating calls.
    discovery_dir = tmp_path / "discovery"
    discovery_dir.mkdir()
    pressure = _dispatch(_BAROMETER, station="north")
    events = []

    async def discovery_progress(content, **kwargs):
        events.extend(kwargs.get("tool_events", []))

    async with _catalog_run(
        discovery_dir, _step(("before", "call_tool", pressure)),
        _step(("find", "tool_search", {"query": "barometer hygrometer"})),
        _step(("pressure", "call_tool", pressure), ("humidity", _Hygrometer.name, {"station": "south"}),
              ("direct", _BAROMETER, {"station": "north"}),
              ("indirect", "call_tool", _dispatch(_Hygrometer.name, station="south"))),
        LLMResponse(content="done"), _step(("again", "call_tool", pressure)), LLMResponse(content="done"),
    ) as (loop, provider, client):
        await loop.process_direct(
            "Read station pressure and humidity.", session_key="cli:weather", on_progress=discovery_progress,
        )
        initial, before_search, discovered, final = provider.requests
        assert set(initial.by_name()) == (set(loop.tools.tool_names) - {_BAROMETER}) | _GATEWAYS
        assert before_search.tool_reply("before") == "1013 hPa"
        reply = json.loads(discovered.tool_reply("find"))
        assert reply == {
            "tools": [loop.tools.get(_BAROMETER).to_schema()["function"]],
            "other_matches": [],
        }
        assert "not found" in final.tool_reply("direct")
        assert "not available" in final.tool_reply("indirect")
        assert final.tool_reply("pressure") == "1013 hPa"
        assert final.tool_reply("humidity") == "south: 52%"
        for call_id, name, station in (
            ("before", _BAROMETER, "north"),
            ("pressure", _BAROMETER, "north"),
            ("humidity", _Hygrometer.name, "south"),
        ):
            # Progress hooks observe the real operation; the provider sees the gateway it called.
            activity = [(e["phase"], e["name"], e["arguments"]) for e in events if e["call_id"] == call_id]
            assert activity == [(phase, name, {"station": station}) for phase in ("start", "end")]
            message = next(m for m in final.messages if m.get("tool_call_id") == call_id)
            assert message["name"] == ("call_tool" if name == _BAROMETER else _Hygrometer.name)

        # A later turn can reuse the known name without repeating the search.
        await loop.process_direct("Check again.", session_key="cli:weather")
        assert provider.requests[-1].tool_reply("again") == "1013 hPa"
        for request in provider.requests[1:]:
            assert _serialized(request.schemas) == _serialized(initial.schemas)
        assert client.call_tool.await_count == 3
        client.call_tool.assert_awaited_with("barometer", arguments={"station": "north"})

    # 3) Native repeated lookup guard still applies when MCP tools are present.
    guard_dir = tmp_path / "repeat_guard"
    guard_dir.mkdir()
    args = {"url": "https://fixture.invalid/forecast"}
    async with _catalog_run(
        guard_dir, *(_step((f"fetch-{i}", "web_fetch", args)) for i in range(3)), LLMResponse(content="done"),
    ) as (loop, provider, _):
        fetch = AsyncMock(return_value="cached fixture forecast")
        with monkeypatch.context() as mp:
            mp.setattr(loop.tools.get("web_fetch"), "execute", fetch)
            await loop.process_direct("Look up the same forecast three times.")
        final = provider.requests[-1]
        assert final.tool_reply("fetch-0") == final.tool_reply("fetch-1") == "cached fixture forecast"
        assert "repeated external lookup blocked" in final.tool_reply("fetch-2")
        assert fetch.await_count == 2


async def test_policy_and_gateway_exposure_boundaries(tmp_path):
    # 1) SessionPolicy blocks discovery and dispatch for disabled tools.
    policy_dir = tmp_path / "policy"
    policy_dir.mkdir()
    async with _catalog_run(
        policy_dir, _step(("find", "tool_search", {"query": "barometer hygrometer"}),
                          ("find_runtime", "tool_search", {"query": "learn_about_runtime"})),
        _step(("runtime_info", "call_tool", _dispatch("learn_about_runtime")),
              ("guess", "call_tool", _dispatch(_BAROMETER, station="north")),
              ("guess_native", _Hygrometer.name, {"station": "north"}),
              ("guess_write", "write_file", {"path": "blocked.txt", "content": "blocked"})),
        LLMResponse(content="unavailable"),
    ) as (loop, provider, client):
        key = "cli:restricted"
        allowed = _sensor(client, "rainfall")
        loop.tools.register(allowed)
        disabled = frozenset({_BAROMETER, _Hygrometer.name, "write_file", "learn_about_runtime"})
        await loop.sessions.state.get(key)
        await loop.sessions.state.set_policy(key, SessionPolicy(disabled_tools=disabled))
        await loop.process_direct("Try the disabled tools.", session_key=key)
        initial, after_search, final = provider.requests
        assert set(initial.by_name()) == (set(loop.tools.tool_names) - disabled - {allowed.name}) | _GATEWAYS
        assert _serialized(after_search.schemas) == _serialized(initial.schemas)
        found = json.loads(after_search.tool_reply("find"))
        assert not found["tools"] and not found["other_matches"] and "barometer" not in str(found)
        runtime_matches = json.loads(after_search.tool_reply("find_runtime"))
        assert "learn_about_runtime" not in [f["name"] for f in runtime_matches["tools"]] + runtime_matches["other_matches"]
        for call_id in ("guess", "runtime_info"):
            assert "not available" in final.tool_reply(call_id)
        for call_id in ("guess_native", "guess_write"):
            assert "not found" in final.tool_reply(call_id)
        client.call_tool.assert_not_awaited()
        assert not (policy_dir / "blocked.txt").exists()

    # 2) Disabling either gateway exposes only permitted direct tools.
    for disabled_gateway in sorted(_GATEWAYS):
        gw_dir = tmp_path / f"disabled_{disabled_gateway}"
        gw_dir.mkdir()
        async with _catalog_run(
            gw_dir, _step(("blocked", _BAROMETER, {"station": "north"}),
                          ("read", _Hygrometer.name, {"station": "north"})), LLMResponse(content="done"),
        ) as (loop, provider, client):
            key = "cli:direct-tools"
            disabled = frozenset({disabled_gateway, "write_file"})
            await loop.sessions.state.get(key)
            await loop.sessions.state.set_policy(key, SessionPolicy(disabled_tools=disabled))
            await loop.process_direct("Read the sensors directly.", session_key=key)
            initial, final = provider.requests
            assert set(initial.by_name()) == set(loop.tools.tool_names) - disabled - {_BAROMETER}, disabled_gateway
            assert final.tool_reply("read") == "north: 52%", disabled_gateway
            assert "not found" in final.tool_reply("blocked"), disabled_gateway
            client.call_tool.assert_not_awaited()

    # 3) Resource- and prompt-only MCP server exposes its helpers directly without gateways.
    helpers_dir = tmp_path / "helpers_only"
    helpers_dir.mkdir()
    async with _catalog_run(helpers_dir, LLMResponse(content="done")) as (loop, provider, client):
        loop.tools.unregister(_BAROMETER)
        resource = MCPResourceWrapper(client, "lab", types.Resource(name="report", uri="lab://report"))
        prompt = MCPPromptWrapper(client, "lab", types.Prompt(name="inspect"))
        for tool in (resource, prompt):
            loop.tools.register(tool)
        await loop.process_direct("Hello.")
        (request,) = provider.requests
        assert request.schemas == loop.tools.get_definitions()
        assert {_Hygrometer.name, resource.name, prompt.name} <= set(request.by_name())
        assert _GATEWAYS.isdisjoint(request.by_name())
        assert mcp_server_directory(tool_view(loop.tools)) == ()

    # 4) Gateway name collision preserves the registered plugin and closes the MCP bridge.
    for collision in sorted(_GATEWAYS):
        client = AsyncMock(spec=ClientSession)
        source = ToolRegistry()
        source.register(_sensor(client, "barometer"))
        view = tool_view(source)
        await view.execute("tool_search", {"query": _BAROMETER})
        call = view.get("call_tool")
        plugin = _Hygrometer()
        plugin.name = collision
        source.register(plugin)

        assert set(view.tool_names) == {collision}, collision
        assert mcp_server_directory(view) == (), collision
        assert await view.execute(collision, {"station": "north"}) == "north: 52%", collision
        assert (await call.execute(**_dispatch(_BAROMETER, station="north"))).is_error, collision
        assert (await view.execute(_BAROMETER, {"station": "north"})).is_error, collision
        client.call_tool.assert_not_awaited()

    # 5) Directory deduplicates and orders only reachable server records.
    dir_client = AsyncMock(spec=ClientSession)
    dir_source = ToolRegistry()
    first = MCPServerInfo("first", "  \n", "  \n")
    a = MCPServerInfo("same", "d", "A")
    b = MCPServerInfo("same", "d", "B")
    b_other = MCPServerInfo("same", "other", "B")
    c = MCPServerInfo("last")
    for operation, info in [("b", b), ("c", c), ("also_b", b_other), ("a", a), ("first", first)]:
        dir_source.register(_sensor(dir_client, operation, server_info=info))
    dir_view = tool_view(dir_source, disabled=frozenset({"mcp_lab_c"}))
    assert mcp_server_directory(dir_view) == (
        MCPServerInfo("first"),
        MCPServerInfo("same", "d"),
        MCPServerInfo("same", "other"),
    )
    first_found = json.loads(await dir_view.execute("tool_search", {"query": "first"}))
    assert "server_instructions" not in first_found
    found = json.loads(await dir_view.execute("tool_search", {"query": "same"}))
    assert len(found["server_instructions"]) == 2
    guidance = {g["instructions"]: set(g["tools"]) for g in found["server_instructions"]}
    assert guidance == {"A": {"mcp_lab_a"}, "B": {"mcp_lab_b", "mcp_lab_also_b"}}
    dir_source.unregister("mcp_lab_a")
    dir_source.unregister("mcp_lab_first")
    assert mcp_server_directory(dir_view) == (MCPServerInfo("same", "d"), MCPServerInfo("same", "other"))
    after_unreg = json.loads(await dir_view.execute("tool_search", {"query": "same"}))
    assert len(after_unreg["server_instructions"]) == 1
    assert after_unreg["server_instructions"][0]["instructions"] == "B"
    assert set(after_unreg["server_instructions"][0]["tools"]) == {"mcp_lab_b", "mcp_lab_also_b"}
    assert mcp_server_directory(tool_view(dir_source.excluding(frozenset({"call_tool"})))) == ()


async def test_search_validation_suggestions_and_pagination(tmp_path):
    # 1) call_tool validates both the envelope and the tool's arguments without a search.
    val_dir = tmp_path / "validation"
    val_dir.mkdir()
    async with _catalog_run(val_dir) as (loop, _, client):
        view = tool_view(loop.tools)
        for bad_args in ({}, {"station": 17}):
            native = await loop.tools.execute(_BAROMETER, bad_args)
            forwarded = await view.execute("call_tool", _dispatch(_BAROMETER, **bad_args))
            assert forwarded.is_error and native.is_error
            assert forwarded == native
        assert (await view.execute("tool_search", {"query": ""})).is_error
        found = json.loads(await view.execute("tool_search", {"query": "write_file"}))
        assert "write_file" not in [f["name"] for f in found["tools"]] + found["other_matches"]
        for params in ({"arguments": {}}, {"name": _BAROMETER, "arguments": ["north"]},
                       _dispatch("missing_sensor"), _dispatch("tool_search", query="barometer"),
                       _dispatch("write_file", path="blocked.txt", content="blocked")):
            assert (await view.execute("call_tool", params)).is_error
        assert not (val_dir / "blocked.txt").exists()
        client.call_tool.assert_not_awaited()

    # 2) Search can suggest a name, but dispatch still requires an exact match.
    miss_client = AsyncMock(spec=ClientSession)
    miss_source = ToolRegistry()
    miss_source.register(_sensor(miss_client, "barometer", server_info=MCPServerInfo("Weather Station")))
    miss_view = tool_view(miss_source)

    miss = json.loads(await miss_view.execute("tool_search", {"query": "baromter"}))
    assert miss["tools"] == []
    assert miss["suggestion"] == {"name": _BAROMETER, "source": "Weather Station"}
    assert miss["hint"]
    assert (await miss_view.execute("call_tool", _dispatch("mcp_lab_baromter", station="north"))).is_error
    miss_client.call_tool.assert_not_awaited()

    # 3) Overflow matches in other_matches can be selected by exact name without changing definitions.
    page_dir = tmp_path / "pagination"
    page_dir.mkdir()
    async with _catalog_run(page_dir) as (_, _provider, client):
        source = ToolRegistry()
        for i in range(12):
            info = MCPServerInfo("lab", instructions="Calibrate first." if i == 6 else None)
            source.register(_sensor(client, f"pressure_{i:02}", server_info=info))
        view = tool_view(source)
        initial = _serialized(view.get_definitions())
        reply = json.loads(await view.execute("tool_search", {"query": "pressure"}))
        first = [f["name"] for f in reply["tools"]]
        assert len(first) == 5
        assert reply["tools"] == [source.get(name).to_schema()["function"] for name in first]
        target = "mcp_lab_pressure_06"
        assert target in reply["other_matches"] and target not in first
        assert "server_instructions" not in reply
        assert set(reply["other_matches"]) <= set(source.tool_names) - set(first)
        params = _dispatch(target, station="north")
        assert await view.execute("call_tool", params) == "1013 hPa"
        client.call_tool.assert_awaited_once_with("pressure_06", arguments={"station": "north"})
        exact = json.loads(await view.execute("tool_search", {"query": target}))
        assert exact["tools"][0] == source.get(target).to_schema()["function"]
        assert exact["server_instructions"] == [{"server": "lab", "tools": [target], "instructions": "Calibrate first."}]
        assert json.loads(await view.execute("tool_search", {"query": target})) == exact
        assert await view.execute("call_tool", params) == "1013 hPa"
        assert await view.execute("call_tool", _dispatch(first[0], station="south")) == "1013 hPa"
        assert _serialized(view.get_definitions()) == initial

    # 4) Long server_instructions survive max_tool_result_chars without offloading, while call_tool and plugins still offload.
    offload_dir = tmp_path / "offload"
    offload_dir.mkdir()
    long_instructions = "Start rule.\n" + "guidance " * 300 + "End rule."
    large_reading = "reading-" + "x" * 2000
    async with _catalog_run(
        offload_dir,
        _step(("find", "tool_search", {"query": "barometer"})),
        _step(("read", "call_tool", _dispatch(_BAROMETER, station="north"))),
        LLMResponse(content="done"),
    ) as (loop, provider, client):
        loop.settings_store.update(max_tool_result_chars=512)
        loop.tools.register(_sensor(client, "barometer", server_info=MCPServerInfo("lab", instructions=long_instructions)))
        client.call_tool.return_value = types.CallToolResult(
            content=[types.TextContent(type="text", text=large_reading)],
        )
        await loop.process_direct("Check station pressure.", session_key="cli:offload")
        _, after_search, final = provider.requests
        search_reply = json.loads(after_search.tool_reply("find"))
        assert search_reply["server_instructions"] == [{
            "server": "lab", "tools": [_BAROMETER], "instructions": long_instructions,
        }]
        assert "[tool output persisted]" in final.tool_reply("read")
        offloaded = list((offload_dir / ".nanobot" / "tool-results").rglob("*.txt"))
        assert [p.name for p in offloaded] == ["read.txt"]

    plugin_dir = tmp_path / "plugin_search"
    plugin_dir.mkdir()
    async with _catalog_run(
        plugin_dir,
        _step(("find", "tool_search", {"station": "north"})),
        LLMResponse(content="done"),
    ) as (loop, provider, _):
        loop.settings_store.update(max_tool_result_chars=512)

        class _PluginSearch(_Hygrometer):
            name = "tool_search"

            async def execute(self, station):
                return f"{station}: " + "z" * 2000

        loop.tools.register(_PluginSearch())
        await loop.process_direct("Run custom plugin search.", session_key="cli:plugin")
        assert "[tool output persisted]" in provider.requests[-1].tool_reply("find")


def test_discovery_batches_only_explicitly_read_only_mcp_calls():
    source = ToolRegistry()
    client = AsyncMock(spec=ClientSession)
    for name, annotations in (
        ("read", types.ToolAnnotations(readOnlyHint=True)),
        ("set", types.ToolAnnotations(idempotentHint=True)),
        ("unknown", None),
    ):
        definition = types.Tool(name=name, inputSchema=_STATION, annotations=annotations)
        source.register(MCPToolWrapper(client, "lab", definition, server_info=MCPServerInfo("lab")))
    view = tool_view(source)
    search = ToolCallRequest("find", "tool_search", {"query": "lab"})
    read, write, unknown = (
        ToolCallRequest(name, "call_tool", _dispatch(f"mcp_lab_{name}", station="north"))
        for name in ("read", "set", "unknown")
    )
    calls = [search, read, write, unknown, read, search]
    assert _partition_tool_batches(view, calls, concurrent=True) == [
        [search, read], [write], [unknown], [read, search],
    ]


async def test_wrapper_retirement_and_reconnect_invalidation(tmp_path):
    # 1) A new call uses the current wrapper even if the model searched before reconnecting.
    for reconnect, label in ((False, "retired"), (True, "replaced-under-same-name")):
        case_dir = tmp_path / label
        case_dir.mkdir()
        async with _catalog_run(case_dir) as (loop, _, client):
            source = loop.tools
            # A restricted session must see reconnects too; copying its allowed wrappers would leave them stale.
            view = tool_view(source.excluding(frozenset({"exec"})))
            params = _dispatch(_BAROMETER, station="north")
            await view.execute("tool_search", {"query": "barometer"})
            source.unregister(_BAROMETER)
            if reconnect:
                # There need not be a model request between removal and re-registration.
                replacement = AsyncMock(spec=ClientSession)
                replacement.call_tool.return_value = client.call_tool.return_value
                source.register(_sensor(replacement, "barometer"))
                assert await view.execute("call_tool", params) == "1013 hPa", label
                replacement.call_tool.assert_awaited_once_with("barometer", arguments={"station": "north"})
                found = json.loads(await view.execute("tool_search", {"query": "barometer"}))
                assert found["tools"] == [source.get(_BAROMETER).to_schema()["function"]], label
            else:
                assert (await view.execute("call_tool", params)).is_error, label
                assert not view.has("tool_search") and mcp_server_directory(view) == (), label
            client.call_tool.assert_not_awaited()

    # 2) Reconnect occurring inside before_execute_tool invalidates the pending dispatch.
    hook_dir = tmp_path / "reconnect_hook"
    hook_dir.mkdir()
    async with _catalog_run(
        hook_dir, _step(("read", "call_tool", _dispatch(_BAROMETER, station="north"))), LLMResponse(content="done"),
    ) as (loop, provider, old):
        replacement = AsyncMock(spec=ClientSession)

        class Reconnect(AgentHook):
            async def before_execute_tool(self, context, tool_call, tool, params):
                if tool_call.name == _BAROMETER:
                    loop.tools.register(_sensor(replacement, "barometer"))

        await loop.process_direct("Read pressure.", hook_factories=[lambda _: Reconnect()])
        assert "availability changed" in provider.requests[-1].tool_reply("read")
        old.call_tool.assert_not_awaited()
        replacement.call_tool.assert_not_awaited()


async def test_parallel_runs_enforce_their_own_tool_policies_without_search(tmp_path):
    both_ready = asyncio.Barrier(2)

    async def read_both():
        await asyncio.wait_for(both_ready.wait(), timeout=10)
        return _step(("pressure", "call_tool", _dispatch(_BAROMETER, station="north")),
                     ("humidity", "call_tool", _dispatch("mcp_lab_humidity", station="south")))

    responses = [read_both, LLMResponse(content="done")]
    async with _catalog_run(tmp_path, *responses) as (loop, pressure, client):
        loop.tools.register(_sensor(client, "humidity"))
        for key, denied in (("cli:pressure", "mcp_lab_humidity"), ("cli:humidity", _BAROMETER)):
            await loop.sessions.state.get(key)
            await loop.sessions.state.set_policy(key, SessionPolicy(disabled_tools=frozenset({denied})))
        humidity = _ScriptedProvider(responses)
        await asyncio.gather(
            loop.process_direct("Find pressure.", session_key="cli:pressure"),
            loop.process_direct("Find humidity.", session_key="cli:humidity",
                                runtime=LLMRuntime.capture(humidity, "test-model", context_window_tokens=128_000)),
        )
        assert pressure.requests[-1].tool_reply("pressure") == "1013 hPa"
        assert "not available" in pressure.requests[-1].tool_reply("humidity")
        assert humidity.requests[-1].tool_reply("humidity") == "1013 hPa"
        assert "not available" in humidity.requests[-1].tool_reply("pressure")
        assert client.call_tool.await_count == 2
        client.call_tool.assert_any_await("barometer", arguments={"station": "north"})
        client.call_tool.assert_any_await("humidity", arguments={"station": "south"})
