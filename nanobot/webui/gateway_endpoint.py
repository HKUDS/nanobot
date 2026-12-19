from __future__ import annotations

import hmac
from collections.abc import Callable
from http import HTTPStatus
from typing import TYPE_CHECKING, Any

from websockets.asyncio.server import ServerConnection
from websockets.http11 import Request as WsRequest

from nanobot.runtime_admission import RuntimeMaintenanceError
from nanobot.webui.gateway_tokens import GatewayTokenStore
from nanobot.webui.http_utils import (
    is_trusted_proxy_authenticated_request,
    normalize_config_path,
    parse_request_path,
    query_first,
)
from nanobot.webui.ws_http import GatewayHTTPHandler

if TYPE_CHECKING:
    from nanobot.channels.websocket.runtime import WebSocketConfig


def is_websocket_upgrade(request: WsRequest) -> bool:
    """Return whether a request contains a complete WebSocket upgrade handshake."""
    upgrade = request.headers.get("Upgrade") or request.headers.get("upgrade")
    connection = request.headers.get("Connection") or request.headers.get("connection")
    return bool(
        upgrade
        and "websocket" in upgrade.lower()
        and connection
        and "upgrade" in connection.lower()
    )


class WebUIGatewayEndpoint:
    """Compose HTTP routing and WebSocket authentication on one listener."""

    def __init__(
        self,
        *,
        config: WebSocketConfig,
        http: GatewayHTTPHandler,
        tokens: GatewayTokenStore,
    ) -> None:
        self._config = config
        self._http = http
        self._tokens = tokens
        self.webui_connections: set[ServerConnection] = set()
        self._device_connections: dict[str, set[ServerConnection]] = {}
        self._connection_device: dict[ServerConnection, str] = {}

    async def process_request(
        self,
        connection: ServerConnection,
        request: WsRequest,
        *,
        is_allowed: Callable[[str], bool],
    ) -> Any:
        """Route one listener request to a WS handshake or the HTTP application."""
        try:
            self._http.bus.admission.check()
        except RuntimeMaintenanceError:
            return connection.respond(HTTPStatus.SERVICE_UNAVAILABLE, "Gateway update is being verified. Retry shortly.\n")
        got, query = parse_request_path(request.path)
        expected_ws = normalize_config_path(self._config.path)
        if got == expected_ws and is_websocket_upgrade(request):
            terminal_version = query_first(query, "terminal_protocol")
            if terminal_version is not None and (
                terminal_version != "1"
                or query_first(query, "terminal_instance") != self._tokens.instance_id
            ):
                return connection.respond(409, "Terminal instance or protocol changed")
            client_id = query_first(query, "client_id") or ""
            if len(client_id) > 128:
                client_id = client_id[:128]
            if not is_allowed(client_id):
                return connection.respond(403, "Forbidden")
            return self.authorize_websocket_handshake(connection, query, request.headers)
        return await self._http.dispatch(connection, request)

    def authorize_websocket_handshake(
        self,
        connection: ServerConnection,
        query: dict[str, list[str]],
        headers: Any = None,
    ) -> Any:
        """Authorize a WebSocket upgrade and remember trusted WebUI connections."""
        if is_trusted_proxy_authenticated_request(connection, headers or {}, self._config):
            self.webui_connections.add(connection)
            return None

        supplied = query_first(query, "token")
        static_token = self._config.token.strip()
        if static_token:
            if supplied and hmac.compare_digest(supplied, static_token):
                return None
            if supplied and self.consume_issued_token(connection, supplied):
                return None
            return connection.respond(401, "Unauthorized")

        if self._config.websocket_requires_token:
            if supplied and self.consume_issued_token(connection, supplied):
                return None
            return connection.respond(401, "Unauthorized")

        if supplied:
            self.consume_issued_token(connection, supplied)
        return None

    def consume_issued_token(self, connection: ServerConnection, token: str) -> bool:
        """Consume one issued token and record its WebUI audience when present."""
        grant = self._tokens.take_issued_token_grant(token)
        if grant is None:
            return False
        audience, device_id = grant
        if audience == "webui":
            self.webui_connections.add(connection)
        if device_id:
            self._connection_device[connection] = device_id
            self._device_connections.setdefault(device_id, set()).add(connection)
        return True

    async def close_device_connections(self, device_id: str) -> None:
        connections = tuple(self._device_connections.pop(device_id, ()))
        for conn in connections:
            self._connection_device.pop(conn, None)
            self.webui_connections.discard(conn)
            try:
                await conn.close(code=4001, reason="device_revoked")
            except Exception:
                pass

    def discard_connection(self, connection: ServerConnection) -> None:
        self.webui_connections.discard(connection)
        device_id = self._connection_device.pop(connection, None)
        if device_id:
            group = self._device_connections.get(device_id)
            if group is not None:
                group.discard(connection)
                if not group:
                    self._device_connections.pop(device_id, None)

    def clear(self) -> None:
        self.webui_connections.clear()
        self._device_connections.clear()
        self._connection_device.clear()
