"""Gateway-owned MCP operations. No listener, subprocess, or model-supplied routing."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from functools import partial
from typing import TYPE_CHECKING, Any

from nanobot.agent.tools.base import ToolResult
from nanobot.agent.tools.context import RequestContext, current_request_context
from nanobot.agent.tools.mcp import NANOBOT_OP_SERVER, MCPTool
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.queue import MessageBus
from nanobot.runtime_context import RuntimeContextProvider
from nanobot.session.manager import SessionManager
from nanobot.session.webui_titles import set_webui_title
from nanobot.webui.metadata import webui_session_ops_allowed
from nanobot.webui.title_context import (
    WEBUI_TITLE_MAX_CHARS,
    normalize_webui_title,
    webui_title_context,
)

if TYPE_CHECKING:
    from mcp.server import Server

    from nanobot.webui.workbench_panes import ArchiveIfIdle

_SERVER_INFO = MCPServerInfo(NANOBOT_OP_SERVER, instructions=(
    "Manage the current saved WebUI chat. Start parallel, user-accessible sessions in workbench panes; "
    "show, hide, archive or restore the sessions you started."
))


@dataclass(frozen=True)
class _Operation:
    name: str
    description: str
    properties: dict[str, Any]
    required: tuple[str, ...]

    def schema(self) -> dict[str, Any]:
        return {"type": "object", "properties": deepcopy(self.properties), "required": list(self.required),
                "additionalProperties": False}


_TITLE = {"type": "string", "minLength": 1, "maxLength": WEBUI_TITLE_MAX_CHARS}
_RENAME = _Operation("rename_session", "Set a short sidebar title for the current saved WebUI chat.",
                     {"title": _TITLE}, ("title",))
_START = _Operation(
    "start_session", "Start an independent saved chat on a task, optionally in a new pane. Returns its @handle "
    "without waiting. Use once per assignment; use send_session_message to follow up, not another start.",
    {"title": _TITLE, "task": {"type": "string", "minLength": 1, "maxLength": 16000},
     "show_pane": {"type": "boolean", "description": "Open beside the originating chat (default true)."}},
    ("title", "task"),
)
_PANE = _Operation(
    "manage_pane", "Show or hide an existing assigned session without restarting it. Archive reclaims its pane "
    "without deleting history; restore reopens it. Use only the exact @handle from start_session.",
    {"handle": {"type": "string", "minLength": 2},
     "action": {"type": "string", "enum": ["show", "hide", "archive", "restore"]}}, ("handle", "action"),
)
_OPERATIONS = (_RENAME, _START, _PANE)


def create_nanobot_op_server(
    sessions: SessionManager, bus: MessageBus, *, archive_if_idle: ArchiveIfIdle | None = None,
) -> Server:
    from mcp import types
    from mcp.server import Server

    server = Server(NANOBOT_OP_SERVER, instructions=_SERVER_INFO.instructions)

    @server.list_tools()
    async def list_tools() -> list[types.Tool]:
        return [types.Tool(name=op.name, description=op.description, inputSchema=op.schema()) for op in _OPERATIONS]

    @server.call_tool()
    async def call_tool(name: str, arguments: dict[str, Any]) -> list[types.TextContent]:
        from nanobot.webui.workbench_panes import update_workbench_pane
        from nanobot.webui.workbench_sessions import (
            resolve_workbench_child,
            start_workbench_session,
        )

        request = current_request_context()
        if request is None or not webui_session_ops_allowed(request):
            raise ValueError("Operation unavailable for this request.")
        if name in {_RENAME.name, _START.name}:
            title = normalize_webui_title(arguments.get("title"))
            if title is None:
                raise ValueError("Use a non-empty, single-line title.")
            if name == _RENAME.name:
                changed = await set_webui_title(sessions=sessions, bus=bus, context=request, title=title)
                text = "Title updated." if changed else "Title unchanged."
            else:
                key, handle = await start_workbench_session(sessions, bus, request, title, arguments["task"])
                text = f"Started {handle}."
                if arguments.get("show_pane", True):
                    # The session has already been dispatched. Never invite a retry of the launch.
                    try:
                        text += " " + await update_workbench_pane(sessions, bus, request, key, "show")
                    except (OSError, ValueError, RuntimeError) as exc:
                        text += f" Pane not opened: {exc}. Use manage_pane to retry."
        elif name == _PANE.name:
            key = await resolve_workbench_child(sessions, request, arguments["handle"])
            text = await update_workbench_pane(sessions, bus, request, key, arguments["action"], archive_if_idle=archive_if_idle)
        else:
            raise ValueError("Unknown operation.")
        return [types.TextContent(type="text", text=text)]

    return server


class _GatewayOperation(MCPTool):
    server_info = _SERVER_INFO

    def __init__(self, op: _Operation, server: Server, provider: RuntimeContextProvider | None) -> None:
        self._op = op
        self._server = server
        self._provider = provider

    @property
    def name(self) -> str:
        return f"mcp_{self.server_info.name}_{self._op.name}"

    @property
    def description(self) -> str:
        return self._op.description

    @property
    def parameters(self) -> dict[str, Any]:
        return self._op.schema()

    def available_for_request(self, request: RequestContext | None) -> bool:
        return request is not None and webui_session_ops_allowed(request)

    def runtime_context_provider(self) -> RuntimeContextProvider | None:
        return self._provider

    async def execute(self, **kwargs: Any) -> str:
        from mcp import types
        from mcp.shared.memory import create_connected_server_and_client_session

        # A call-scoped memory session inherits the caller's ContextVar. A shared
        # server task would instead retain the context that opened the transport.
        async with create_connected_server_and_client_session(self._server) as client:
            result = await client.call_tool(self._op.name, arguments=kwargs)
        text = "\n".join(block.text for block in result.content if isinstance(block, types.TextContent))
        return ToolResult.error(text) if result.isError else text


def register_nanobot_op_tools(
    registry: ToolRegistry, sessions: SessionManager, bus: MessageBus, *, archive_if_idle: ArchiveIfIdle | None = None,
) -> None:
    server = create_nanobot_op_server(sessions, bus, archive_if_idle=archive_if_idle)
    for op in _OPERATIONS:
        provider = partial(webui_title_context, sessions) if op is _RENAME else None
        registry.register(_GatewayOperation(op, server, provider))
