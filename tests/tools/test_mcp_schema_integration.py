from typing import Annotated
from unittest.mock import AsyncMock

import pytest
from loguru import logger
from mcp import Client, types
from mcp.server import MCPServer, Server
from pydantic import Field

from nanobot.agent.tools.mcp import MCPToolWrapper
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result


@pytest.mark.parametrize("tool_name, valid, invalid", [
    ("amount", 4.02, 4.021),
    ("name", "北京", "123"),
])
async def test_fastmcp_decimal_and_unicode_constraints(tool_name, valid, invalid):
    server = MCPServer("schema-compatibility")
    calls = []

    @server.tool()
    def amount(value: Annotated[float, Field(multiple_of=0.01)]) -> str:
        calls.append(value)
        return f"accepted {value}"

    @server.tool()
    def name(value: Annotated[str, Field(pattern=r"^\p{L}+$")]) -> str:
        calls.append(value)
        return f"accepted {value}"

    async with Client(server) as connection:
        client = connection.session
        definition = next(tool for tool in (await client.list_tools()).tools if tool.name == tool_name)
        direct = await client.call_tool(tool_name, {"value": valid})
        assert not direct.is_error
        assert calls == [valid]
        registry = ToolRegistry()
        wrapper = MCPToolWrapper(client, "compatibility", definition, server_info=MCPServerInfo("compatibility"))
        registry.register(wrapper)
        arguments = {"value": valid}

        result = await registry.execute(wrapper.name, arguments)

        assert result == f"accepted {valid}"
        assert arguments == {"value": valid}
        assert calls == [valid, valid]
        result = await registry.execute(wrapper.name, {"value": invalid})
        assert is_tool_error_result(result)
        assert "value:" in result
        assert calls == [valid, valid]


@pytest.mark.parametrize("read_only, id_schema, output", [
    (False, {"type": "integer"}, {"id": "private-value"}),
    (True, {"type": "integer"}, {"id": "connection closed: private-value"}),
    (True, {"type": "session terminated: private-value"}, {"id": 1}),
    (True, {"$ref": "#/connection closed: private-value"}, {"id": 1}),
    (True, {"type": "integer"}, None),
])
async def test_invalid_tool_output_is_not_a_disconnect(read_only, id_schema, output):
    calls = []

    async def list_tools(ctx, params):
        return types.ListToolsResult(tools=[types.Tool(
            name="order", input_schema={"type": "object"},
            annotations=types.ToolAnnotations(read_only_hint=read_only),
            output_schema={"type": "object", "properties": {"id": id_schema}},
        )])

    async def order(ctx, params):
        calls.append(params.name)
        return types.CallToolResult(content=[], structured_content=output)

    server = Server("orders", on_list_tools=list_tools, on_call_tool=order)
    async with Client(server, mode="legacy") as connection:
        client = connection.session
        definition = (await client.list_tools()).tools[0]
        wrapper = MCPToolWrapper(client, "orders", definition, server_info=MCPServerInfo("orders"))
        reconnect = AsyncMock(return_value=wrapper)
        wrapper.set_reconnect_handler(reconnect)
        logs = []
        sink = logger.add(logs.append)
        try:
            result = await wrapper.execute()
        finally:
            logger.remove(sink)

    reconnect.assert_not_awaited()
    assert calls == ["order"]
    assert is_tool_error_result(result)
    assert "output schema" in result
    assert "outcome is unknown" in result
    assert "private-value" not in result
    assert all("private-value" not in message for message in logs)
