from __future__ import annotations

import gzip
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.webui.client_contract import gateway_identity
from nanobot.webui.gateway_tokens import GatewayTokenStore
from nanobot.webui.http_utils import JSONResponseMetrics, http_json_response
from nanobot.webui.ingress_policy import WebUIIngressPolicy
from nanobot.webui.ws_http import GatewayHTTPHandler


def test_http_json_response_compresses_large_payload_when_gzip_is_accepted() -> None:
    payload = {"message": "响应内容" * 2_000}
    metrics = JSONResponseMetrics()

    response = http_json_response(
        payload,
        accept_encoding="br, gzip; q=0.5",
        metrics=metrics,
    )

    assert response.headers["Content-Encoding"] == "gzip"
    assert response.headers["Vary"] == "Accept-Encoding"
    assert int(response.headers["Content-Length"]) == len(response.body)
    assert json.loads(gzip.decompress(response.body)) == payload
    assert metrics.gzip_enabled is True
    assert metrics.gzip_ms >= 0
    assert metrics.json_encode_ms >= 0
    assert metrics.response_bytes == len(response.body)


def test_http_json_response_preserves_identity_when_gzip_is_rejected() -> None:
    payload = {"message": "x" * 8_000}

    response = http_json_response(payload, accept_encoding="gzip;q=0, br")

    assert "Content-Encoding" not in response.headers
    assert response.headers["Vary"] == "Accept-Encoding"
    assert int(response.headers["Content-Length"]) == len(response.body)
    assert json.loads(response.body) == payload


def test_http_json_response_does_not_compress_small_payload() -> None:
    payload = {"ok": True}

    response = http_json_response(payload, accept_encoding="gzip")

    assert "Content-Encoding" not in response.headers
    assert response.headers["Vary"] == "Accept-Encoding"
    assert json.loads(response.body) == payload


def _oauth_handler(config: WebSocketConfig) -> GatewayHTTPHandler:
    handler = object.__new__(GatewayHTTPHandler)
    handler.config = config
    return handler


def test_mcp_oauth_callback_uses_configured_public_websocket_origin() -> None:
    handler = _oauth_handler(WebSocketConfig(path="/ws", public_ws_url="wss://agent.example/ws"))

    redirect_uri = handler._mcp_oauth_redirect_uri(Headers({"Host": "ignored.example"}))

    assert redirect_uri == "https://agent.example/auth/mcp/callback"


def test_mcp_oauth_callback_uses_safe_forwarded_request_origin() -> None:
    handler = _oauth_handler(WebSocketConfig(path="/ws", host="127.0.0.1", port=8765))

    redirect_uri = handler._mcp_oauth_redirect_uri(
        Headers({"Host": "nanobot.example:9443", "X-Forwarded-Proto": "https"})
    )

    assert redirect_uri == "https://nanobot.example:9443/auth/mcp/callback"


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


def _static_handler(static_dist_path: Path) -> GatewayHTTPHandler:
    handler = object.__new__(GatewayHTTPHandler)
    handler.static_dist_path = static_dist_path
    handler._log = MagicMock()
    return handler


def test_static_asset_serves_precompressed_gzip_variant(tmp_path) -> None:
    source = b"const message = 'hello';\n" * 200
    asset = tmp_path / "_app" / "immutable" / "app-abc123.js"
    asset.parent.mkdir(parents=True)
    asset.write_bytes(source)
    compressed = gzip.compress(source, mtime=0)
    asset.with_name(f"{asset.name}.gz").write_bytes(compressed)

    response = _static_handler(tmp_path)._serve_static(
        "/_app/immutable/app-abc123.js",
        accept_encoding="br, gzip; q=0.8",
    )

    assert response is not None
    assert response.headers["Content-Encoding"] == "gzip"
    assert response.headers["Vary"] == "Accept-Encoding"
    assert response.headers["Cache-Control"] == "public, max-age=31536000, immutable"
    assert response.headers["Content-Type"] == "application/javascript; charset=utf-8"
    assert int(response.headers["Content-Length"]) == len(compressed)
    assert gzip.decompress(response.body) == source


def test_static_asset_preserves_identity_when_gzip_is_rejected(tmp_path) -> None:
    source = b"body { color: black; }\n" * 200
    asset = tmp_path / "_app" / "immutable" / "app-abc123.css"
    asset.parent.mkdir(parents=True)
    asset.write_bytes(source)
    asset.with_name(f"{asset.name}.gz").write_bytes(gzip.compress(source, mtime=0))

    response = _static_handler(tmp_path)._serve_static(
        "/_app/immutable/app-abc123.css",
        accept_encoding="gzip;q=0, br",
    )

    assert response is not None
    assert "Content-Encoding" not in response.headers
    assert response.headers["Vary"] == "Accept-Encoding"
    assert response.body == source


def test_spa_fallback_uses_precompressed_index_without_long_term_cache(tmp_path) -> None:
    source = b"<!doctype html><div id='root'></div>" * 100
    index = tmp_path / "index.html"
    index.write_bytes(source)
    compressed = gzip.compress(source, mtime=0)
    index.with_name("index.html.gz").write_bytes(compressed)

    response = _static_handler(tmp_path)._serve_static(
        "/chat/example",
        accept_encoding="gzip",
    )

    assert response is not None
    assert response.headers["Content-Encoding"] == "gzip"
    assert response.headers["Cache-Control"] == "no-cache"
    assert gzip.decompress(response.body) == source


def test_only_hashed_files_are_kept_and_lost_ones_are_missing(tmp_path) -> None:
    (tmp_path / "index.html").write_text("<!doctype html>", encoding="utf-8")
    (tmp_path / "_app").mkdir()
    (tmp_path / "_app" / "version.json").write_text("{}", encoding="utf-8")
    handler = _static_handler(tmp_path)

    version = handler._serve_static("/_app/version.json")

    assert version is not None
    assert version.headers["Cache-Control"] == "no-cache"
    assert handler._serve_static("/_app/immutable/gone.js") is None


def test_text_limit_counts_utf8_bytes() -> None:
    policy = WebUIIngressPolicy()

    assert policy.validate_text("x" * policy.message.max_text_bytes) is None
    assert policy.validate_text("你" * 22_000) == "text_too_large"


def test_bootstrap_keeps_transport_and_business_limits_separate() -> None:
    policy = WebUIIngressPolicy()

    payload = policy.bootstrap_limits(max_frame_bytes=1_048_576)

    assert payload["transport"] == {
        "max_frame_bytes": 1_048_576,
        "envelope_reserve_bytes": 65_536,
    }
    assert payload["message"] == {"max_text_bytes": 65_536}
    assert payload["attachments"] == {
        "max_count": 4,
        "max_file_bytes": 6_291_456,
        "max_total_bytes": 25_165_824,
    }
    assert policy.minimum_full_policy_frame_bytes() < 36 * 1024 * 1024
