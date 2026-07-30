from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from mcp.shared.auth import AuthorizationCodeResult

MCP_OAUTH_CALLBACK_PATH = "/auth/mcp/callback"


@dataclass(frozen=True)
class MCPOAuthHandlers:
    redirect_uri: str
    redirect_handler: Callable[[str], Awaitable[None]]
    callback_handler: Callable[[], Awaitable["AuthorizationCodeResult"]]
    reset_credentials: bool = False
