"""Session-owned MCP connections for trusted ACP clients; never modify the bot's registry."""

from pathlib import Path
from typing import Any

from acp import RequestError
from acp import schema as v1
from acp.experimental.v2 import schema as v2

from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.mcp import NANOBOT_OP_SERVER, MCPProvider, mcp_server_name_conflicts
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.config.schema import MCPServerConfig
from nanobot.nanobot import Nanobot


def client_servers(servers: list[object], cwd: Path, reserved: set[str]) -> dict[str, MCPServerConfig]:
    """Translate only supported transports and validate the whole list before starting any commands."""
    result: dict[str, MCPServerConfig] = {}
    occupied = reserved | {NANOBOT_OP_SERVER}
    for server in servers:
        if isinstance(server, (v1.McpServerStdio, v2.StdioMcpServer)) and server.command.strip():
            config = MCPServerConfig(type="stdio", command=server.command, args=server.args or [],
                                     env={e.name: e.value for e in server.env or []}, cwd=str(cwd))
        elif isinstance(server, (v1.HttpMcpServer, v2.HttpMcpServer, v1.SseMcpServer)):
            config = MCPServerConfig(type="sse" if isinstance(server, v1.SseMcpServer) else "streamableHttp",
                                     url=str(server.url), headers={h.name: h.value for h in server.headers or []})
        else:
            raise RequestError.invalid_params({"reason": "Unsupported MCP transport or missing stdio command"})
        if not server.name.strip() or mcp_server_name_conflicts(server.name, occupied):
            raise RequestError.invalid_params({"reason": "Empty, duplicate, or conflicting MCP server namespace"})
        occupied.add(server.name)
        result[server.name] = config
    return result


class _SessionTools(ToolRegistry):
    """Read through to configured tools, including registrations made lazily by the SDK."""

    def __init__(self, base: ToolRegistry, client: ToolRegistry) -> None:
        super().__init__()
        self.base = base
        self.client = client
        self.disabled_names = base.disabled_names
        self._sources = None

    def get(self, name: str) -> Tool | None:
        if name in self.disabled_names:
            return None
        return self.base.get(name) or self.client.get(name)

    @property
    def tool_names(self) -> list[str]:
        return list(dict.fromkeys(n for n in self.base.tool_names + self.client.tool_names if n not in self.disabled_names))

    def __len__(self) -> int:
        return len(self.tool_names)

    def get_definitions(self) -> list[dict[str, Any]]:
        base, client = self.base.get_definitions(), self.client.get_definitions()
        if self._sources is None or self._sources[0] is not base or self._sources[1] is not client:
            self._sources = base, client
            self._cached_definitions = base + [s for s in client if (n := self._schema_name(s)) not in self.disabled_names
                                                and not self.base.has(n)]
        assert self._cached_definitions is not None
        return self._cached_definitions


class SessionMCP:
    def __init__(self, bot: Nanobot, servers: list[object], cwd: Path) -> None:
        self.servers = client_servers(servers, cwd, bot.configured_mcp_server_names)
        registry = ToolRegistry()
        self.provider = MCPProvider(self.servers, registry)
        self.tools = _SessionTools(bot.tool_registry, registry)

    async def ready(self) -> ToolRegistry:
        await self.provider.connect()
        if self.provider.connected_server_names != self.servers.keys():
            raise RequestError.internal_error({"reason": "Could not connect to session MCP servers; check stderr"})
        return self.tools

    async def aclose(self) -> None:
        await self.provider.aclose()
