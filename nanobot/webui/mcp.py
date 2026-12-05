"""Gateway-owned MCP operations. No listener, subprocess, or model-supplied routing."""

from __future__ import annotations

from functools import partial
from typing import Any

from mcp import types
from mcp.server import Server
from mcp.shared.memory import create_connected_server_and_client_session

from nanobot.agent.tools.base import ToolResult
from nanobot.agent.tools.context import RequestContext, current_request_context
from nanobot.agent.tools.mcp import NANOBOT_OP_SERVER, MCPTool
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.queue import MessageBus
from nanobot.runtime_context import RuntimeContextProvider
from nanobot.session.manager import SessionManager
from nanobot.session.webui_titles import set_webui_title
from nanobot.webui.title_context import webui_rename_allowed, webui_title_context

_TITLE_LIMIT = 60


def create_nanobot_op_server(sessions: SessionManager, bus: MessageBus) -> Server:
    server = Server(NANOBOT_OP_SERVER, instructions="Operations on the current saved WebUI chat.")
    rename = types.Tool(
        name="rename_session", description="Set a short sidebar title for the current saved WebUI chat.",
        inputSchema={"type": "object", "properties": {"title": {"type": "string", "minLength": 1, "maxLength": _TITLE_LIMIT}},
                     "required": ["title"], "additionalProperties": False},
    )

    @server.list_tools()
    async def list_tools() -> list[types.Tool]:
        return [rename]

    @server.call_tool()
    async def call_tool(name: str, arguments: dict[str, Any]) -> list[types.TextContent]:
        request = current_request_context()
        if name != rename.name or request is None or not webui_rename_allowed(request):
            raise ValueError("Operation unavailable for this request.")
        title: str = arguments["title"]
        if not title.isprintable() or not (title := title.strip()):
            raise ValueError("Use a non-empty, single-line title.")
        changed = await set_webui_title(sessions=sessions, bus=bus, context=request, title=title)
        return [types.TextContent(type="text", text="Title updated." if changed else "Title unchanged.")]

    return server


class _RenameSessionTool(MCPTool):
    def __init__(self, server: Server, definition: types.Tool, provider: RuntimeContextProvider) -> None:
        self.server_info = MCPServerInfo(server.name, instructions=server.instructions)
        self._server = server
        self._definition = definition
        self._provider = provider

    @property
    def name(self) -> str:
        return f"mcp_{self.server_info.name}_{self._definition.name}"

    @property
    def description(self) -> str:
        return self._definition.description or self._definition.name

    @property
    def parameters(self) -> dict[str, Any]:
        return self._definition.inputSchema

    def available_for_request(self, request: RequestContext | None) -> bool:
        return request is not None and webui_rename_allowed(request)

    def runtime_context_provider(self) -> RuntimeContextProvider:
        return self._provider

    async def execute(self, **kwargs: Any) -> str:
        # A call-scoped memory session inherits the caller's ContextVar. A shared
        # server task would instead retain the context that opened the transport.
        async with create_connected_server_and_client_session(self._server) as client:
            result = await client.call_tool(self._definition.name, arguments=kwargs)
        text = "\n".join(block.text for block in result.content if isinstance(block, types.TextContent))
        return ToolResult.error(text) if result.isError else text


async def register_nanobot_op_tools(registry: ToolRegistry, sessions: SessionManager, bus: MessageBus) -> None:
    server = create_nanobot_op_server(sessions, bus)
    async with create_connected_server_and_client_session(server) as client:
        definitions = await client.list_tools()
    rename, = definitions.tools
    registry.register(_RenameSessionTool(server, rename, partial(webui_title_context, sessions)))
