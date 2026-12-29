from __future__ import annotations

import asyncio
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
    mobile_transport_allowed,
    normalize_config_path,
    parse_request_path,
    query_first,
)
from nanobot.webui.ws_http import GatewayHTTPHandler

if TYPE_CHECKING:
    from nanobot.channels.websocket.runtime import WebSocketConfig


_DEVICE_CLOSE_TIMEOUT_S = 2


def is_websocket_upgrade(request: WsRequest) -> bool:
    upgrade = request.headers.get("Upgrade") or request.headers.get("upgrade")
    connection = request.headers.get("Connection") or request.headers.get("connection")
    return bool(
        upgrade
        and "websocket" in upgrade.lower()
        and connection
        and "upgrade" in connection.lower()
    )


class WebUIGatewayEndpoint:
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
        self._connection_device: dict[ServerConnection, str] = {}

    async def process_request(
        self,
        connection: ServerConnection,
        request: WsRequest,
        *,
        is_allowed: Callable[[str], bool],
    ) -> Any:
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
        if is_trusted_proxy_authenticated_request(connection, headers or {}, self._config):
            self.webui_connections.add(connection)
            return None

        supplied = query_first(query, "token")
        static_token = self._config.token.strip()
        if static_token:
            if supplied and hmac.compare_digest(supplied, static_token):
                return None
            if supplied and self.consume_issued_token(connection, supplied, headers):
                return None
            return connection.respond(401, "Unauthorized")

        if self._config.websocket_requires_token:
            if supplied and self.consume_issued_token(connection, supplied, headers):
                return None
            return connection.respond(401, "Unauthorized")

        if supplied:
            self.consume_issued_token(connection, supplied, headers)
        return None

    def is_device(self, connection: ServerConnection) -> bool:
        return connection in self._connection_device

    def consume_issued_token(self, connection: ServerConnection, token: str, headers: Any = None) -> bool:
        grant = self._tokens.take_issued_token_grant(token)
        if grant is None:
            return False
        if grant.device_id and not mobile_transport_allowed(
            connection.remote_address, headers, tls=bool(self._config.ssl_certfile),
        ):
            return False
        if grant.audience == "webui":
            self.webui_connections.add(connection)
        if grant.device_id:
            self._connection_device[connection] = grant.device_id
        return True

    async def sign_out_devices(self, device_ids: set[str]) -> None:
        self._tokens.revoke_device_tokens(device_ids)
        connections = [conn for conn, did in self._connection_device.items() if did in device_ids]
        for conn in connections:
            self.discard_connection(conn)
        await asyncio.gather(*(self._hang_up(conn) for conn in connections))

    @staticmethod
    async def _hang_up(connection: ServerConnection) -> None:
        """A phone that has gone silent must neither keep its connection nor hold up the others."""
        try:
            async with asyncio.timeout(_DEVICE_CLOSE_TIMEOUT_S):
                await connection.close(code=4001, reason="device_revoked")
        except Exception:
            connection.transport.abort()

    async def end_removed_devices(self) -> None:
        """Sign out devices that another process removed: `nanobot mobile revoke` only changes the store."""
        device_ids = self._tokens.device_ids()
        device_ids.update(self._connection_device.values())
        if not device_ids:
            return
        removed = await asyncio.to_thread(self._http.mobile_devices.removed_devices, device_ids)
        if removed:
            await self.sign_out_devices(removed)

    def discard_connection(self, connection: ServerConnection) -> None:
        self.webui_connections.discard(connection)
        self._connection_device.pop(connection, None)

    def clear(self) -> None:
        self.webui_connections.clear()
        self._connection_device.clear()
