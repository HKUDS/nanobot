import json
from types import SimpleNamespace

import pytest
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.webui.client_contract import gateway_identity
from nanobot.webui.gateway_tokens import GatewayTokenStore
from nanobot.webui.ws_http import GatewayHTTPHandler


@pytest.mark.parametrize("can_stop", [False, True])
async def test_terminal_probe_is_private_stable_and_does_not_issue_credentials(can_stop):
    handler = object.__new__(GatewayHTTPHandler)
    handler.config = WebSocketConfig(token_issue_secret="fixture-secret")
    handler.tokens = GatewayTokenStore(max_tokens=0)
    handler.request_gateway_stop = (lambda: None) if can_stop else None
    connection = SimpleNamespace(remote_address=("127.0.0.1", 10000))
    request = Request("/webui/terminal", Headers({"Host": "127.0.0.1:8765"}))
    denied = await handler._handle_bootstrap(connection, request, terminal_probe=True)
    assert denied.status_code == 401
    request.headers["X-Nanobot-Auth"] = "fixture-secret"
    for _ in range(3):
        response = await handler._handle_bootstrap(connection, request, terminal_probe=True)
        assert response.status_code == 200
        identity = json.loads(response.body)
        assert identity == gateway_identity(handler.tokens.instance_id, can_stop_gateway=can_stop)
        assert ("webui.gateway-stop.v1" in identity["webui"]["capabilities"]) is can_stop
        assert "no-store" in response.headers["Cache-Control"]
    assert not handler.tokens.api_tokens and not handler.tokens.issued_tokens
    assert GatewayTokenStore().instance_id != handler.tokens.instance_id
