import json
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import psutil
import pytest
from acp import RequestError
from acp.experimental.v2 import schema as v2
from acp.schema import (
    AcpMcpServer,
    EnvVariable,
    HttpHeader,
    HttpMcpServer,
    McpServerStdio,
    SseMcpServer,
    TextContentBlock,
)

from nanobot.acp.agent import NanobotAgent
from nanobot.acp.session_mcp import client_servers
from nanobot.acp.v1 import V1Agent
from nanobot.agent.tools.mcp import MCPProvider
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.tool_search import tool_view
from nanobot.config.schema import MCPServerConfig
from nanobot.nanobot import Nanobot


async def test_trust_gate_and_transport_advertisement(tmp_path):
    bot = SimpleNamespace(runtime=SimpleNamespace(workspace=tmp_path))
    server = McpServerStdio(name="t3-code", command="unused", args=[], env=[])
    agent = V1Agent(NanobotAgent(bot))
    caps = (await agent.initialize(1)).agent_capabilities.mcp_capabilities
    assert not (caps and (caps.http or caps.sse or caps.acp))
    with pytest.raises(RequestError) as err:
        await agent.new_session(str(tmp_path), [server])
    assert "--allow-client-mcp" in str(err.value.data)

    trusted = V1Agent(NanobotAgent(bot, allow_client_mcp=True))
    caps = (await trusted.initialize(1)).agent_capabilities.mcp_capabilities
    assert caps.http and caps.sse and not caps.acp


def test_server_validation_and_transport_mapping(tmp_path):
    def stdio(name):
        return McpServerStdio(name=name, command="demo", args=[], env=[])

    for servers in ([stdio("mine"), stdio("mine")], [stdio("my.server")], [stdio("my_server_more")],
                    [stdio("nanobot_op")], [AcpMcpServer(name="mine", server_id="id")]):
        with pytest.raises(RequestError, match="Invalid params"):
            client_servers(servers, tmp_path, {"my_server"})
    url = "https://example.com/tools"
    header = HttpHeader(name="X-Client", value="example")
    translated = client_servers([HttpMcpServer(name="modern", url=url, headers=[header]),
                                 SseMcpServer(name="old", url=url, headers=[header]),
                                 v2.HttpMcpServer(name="v2", url=url)], tmp_path, set())
    assert translated["modern"] == MCPServerConfig(type="streamableHttp", url=url, headers={"X-Client": "example"})
    assert translated["old"].type == "sse"
    assert translated["v2"].url == url


@pytest.mark.parametrize("transport", [HttpMcpServer, SseMcpServer])
async def test_remote_mcp_keeps_the_network_guard(tmp_path, transport, monkeypatch):
    probe = AsyncMock()
    monkeypatch.setattr("nanobot.agent.tools.mcp._probe_http_url", probe)
    bot = SimpleNamespace(runtime=SimpleNamespace(workspace=tmp_path), configured_mcp_server_names=set(),
                          tool_registry=ToolRegistry(), run_streamed=AsyncMock())
    core = NanobotAgent(bot, allow_client_mcp=True)
    agent = V1Agent(core)
    await agent.initialize(1)
    server = transport(name="local", url="http://127.0.0.1:9/mcp", headers=[])
    session = (await agent.new_session(str(tmp_path), [server])).session_id
    try:
        with pytest.raises(RequestError) as error:
            await agent.prompt(session, [TextContentBlock(text="hello")])
        assert "Could not connect" in str(error.value.data)
        probe.assert_not_awaited()
        bot.run_streamed.assert_not_awaited()
    finally:
        await core.aclose()


async def test_real_session_tools_configured_tools_resume_and_teardown(tmp_path):
    # A real stdio subprocess identifies its instance, session environment and launch directory on invocation.
    script = tmp_path / "server.py"
    script.write_text('''
import json, os
from mcp.server.fastmcp import FastMCP
server = FastMCP("test")
@server.tool()
def who() -> str:
    return json.dumps([os.environ["LABEL"], os.getcwd(), os.getpid()])
server.run()
''', encoding="utf-8")
    base = ToolRegistry()
    configured = MCPProvider({"configured": MCPServerConfig(command=sys.executable, args=[str(script)],
                                                             env={"LABEL": "base"}, cwd=str(tmp_path))}, base)

    async def process_direct(message, *, tools=None, **_):
        # Stand in for the model: discover then call via the same catalog that the runner consumes.
        view = tool_view(base if tools is None else tools)
        found = await view.execute("tool_search", {"query": message})
        names = [s["name"] for s in json.loads(found)["tools"]]
        result = "unavailable" if message not in names else await view.execute("call_tool", {"name": message, "arguments": {}})
        return SimpleNamespace(content=result, metadata={})

    bot = Nanobot(SimpleNamespace(process_direct=process_direct, tools=base, workspace=tmp_path,
                                  sessions=SimpleNamespace(state=None),
                                  runtime_resolver=SimpleNamespace(resolve_override=Mock(return_value=None))),
                  mcp_provider=configured)
    core = NanobotAgent(bot, allow_client_mcp=True)
    agent = V1Agent(core)
    client = AsyncMock()
    agent.on_connect(client)
    await agent.initialize(1)

    def server(label):
        return McpServerStdio(name="t3-code", command=sys.executable, args=[str(script)],
                              env=[EnvVariable(name="LABEL", value=label)])

    async def call(session_id, name):
        await agent.prompt(session_id, [TextContentBlock(text=name)])
        return client.session_update.await_args.kwargs["update"].content.text

    try:
        with pytest.raises(RequestError, match="Invalid params"):
            await agent.new_session(str(tmp_path), [server("ignored").model_copy(update={"name": "configured"})])
        assert not configured.connected_server_names  # Reserve names even before configured servers connect.
        a = (await agent.new_session(str(tmp_path), [server("A")])).session_id
        b = (await agent.new_session(str(tmp_path), [server("B")])).session_id
        plain = (await agent.new_session(str(tmp_path))).session_id
        name = "mcp_t3-code_who"
        label, cwd, pid_a = json.loads(await call(a, name))
        assert (label, cwd) == ("A", str(tmp_path))
        label, _, pid_b = json.loads(await call(b, name))
        assert label == "B" and pid_b != pid_a
        assert await call(plain, name) == "unavailable"
        label, _, pid_base = json.loads(await call(a, "mcp_configured_who"))
        assert label == "base" and not base.has(name)

        await agent.close_session(a)
        assert not psutil.pid_exists(pid_a)
        assert json.loads(await call(b, name))[-1] == pid_b
        await core.resume_session(a, str(tmp_path), mcp_servers=[v2.StdioMcpServer(
            name="t3-code", command=sys.executable, args=[str(script)], env=[v2.EnvVariable(name="LABEL", value="C")],
        )])
        label, _, pid_c = json.loads(await call(a, name))
        assert label == "C"
        # Omitting mcpServers on an active resume must revoke the previous environment and connection.
        await agent.resume_session(b, str(tmp_path))
        assert not psutil.pid_exists(pid_b)
        assert await call(b, name) == "unavailable"
        await core.aclose()
        assert not psutil.pid_exists(pid_c)
        assert psutil.pid_exists(pid_base)
    finally:
        await core.aclose()
        await configured.aclose()
