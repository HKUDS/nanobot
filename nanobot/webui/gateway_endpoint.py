from __future__ import annotations

import hmac
from collections.abc import Callable
from http import HTTPStatus
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from websockets.asyncio.server import ServerConnection
from websockets.http11 import Request as WsRequest

from nanobot.runtime_admission import RuntimeMaintenanceError
from nanobot.webui.gateway_tokens import GatewayTokenStore
from nanobot.webui.http_utils import (
    all_forwarded_values_are_loopback,
    header_values,
    is_localhost,
    is_loopback_host,
    is_trusted_proxy_authenticated_request,
    normalize_config_path,
    parse_request_path,
    query_first,
    safe_host_header,
)
from nanobot.webui.ws_http import GatewayHTTPHandler

if TYPE_CHECKING:
    from nanobot.channels.websocket.runtime import WebSocketConfig

_ParsedOrigin = tuple[str, str, int]


def _parse_origin_value(raw: str) -> _ParsedOrigin | None:
    """Parse one HTTP Origin value into (scheme, host, port) or None if invalid."""
    value = raw.strip()
    if not value or value.lower() == "null" or any(ch.isspace() for ch in value):
        return None
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError:
        return None
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"} or not parsed.hostname:
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    if parsed.path or parsed.query or parsed.fragment:
        return None
    effective_port = port if port is not None else (443 if scheme == "https" else 80)
    if effective_port <= 0:
        return None
    return (scheme, parsed.hostname.lower(), effective_port)


def _extract_origin(headers: Any) -> tuple[bool, _ParsedOrigin | None]:
    """Return (origin_header_present, parsed_origin).

    Duplicate, empty, ``null``, or malformed Origin values return ``(True, None)``.
    """
    try:
        values = header_values(headers, "Origin")
    except Exception:
        return (True, None)
    if not values:
        return (False, None)
    if len(values) != 1:
        return (True, None)
    return (True, _parse_origin_value(values[0]))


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

    def _expected_gateway_origin(self, headers: Any) -> _ParsedOrigin | None:
        if self._config.public_ws_url:
            try:
                parsed = urlsplit(self._config.public_ws_url)
                port = parsed.port
            except ValueError:
                return None
            scheme = {"wss": "https", "ws": "http", "https": "https", "http": "http"}.get(
                parsed.scheme.lower(),
            )
            if not scheme or not parsed.hostname:
                return None
            effective_port = port if port is not None else (443 if scheme == "https" else 80)
            if effective_port <= 0:
                return None
            return (scheme, parsed.hostname.lower(), effective_port)

        try:
            hosts = header_values(headers, "Host")
            proto_values = header_values(headers, "X-Forwarded-Proto")
        except Exception:
            return None
        if len(hosts) != 1:
            return None
        host = safe_host_header(hosts[0])
        if not host:
            return None
        proto_tokens = [
            token.strip().lower()
            for raw in proto_values
            for token in raw.split(",")
            if token.strip()
        ]
        if any(token not in {"http", "https", "ws", "wss"} for token in proto_tokens):
            return None
        proto = proto_tokens[0] if proto_tokens else ""
        secure = proto in {"https", "wss"} or bool(self._config.ssl_certfile.strip())
        scheme = "https" if secure else "http"
        return _parse_origin_value(f"{scheme}://{host}")

    def _is_loopback_origin_allowed(
        self,
        connection: ServerConnection,
        headers: Any,
        origin_host: str,
    ) -> bool:
        if not is_loopback_host(origin_host) or not is_localhost(connection):
            return False
        try:
            hosts = header_values(headers, "Host")
        except Exception:
            return False
        if len(hosts) > 1 or (len(hosts) == 1 and not is_loopback_host(hosts[0])):
            return False
        return all_forwarded_values_are_loopback(headers)

    def authorize_websocket_handshake(
        self,
        connection: ServerConnection,
        query: dict[str, list[str]],
        headers: Any = None,
    ) -> Any:
        """Authorize a WebSocket upgrade and remember trusted WebUI connections."""
        hdrs: Any = headers if headers is not None else {}
        origin_present, origin = _extract_origin(hdrs)
        if origin_present and origin is None:
            return connection.respond(403, "Forbidden")

        if is_trusted_proxy_authenticated_request(connection, hdrs, self._config):
            if origin is not None:
                expected = self._expected_gateway_origin(hdrs)
                if expected is None or origin != expected:
                    return connection.respond(403, "Forbidden")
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

        if supplied and self.consume_issued_token(connection, supplied):
            return None

        if origin is not None and not self._is_loopback_origin_allowed(connection, hdrs, origin[1]):
            return connection.respond(403, "Forbidden")
        return None

    def consume_issued_token(self, connection: ServerConnection, token: str) -> bool:
        """Consume one issued token and record its WebUI audience when present."""
        audience = self._tokens.take_issued_token_audience(token)
        if audience == "webui":
            self.webui_connections.add(connection)
        return audience is not None

    def discard_connection(self, connection: ServerConnection) -> None:
        self.webui_connections.discard(connection)

    def clear(self) -> None:
        self.webui_connections.clear()
