from collections.abc import Awaitable, Callable
from dataclasses import dataclass

MCP_OAUTH_CALLBACK_PATH = "/auth/mcp/callback"


@dataclass(frozen=True)
class MCPOAuthHandlers:
    redirect_uri: str
    redirect_handler: Callable[[str], Awaitable[None]]
    callback_handler: Callable[[], Awaitable[tuple[str, str | None]]]
    reset_credentials: bool = False
