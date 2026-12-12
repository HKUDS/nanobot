import asyncio
import json
import random
import shlex
import socket
import sqlite3
import time
from contextlib import suppress
from pathlib import Path
from threading import Event, Timer
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from pydantic_core import ValidationError

from nanobot.agent.skills import SkillsLoader
from nanobot.bus.events import OutboundMessage
from nanobot.channels.base import BaseChannel
from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.config.loader import load_config, save_config
from nanobot.cron.service import CronService
from nanobot.cron.types import CronJob, CronPayload, CronRunResult, CronSchedule
from nanobot.optional_features import InstallResult
from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY
from nanobot.session.automation_spec import PendingAutomationLookup
from nanobot.session.manager import Session, SessionManager
from nanobot.session.session_handles import SessionHandleResolver
from nanobot.triggers.local_store import LocalTriggerStore
from nanobot.webui.gateway_services import GatewayServices, build_gateway_services
from nanobot.webui.mutation import MutationResult
from nanobot.webui.settings_contracts import MutationParams
from nanobot.webui.transcript import append_transcript_object

from .ws_test_client import InProcessHttpChannel
from .ws_test_client import http_get as _http_get

_PORT = 29900


@pytest.fixture(autouse=True)
def _isolate_runtime_data(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")


class _MatrixChannel(BaseChannel):
    name = "matrix"
    display_name = "Matrix"

    @classmethod
    def default_config(cls) -> dict[str, Any]:
        return {"enabled": False, "allowFrom": []}

    async def start(self) -> None:
        pass

    async def stop(self) -> None:
        pass

    async def send(self, msg: OutboundMessage) -> None:
        pass


class _FakeConn:
    """Minimal connection stub with a configurable remote_address."""

    def __init__(self, remote_address: tuple[str, int]):
        self.remote_address = remote_address

    def respond(self, status: int, body: str) -> Any:
        from nanobot.webui.http_utils import http_response

        return http_response(body.encode("utf-8"), status=status)


class _FakeReq:
    """Minimal request stub with configurable headers."""

    def __init__(self, headers: dict[str, str] | None = None, *, path: str = "/"):
        self.headers = headers or {}
        self.path = path


_REMOTE = _FakeConn(("192.168.1.5", 12345))
_LOCAL = _FakeConn(("127.0.0.1", 12345))
_NO_HEADERS = _FakeReq()
_LOCAL_BROWSER_REQ = _FakeReq({"Host": "127.0.0.1:8765"})


def _free_port() -> int:
    for _ in range(100):
        port = random.randint(30_000, 60_000)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind(("127.0.0.1", port))
            except OSError:
                continue
            return port
    raise RuntimeError("could not find a free localhost port")


def _make_handler(
    cfg: dict[str, Any] | WebSocketConfig,
    bus: Any,
    *,
    session_manager: SessionManager | None = None,
    static_dist_path: Path | None = None,
    workspace_path: Path | None = None,
    runtime_model_name: Any | None = None,
    cron_service: CronService | None = None,
    local_trigger_store: LocalTriggerStore | None = None,
    pending_automations_for_session: PendingAutomationLookup | None = None,
    channel_feature_action: Any | None = None,
    channel_runtime_status: Any | None = None,
    mcp_reload: Any | None = None,
    recovery_action: Any | None = None,
) -> GatewayServices:
    config = WebSocketConfig.model_validate(cfg) if isinstance(cfg, dict) else cfg
    workspace = workspace_path or Path.cwd()
    return build_gateway_services(
        config=config,
        bus=bus,
        session_manager=session_manager,
        static_dist_path=static_dist_path,
        workspace_path=workspace,
        default_restrict_to_workspace=False,
        runtime_model_name=runtime_model_name,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
        cron_service=cron_service,
        local_trigger_store=local_trigger_store,
        pending_automations_for_session=pending_automations_for_session,
        channel_feature_action=channel_feature_action,
        channel_runtime_status=channel_runtime_status,
        mcp_reload=mcp_reload,
        recovery_action=recovery_action,
    )


def _ch(
    bus: Any,
    *,
    session_manager: SessionManager | None = None,
    static_dist_path: Path | None = None,
    workspace_path: Path | None = None,
    port: int = _PORT,
    runtime_model_name: Any | None = None,
    cron_service: CronService | None = None,
    local_trigger_store: LocalTriggerStore | None = None,
    pending_automations_for_session: PendingAutomationLookup | None = None,
    channel_feature_action: Any | None = None,
    channel_runtime_status: Any | None = None,
    mcp_reload: Any | None = None,
    recovery_action: Any | None = None,
    **extra: Any,
) -> WebSocketChannel:
    cfg: dict[str, Any] = {
        "enabled": True,
        "allowFrom": ["*"],
        "host": "127.0.0.1",
        "port": port,
        "path": "/",
        "websocketRequiresToken": False,
    }
    cfg.update(extra)
    gateway = _make_handler(
        cfg, bus,
        session_manager=session_manager,
        static_dist_path=static_dist_path,
        workspace_path=workspace_path,
        runtime_model_name=runtime_model_name,
        cron_service=cron_service,
        local_trigger_store=local_trigger_store,
        pending_automations_for_session=pending_automations_for_session,
        channel_feature_action=channel_feature_action,
        channel_runtime_status=channel_runtime_status,
        mcp_reload=mcp_reload,
        recovery_action=recovery_action,
    )
    return InProcessHttpChannel(cfg, bus, gateway=gateway)


@pytest.fixture()
def bus() -> MagicMock:
    b = MagicMock()
    b.publish_inbound = AsyncMock()
    return b


def _seed_session(workspace: Path, key: str = "websocket:test") -> SessionManager:
    sm = SessionManager(workspace)
    s = Session(key=key)
    s.add_message("user", "hi")
    s.add_message("assistant", "hello back")
    sm.save(s)
    return sm


def _seed_many(workspace: Path, keys: list[str]) -> SessionManager:
    sm = SessionManager(workspace)
    for k in keys:
        s = Session(key=k)
        s.add_message("user", f"hi from {k}")
        sm.save(s)
    return sm


def _stub_matrix_feature(
    monkeypatch: pytest.MonkeyPatch,
    config_path: Path,
    *,
    deps: list[str] | None = None,
    installed: bool = True,
    install_calls: list[str] | None = None,
    channels: list[str] | None = None,
) -> None:
    from nanobot.channels.plugin import ChannelPlugin, load_channel_package

    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)
    requested = channels or ["matrix"]
    matrix = ChannelPlugin(
        name="matrix",
        display_name="Matrix",
        runtime=f"{__name__}:_MatrixChannel",
        dependencies=("matrix-nio>=0.25.2",),
    )
    plugins = {"matrix": matrix}
    if "websocket" in requested:
        websocket = load_channel_package("websocket")
        assert websocket is not None
        plugins["websocket"] = websocket
    monkeypatch.setattr(
        "nanobot.channels.registry.discover_plugins",
        lambda enabled_names=None: {
            name: plugin
            for name, plugin in plugins.items()
            if enabled_names is None or name in enabled_names
        },
    )
    monkeypatch.setattr(
        "nanobot.optional_features.optional_dependency_groups",
        lambda: {"matrix": deps if deps is not None else []},
    )
    monkeypatch.setattr("nanobot.optional_features.extra_installed", lambda _name, _deps: installed)
    if install_calls is not None:
        monkeypatch.setattr(
            "nanobot.optional_features.install_extra",
            lambda name, _deps, *, runner: install_calls.append(name)
            or InstallResult(True, f"{name} support", ["python", "-m", "pip", "install", name]),
        )


def _trusted_proxy_config(
    cidrs: list[str] | None = None,
    *,
    assertion_header: str = "Cf-Access-Jwt-Assertion",
) -> dict[str, Any]:
    return {
        "trustedProxyAuth": {
            "trustedPeerCidrs": cidrs or ["127.0.0.1/32"],
            "assertionHeader": assertion_header,
        }
    }


async def _webui_mutate(
    channel: WebSocketChannel,
    action: str,
    payload: dict[str, Any] | None = None,
    *,
    headers: dict[str, str] | None = None,
    connection: _FakeConn = _LOCAL,
) -> MutationResult:
    request_headers = {"Host": "127.0.0.1:8765", **(headers or {})}
    mutation_connection = _FakeConn(connection.remote_address)
    mutation_connection.request = _FakeReq(request_headers)
    return await channel.gateway.http.dispatch_webui_mutation(
        mutation_connection,
        action,
        payload or {},
    )


# ---------------------------------------------------------------------------
# Group 1: Bootstrap, Localhost, Auth, Wildcard Hosts, Model Name, Trusted Proxy
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_bootstrap_localhost_tokens_model_name_and_token_pool(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Full localhost HTTP bootstrap payload, headers, limits, and distinct tokens
    port = _free_port()
    channel = _ch(bus, session_manager=_seed_session(tmp_path), port=port, maxMessageBytes=1_048_576)
    server_task = asyncio.create_task(channel.start())
    try:
        resp = await _http_get(f"http://127.0.0.1:{port}/webui/bootstrap")
        assert resp.status_code == 200
        assert resp.headers["Cache-Control"] == "no-store"
        body = resp.json()
        assert body["token"].startswith("nbwt_")
        assert channel.gateway.tokens.issued_token_audiences[body["token"]] == "webui"
        assert body["api_token"].startswith("nbwt_")
        assert body["api_token"] != body["token"]
        assert body["ws_path"] == "/"
        assert body["ws_url"] == f"ws://127.0.0.1:{port}/"
        assert body["expires_in"] > 0
        assert body["limits"] == {
            "transport": {"max_frame_bytes": 1_048_576, "envelope_reserve_bytes": 65_536},
            "message": {"max_text_bytes": 65_536},
            "attachments": {"max_count": 4, "max_file_bytes": 6_291_456, "max_total_bytes": 25_165_824},
        }
        assert "max_message_bytes" not in body
        assert isinstance(body.get("model_name"), str)
    finally:
        await channel.stop()
        await server_task

    # 2. Localhost without auth, authenticated secret, and static token all issue distinct tokens
    for extra_cfg, conn, req in (
        ({"host": "127.0.0.1"}, _LOCAL, _LOCAL_BROWSER_REQ),
        ({"host": "127.0.0.1", "tokenIssueSecret": "s3cret"}, _LOCAL, _FakeReq({"Authorization": "Bearer s3cret"})),
        ({"host": "0.0.0.0", "token": "static-tok"}, _REMOTE, _FakeReq({"Authorization": "Bearer static-tok"})),
    ):
        ch = _ch(bus, **extra_cfg)
        r = await ch.gateway.http._handle_bootstrap(conn, req)
        assert r.status_code == 200
        b = json.loads(r.body)
        assert b["token"].startswith("nbwt_") and b["api_token"].startswith("nbwt_")
        assert b["api_token"] != b["token"]
        assert not ch.gateway.tokens.check_api_token(_FakeReq({"Authorization": f"Bearer {b['token']}"}))
        assert ch.gateway.tokens.check_api_token(_FakeReq({"Authorization": f"Bearer {b['api_token']}"}))

    # 3. Runtime model name preference & fallback (trimmed / empty / raising)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.ws_http._default_model_name_from_config", lambda _config_path=None: "from-disk")

        def boom():
            raise RuntimeError("resolver failed")

        for resolver, expected in (
            (lambda: "  live/model  ", "live/model"),
            (lambda: "   ", "from-disk"),
            (boom, "from-disk"),
        ):
            ch_m = _ch(bus, host="127.0.0.1", runtime_model_name=resolver)
            r = await ch_m.gateway.http._handle_bootstrap(_LOCAL, _LOCAL_BROWSER_REQ)
            assert r.status_code == 200 and json.loads(r.body)["model_name"] == expected

    # 4. API token pool purges expired tokens while keeping live tokens
    ch_pool = _ch(bus, session_manager=_seed_session(tmp_path / "pool"), port=_free_port())
    ch_pool.gateway.tokens.api_tokens["expired"] = time.monotonic() - 1
    ch_pool.gateway.tokens.api_tokens["live"] = time.monotonic() + 60
    assert ch_pool.gateway.tokens.check_api_token(_FakeReq({"Authorization": "Bearer expired"}, path="/api/sessions")) is False
    assert ch_pool.gateway.tokens.check_api_token(_FakeReq({"Authorization": "Bearer live"}, path="/api/sessions")) is True


@pytest.mark.asyncio
async def test_bootstrap_auth_enforcement_urls_and_wildcard_hosts(bus: MagicMock) -> None:
    from nanobot.webui.http_utils import is_local_browser_request

    # Wildcard IPv4/IPv6 host validation
    for host in ("0.0.0.0", "::"):
        with pytest.raises(ValidationError, match="token"):
            _ch(bus, host=host)
    assert _ch(bus, host="0.0.0.0", token="my-token").config.host == "0.0.0.0"
    assert _ch(bus, host="0.0.0.0", tokenIssueSecret="s3cret").config.host == "0.0.0.0"
    assert _ch(bus, host="0.0.0.0", **_trusted_proxy_config()).config.host == "0.0.0.0"

    ch_v6 = _ch(bus, host="::", tokenIssueSecret="s3cret")
    r_v6 = await ch_v6.gateway.http._handle_bootstrap(_REMOTE, _FakeReq({"X-Nanobot-Auth": "s3cret"}))
    assert r_v6.status_code == 200
    assert json.loads(r_v6.body)["ws_url"] == f"ws://[::1]:{ch_v6.config.port}/"

    # WS URL derivation: forwarded https host, configured publicWsUrl, and path mismatch validation
    ch_fwd = _ch(bus, host="127.0.0.1", port=29931, tokenIssueSecret="s3cret")
    r_fwd = await ch_fwd.gateway.http._handle_bootstrap(
        _LOCAL, _FakeReq({"Authorization": "Bearer s3cret", "Host": "nanobot.example", "X-Forwarded-Proto": "https"}),
    )
    assert r_fwd.status_code == 200 and json.loads(r_fwd.body)["ws_url"] == "wss://nanobot.example/"

    ch_pub = _ch(bus, host="127.0.0.1", port=29931, tokenIssueSecret="s3cret", publicWsUrl="wss://claw.wasapi.xyz/")
    r_pub = await ch_pub.gateway.http._handle_bootstrap(
        _LOCAL, _FakeReq({"Authorization": "Bearer s3cret", "Host": "127.0.0.1:29931", "X-Forwarded-Proto": "https"}),
    )
    assert r_pub.status_code == 200 and json.loads(r_pub.body)["ws_url"] == "wss://claw.wasapi.xyz/"

    with pytest.raises(ValidationError, match="publicWsUrl path must match path"):
        WebSocketConfig.model_validate({"path": "/socket", "publicWsUrl": "wss://claw.wasapi.xyz/"})

    # Unauthenticated bootstrap rejects remote peers, reverse-proxy headers, and forged forwarding headers
    ch_local = _ch(bus, host="127.0.0.1")
    assert (await ch_local.gateway.http._handle_bootstrap(_REMOTE, _NO_HEADERS)).status_code == 403
    assert (await ch_local.gateway.http._handle_bootstrap(_LOCAL, _FakeReq({"Host": "nanobot.example", "X-Forwarded-For": "203.0.113.42"}))).status_code == 403
    assert (await ch_local.gateway.http._handle_bootstrap(
        _REMOTE, _FakeReq({"Host": "nanobot.example", "X-Forwarded-For": "127.0.0.1", "Forwarded": "for=127.0.0.1", "X-Real-IP": "127.0.0.1"}),
    )).status_code == 403

    # Secret enforcement across remote/localhost/Bearer/X-Nanobot-Auth
    ch_sec = _ch(bus, host="0.0.0.0", tokenIssueSecret="s3cret")
    assert (await ch_sec.gateway.http._handle_bootstrap(_REMOTE, _FakeReq({"Authorization": "Bearer wrong"}))).status_code == 401
    assert (await ch_sec.gateway.http._handle_bootstrap(_LOCAL, _NO_HEADERS)).status_code == 401
    r_ok = await ch_sec.gateway.http._handle_bootstrap(_REMOTE, _FakeReq({"Authorization": "Bearer s3cret"}))
    assert r_ok.status_code == 200 and json.loads(r_ok.body)["token"].startswith("nbwt_")
    assert (await ch_sec.gateway.http._handle_bootstrap(_REMOTE, _FakeReq({"X-Nanobot-Auth": "s3cret"}))).status_code == 200

    # Local browser request detection
    from email.message import Message

    from websockets.datastructures import Headers

    assert is_local_browser_request(_LOCAL, {"Host": "127.0.0.1:8765"}) is True
    assert is_local_browser_request(_LOCAL, {"Host": "localhost:8765"}) is True
    assert is_local_browser_request(_LOCAL, {"Host": "localhost:8765", "X-Forwarded-For": "127.0.0.1"}) is True
    msg_headers = Message()
    msg_headers["Host"] = "127.0.0.1:8765"
    assert is_local_browser_request(_LOCAL, msg_headers) is True
    assert is_local_browser_request(_REMOTE, {"Host": "127.0.0.1:8765"}) is False
    assert is_local_browser_request(_LOCAL, {"Host": "nanobot.example"}) is False
    assert is_local_browser_request(_LOCAL, {"Host": "127.0.0.1:8765", "X-Forwarded-For": "203.0.113.42"}) is False
    assert is_local_browser_request(_LOCAL, {"Host": "127.0.0.1:8765", "X-Forwarded-Host": "nanobot.example"}) is False
    assert is_local_browser_request(_LOCAL, {"Host": "127.0.0.1:8765", "Forwarded": "for=203.0.113.42;host=nanobot.example"}) is False

    # Duplicate or tokenless forwarding headers must fail closed on real websockets Headers
    for bad_headers in (
        Headers([("Host", "127.0.0.1:8765"), ("X-Forwarded-For", "1.2.3.4"), ("X-Forwarded-For", "203.0.113.42")]),
        Headers([("Host", "127.0.0.1:8765"), ("X-Forwarded-For", "127.0.0.1"), ("X-Forwarded-For", "203.0.113.42")]),
        Headers([("Host", "127.0.0.1:8765"), ("X-Real-IP", "1.2.3.4"), ("X-Real-IP", "203.0.113.42")]),
        Headers([("Host", "127.0.0.1:8765"), ("X-Forwarded-Host", "evil.example"), ("X-Forwarded-Host", "other.example")]),
        Headers([("Host", "127.0.0.1:8765"), ("Forwarded", "for=1.2.3.4"), ("Forwarded", "for=203.0.113.42")]),
        Headers([("Host", "127.0.0.1:8765"), ("Forwarded", "proto=https")]),
        Headers([("Host", "127.0.0.1:8765"), ("Forwarded", "by=127.0.0.1;proto=https")]),
        Headers([("Host", "127.0.0.1:8765"), ("Host", "127.0.0.1:8765")]),
    ):
        assert is_local_browser_request(_LOCAL, bad_headers) is False
        assert (await ch_local.gateway.http._handle_bootstrap(_LOCAL, _FakeReq(bad_headers))).status_code == 403

    # End-to-end wire HTTP request with duplicate X-Forwarded-For against live listener
    wire_port = _free_port()
    wire_cfg = {
        "enabled": True,
        "allowFrom": ["*"],
        "host": "127.0.0.1",
        "port": wire_port,
        "path": "/",
        "websocketRequiresToken": False,
    }
    wire_ch = WebSocketChannel(wire_cfg, bus, gateway=_make_handler(wire_cfg, bus))
    wire_task = asyncio.create_task(wire_ch.start())
    try:
        deadline = asyncio.get_running_loop().time() + 2.0
        while True:
            try:
                reader, writer = await asyncio.open_connection("127.0.0.1", wire_port)
                break
            except OSError:
                if asyncio.get_running_loop().time() >= deadline:
                    raise
                await asyncio.sleep(0.01)
        try:
            writer.write(
                f"GET /webui/bootstrap HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{wire_port}\r\n"
                f"X-Forwarded-For: 1.2.3.4\r\n"
                f"X-Forwarded-For: 203.0.113.42\r\n"
                f"Connection: close\r\n\r\n".encode("ascii")
            )
            await writer.drain()
            raw_resp = await asyncio.wait_for(reader.read(4096), timeout=2.0)
            assert raw_resp.startswith(b"HTTP/1.1 403 ")
        finally:
            writer.close()
            with suppress(Exception):
                await writer.wait_closed()
    finally:
        await wire_ch.stop()
        await wire_task


@pytest.mark.asyncio
async def test_trusted_proxy_auth_validation_and_request_authorization(bus: MagicMock) -> None:
    from nanobot.webui.http_utils import is_trusted_proxy_authenticated_request

    # Requires non-empty assertion and rejects untrusted peer spoofing
    ch = _ch(bus, **_trusted_proxy_config())
    for assertion in (None, "", "   "):
        headers = {"Cf-Access-Jwt-Assertion": assertion} if assertion is not None else {}
        assert (await ch.gateway.http._handle_bootstrap(_LOCAL, _FakeReq(headers))).status_code == 403
    assert (await ch.gateway.http._handle_bootstrap(_REMOTE, _FakeReq({"Cf-Access-Jwt-Assertion": "spoofed"}))).status_code == 403

    # Bootstrap returns no tokens and never logs or echoes assertion
    assertion = "opaque-upstream-assertion"
    log = MagicMock()
    ch.gateway.http._log = log
    resp = await ch.gateway.http._handle_bootstrap(
        _LOCAL,
        _FakeReq({
            "Host": "nanobot.example", "X-Forwarded-For": "203.0.113.42",
            "Forwarded": "for=203.0.113.42;host=nanobot.example",
            "X-Real-IP": "203.0.113.42", "X-Forwarded-Host": "nanobot.example",
            "Cf-Access-Jwt-Assertion": assertion,
        }),
    )
    assert resp.status_code == 200
    body_text = resp.body.decode()
    assert assertion not in body_text and assertion not in repr(log.mock_calls)
    payload = json.loads(body_text)
    assert "token" not in payload and "api_token" not in payload and payload["ws_path"] == "/"

    # Authorizes REST (reaches 503 when session_manager is absent) and WebSocket without tokens
    rest = await ch.gateway.http.dispatch(
        _LOCAL, _FakeReq({"Host": "nanobot.example", "Cf-Access-Jwt-Assertion": "present"}, path="/api/sessions"),
    )
    assert rest.status_code == 503
    assert ch.gateway.endpoint.authorize_websocket_handshake(_LOCAL, {}, {"Cf-Access-Jwt-Assertion": "present"}) is None
    assert _LOCAL in ch._webui_connections

    # Bypasses bootstrap secret when trusted proxy auth is configured
    ch_both = _ch(bus, tokenIssueSecret="route-secret", **_trusted_proxy_config())
    r_both = await ch_both.gateway.http._handle_bootstrap(_LOCAL, _FakeReq({"Cf-Access-Jwt-Assertion": "present"}))
    assert r_both.status_code == 200
    p_both = json.loads(r_both.body)
    assert "token" not in p_both and "api_token" not in p_both

    # IP version matching and IPv4-mapped IPv6 peers
    for peer, cidr in (
        ("127.0.0.1", "127.0.0.1/32"),
        ("::1", "::1/128"),
        ("::ffff:127.0.0.1", "127.0.0.0/24"),
        ("127.0.0.1", "::ffff:127.0.0.0/120"),
    ):
        cfg = WebSocketConfig.model_validate(_trusted_proxy_config([cidr]))
        assert is_trusted_proxy_authenticated_request(_FakeConn((peer, 12345)), {"Cf-Access-Jwt-Assertion": "present"}, cfg)

    # Rejects invalid/universal CIDRs and proxy-generated routing headers
    for bad_cidr in ("not-a-cidr", "0.0.0.0/0", "::/0", "::/1", "::ffff:0:0/96"):
        with pytest.raises(ValidationError):
            WebSocketConfig.model_validate(_trusted_proxy_config([bad_cidr]))
    for bad_header in ("Host", "Forwarded", "X-Forwarded-For", "X-Real-IP", "CF-Connecting-IP"):
        with pytest.raises(ValidationError, match="proxy-generated"):
            WebSocketConfig.model_validate(_trusted_proxy_config(assertion_header=bad_header))

    # WebSocket Origin validation under trusted_proxy_auth (SNA-02)
    from websockets.datastructures import Headers
    from websockets.http11 import Request as WsRequest

    ch_proxy_pub = _ch(bus, publicWsUrl="wss://nanobot.example/", **_trusted_proxy_config())
    for bad_origin_headers in (
        Headers([("Cf-Access-Jwt-Assertion", "present"), ("Origin", "https://evil.example")]),
        Headers([("Cf-Access-Jwt-Assertion", "present"), ("Origin", "http://nanobot.example")]),
        Headers([("Cf-Access-Jwt-Assertion", "present"), ("Origin", "null")]),
        Headers([("Cf-Access-Jwt-Assertion", "present"), ("Origin", "https://nanobot.example/path")]),
        Headers([
            ("Cf-Access-Jwt-Assertion", "present"),
            ("Origin", "https://nanobot.example"),
            ("Origin", "https://evil.example"),
        ]),
    ):
        conn = _FakeConn(("127.0.0.1", 23456))
        rejected = ch_proxy_pub.gateway.endpoint.authorize_websocket_handshake(conn, {}, bad_origin_headers)
        assert rejected is not None and rejected.status_code == 403
        assert conn not in ch_proxy_pub._webui_connections

    good_pub_conn = _FakeConn(("127.0.0.1", 23457))
    assert ch_proxy_pub.gateway.endpoint.authorize_websocket_handshake(
        good_pub_conn,
        {},
        Headers([("Cf-Access-Jwt-Assertion", "present"), ("Origin", "https://nanobot.example")]),
    ) is None
    assert good_pub_conn in ch_proxy_pub._webui_connections

    # Same-origin derivation from Host + X-Forwarded-Proto when publicWsUrl is unset (via process_request WS upgrade)
    ch_proxy_host = _ch(bus, **_trusted_proxy_config())
    bad_ws_conn = _FakeConn(("127.0.0.1", 23458))
    bad_ws_req = WsRequest(
        "/",
        Headers([
            ("Host", "nanobot.example"),
            ("X-Forwarded-Proto", "https"),
            ("Upgrade", "websocket"),
            ("Connection", "Upgrade"),
            ("Cf-Access-Jwt-Assertion", "present"),
            ("Origin", "https://evil.example"),
        ]),
    )
    bad_ws_resp = await ch_proxy_host.gateway.endpoint.process_request(
        bad_ws_conn, bad_ws_req, is_allowed=lambda _: True,
    )
    assert bad_ws_resp is not None and bad_ws_resp.status_code == 403
    assert bad_ws_conn not in ch_proxy_host._webui_connections

    good_ws_conn = _FakeConn(("127.0.0.1", 23459))
    good_ws_req = WsRequest(
        "/",
        Headers([
            ("Host", "nanobot.example"),
            ("X-Forwarded-Proto", "https"),
            ("Upgrade", "websocket"),
            ("Connection", "Upgrade"),
            ("Cf-Access-Jwt-Assertion", "present"),
            ("Origin", "https://nanobot.example"),
        ]),
    )
    assert await ch_proxy_host.gateway.endpoint.process_request(
        good_ws_conn, good_ws_req, is_allowed=lambda _: True,
    ) is None
    assert good_ws_conn in ch_proxy_host._webui_connections

    # Tokenless localhost mode rejects cross-origin/null/duplicate Origins while allowing CLI & loopback
    ch_tokenless = _ch(bus, host="127.0.0.1", websocketRequiresToken=False)
    for bad_local_headers in (
        Headers([("Host", "127.0.0.1:29900"), ("Origin", "https://evil.example")]),
        Headers([("Host", "127.0.0.1:29900"), ("Origin", "null")]),
        Headers([
            ("Host", "127.0.0.1:29900"),
            ("Origin", "http://127.0.0.1:29900"),
            ("Origin", "http://127.0.0.1:5173"),
        ]),
    ):
        resp = ch_tokenless.gateway.endpoint.authorize_websocket_handshake(_LOCAL, {}, bad_local_headers)
        assert resp is not None and resp.status_code == 403

    assert ch_tokenless.gateway.endpoint.authorize_websocket_handshake(
        _LOCAL, {}, Headers([("Host", "127.0.0.1:29900")]),
    ) is None
    assert ch_tokenless.gateway.endpoint.authorize_websocket_handshake(
        _LOCAL, {}, Headers([("Host", "127.0.0.1:29900"), ("Origin", "http://127.0.0.1:29900")]),
    ) is None
    assert ch_tokenless.gateway.endpoint.authorize_websocket_handshake(
        _LOCAL, {}, Headers([("Host", "127.0.0.1:29900"), ("Origin", "http://localhost:5173")]),
    ) is None

    # Token-authenticated upgrades still allow Vite loopback origin, but reject null/duplicate Origin
    ch_tok = _ch(bus, host="127.0.0.1", token="static-tok", websocketRequiresToken=True)
    assert ch_tok.gateway.endpoint.authorize_websocket_handshake(
        _LOCAL, {"token": ["static-tok"]}, Headers([("Host", "127.0.0.1:29900"), ("Origin", "http://127.0.0.1:5173")]),
    ) is None
    for bad_tok_headers in (
        Headers([("Host", "127.0.0.1:29900"), ("Origin", "null")]),
        Headers([("Host", "127.0.0.1:29900"), ("Origin", "http://127.0.0.1:5173"), ("Origin", "https://evil.example")]),
    ):
        resp = ch_tok.gateway.endpoint.authorize_websocket_handshake(_LOCAL, {"token": ["static-tok"]}, bad_tok_headers)
        assert resp is not None and resp.status_code == 403


# ---------------------------------------------------------------------------
# Group 2: Sessions List, Thread Replay, Gzip, ETag/Trace, Media Resign, Sidebar
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sessions_list_auth_filtering_gzip_and_sidebar_state(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Requires bearer token and omits filesystem paths
    d1 = tmp_path / "auth_list"
    d1.mkdir()
    port1 = _free_port()
    ch1 = _ch(bus, session_manager=_seed_session(d1, key="websocket:abc"), port=port1)
    t1 = asyncio.create_task(ch1.start())
    try:
        assert (await _http_get(f"http://127.0.0.1:{port1}/api/sessions")).status_code == 401
        auth1 = {"Authorization": f"Bearer {ch1.gateway.tokens.issue_api_token(300)}"}
        listing = await _http_get(f"http://127.0.0.1:{port1}/api/sessions", headers=auth1)
        assert listing.status_code == 200
        assert "websocket:abc" in [s["key"] for s in listing.json()["sessions"]]
        assert all("path" not in s for s in listing.json()["sessions"])
    finally:
        await ch1.stop()
        await t1

    # 2. Lists native and known public channels, exposes workbench-keys, handles, and workspace_scope
    d2 = tmp_path / "filter_list"
    d2.mkdir()
    sm2 = _seed_many(d2, ["cli:direct", "slack:C123", "lark:oc_abc", "websocket:alpha", "websocket:beta"])
    project = d2 / "project"
    project.mkdir()
    scoped = sm2.get_or_create("websocket:beta")
    scoped.metadata[WORKSPACE_SCOPE_METADATA_KEY] = {"project_path": str(project), "access_mode": "restricted"}
    sm2.save(scoped)
    port2 = _free_port()
    ch2 = _ch(bus, session_manager=sm2, workspace_path=d2, port=port2)
    t2 = asyncio.create_task(ch2.start())
    try:
        auth2 = {"Authorization": f"Bearer {ch2.gateway.tokens.issue_api_token(300)}"}
        await ch2.gateway.workspaces.stage_scope("unsent", ch2.gateway.workspaces.default_scope())
        pane_keys = await _http_get(f"http://127.0.0.1:{port2}/api/sessions?view=workbench-keys", headers=auth2)
        assert pane_keys.json()["keys"] == ["websocket:alpha", "websocket:beta", "websocket:unsent"]

        listing2 = await _http_get(f"http://127.0.0.1:{port2}/api/sessions", headers=auth2)
        assert listing2.status_code == 200
        sessions = listing2.json()["sessions"]
        assert {s["key"] for s in sessions} == {"websocket:alpha", "websocket:beta", "slack:C123"}
        rows = {row["key"]: row for row in sessions}
        assert rows["slack:C123"]["title"] == "hi from slack:C123"
        assert rows["slack:C123"]["chat_id"].startswith("channel.")
        handles = {h.session_key: h for h in await SessionHandleResolver(sm2).alist_all()}
        assert rows["websocket:alpha"]["handle"] == handles["websocket:alpha"].public_payload()
        assert rows["websocket:beta"]["handle"] == handles["websocket:beta"].public_payload()
        assert rows["websocket:beta"]["workspace_scope"]["project_path"] == str(project.resolve())
        assert rows["websocket:beta"]["workspace_scope"]["access_mode"] == "restricted"
        assert all(row["project_locked"] is True for row in sessions)
        assert all(not any(k.startswith("_") for k in row) for row in sessions)
    finally:
        await ch2.stop()
        await t2

    # 3. Negotiates gzip across repeated Accept-Encoding headers
    d3 = tmp_path / "gzip_list"
    d3.mkdir()
    sm3 = _seed_many(d3, [f"websocket:gzip-{i:03d}" for i in range(80)])
    port3 = _free_port()
    ch3 = _ch(bus, session_manager=sm3, workspace_path=d3, port=port3)
    t3 = asyncio.create_task(ch3.start())
    try:
        token3 = ch3.gateway.tokens.issue_api_token(300)
        resp3 = await _http_get(
            f"http://127.0.0.1:{port3}/api/sessions",
            headers=[("Authorization", f"Bearer {token3}"), ("Accept-Encoding", "identity;q=0"), ("Accept-Encoding", "gzip")],
        )
        assert resp3.status_code == 200
        assert resp3.headers["Content-Encoding"] == "gzip"
        assert resp3.headers["Vary"] == "Accept-Encoding"
        assert len(resp3.json()["sessions"]) == 80
    finally:
        await ch3.stop()
        await t3

    # 4. WebUI sidebar state routes are config-dir scoped and ignore archived_keys
    d4 = tmp_path / "sidebar"
    d4.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: d4)
        sm4 = _seed_session(d4, key="websocket:sidebar")
        await sm4.state.fork("websocket:sidebar", "websocket:old", 0)
        sm4.get_or_create("websocket:draft")
        port4 = _free_port()
        ch4 = _ch(bus, session_manager=sm4, port=port4)
        t4 = asyncio.create_task(ch4.start())
        try:
            auth4 = {"Authorization": f"Bearer {ch4.gateway.tokens.issue_api_token(300)}"}
            initial = await _http_get(f"http://127.0.0.1:{port4}/api/webui/sidebar-state", headers=auth4)
            assert initial.status_code == 200 and initial.json()["schema_version"] == 1 and initial.json()["pinned_keys"] == []

            payload = {
                "pinned_keys": ["websocket:sidebar"],
                "archived_keys": ["websocket:old", "websocket:draft"],
                "session_order": ["websocket:old", "websocket:sidebar"],
                "title_overrides": {"websocket:sidebar": "Pinned work"},
                "view": {"density": "compact", "show_archived": True},
            }
            updated = await _webui_mutate(ch4, "sidebar.update", {"state": payload})
            assert updated.status_code == 200
            body4 = updated.result
            assert body4["pinned_keys"] == ["websocket:sidebar"]
            assert "archived_keys" not in body4
            assert await sm4.state.archived_keys() == []
            assert body4["session_order"] == ["websocket:old", "websocket:sidebar"]
            assert body4["title_overrides"] == {"websocket:sidebar": "Pinned work"}
            assert body4["view"]["density"] == "compact"

            state_path = d4 / "webui" / "sidebar-state.json"
            assert state_path.is_file()
            persisted = json.loads(state_path.read_text(encoding="utf-8"))
            assert persisted["pinned_keys"] == ["websocket:sidebar"] and "archived_keys" not in persisted
            assert (await _http_get(f"http://127.0.0.1:{port4}/api/webui/sidebar-state", headers=auth4)).json() == body4
        finally:
            await ch4.stop()
            await t4


@pytest.mark.asyncio
async def test_webui_thread_restore_skip_canonical_and_media_resign(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Restores display transcript without model messages
    d1 = tmp_path / "restore"
    d1.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: d1)
        sm1 = SessionManager(d1)
        key = "websocket:restored-history"
        append_transcript_object(key, {"event": "user", "chat_id": "restored-history", "text": "original question"}, sessions=sm1)
        append_transcript_object(key, {"event": "message", "chat_id": "restored-history", "text": "original answer"}, sessions=sm1)
        assert sm1.read_session_snapshot(key).messages == []

        port1 = _free_port()
        ch1 = _ch(bus, session_manager=sm1, port=port1)
        t1 = asyncio.create_task(ch1.start())
        try:
            auth1 = {"Authorization": f"Bearer {ch1.gateway.tokens.issue_api_token(300)}"}
            listing = await _http_get(f"http://127.0.0.1:{port1}/api/sessions", headers=auth1)
            thread = await _http_get(
                f"http://127.0.0.1:{port1}/api/sessions/websocket%3Arestored-history/webui-thread", headers=auth1,
            )
            assert listing.status_code == 200
            assert [row["key"] for row in listing.json()["sessions"]] == [key]
            assert listing.json()["sessions"][0]["preview"] == "original question"
            assert thread.status_code == 200
            body = thread.json()
            assert body["projection"] == "events" and "messages" not in body
            assert [e["text"] for e in body["events"] if e["event"] in {"user_message", "message", "stream_end"}] == [
                "original question", "original answer",
            ]
            assert sm1.read_session_snapshot(key).messages == []
        finally:
            await ch1.stop()
            await t1
            if sm1._state is not None:
                await sm1.state.aclose()

    # 2. Resigns assistant media URLs stably and serves signed bytes
    d2 = tmp_path / "media_resign"
    d2.mkdir()
    media_root = d2 / "media"
    websocket_media = media_root / "websocket"
    websocket_media.mkdir(parents=True)
    external = d2 / "clip.mp4"
    external.write_bytes(b"video")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: d2)
        mp.setattr("nanobot.webui.media_gateway.get_media_dir", lambda channel=None: websocket_media if channel == "websocket" else media_root)
        sm2 = SessionManager(d2)
        append_transcript_object("websocket:video-replay", {"event": "user", "chat_id": "video-replay", "text": "make a video"}, sessions=sm2)
        append_transcript_object("websocket:video-replay", {
            "event": "message", "chat_id": "video-replay", "text": "video ready",
            "media": [str(external)], "media_urls": [{"url": "/api/media/old-sig/old-payload", "name": "clip.mp4"}],
        }, sessions=sm2)
        port2 = _free_port()
        ch2 = _ch(bus, port=port2, session_manager=sm2)
        t2 = asyncio.create_task(ch2.start())
        try:
            auth2 = {"Authorization": f"Bearer {ch2.gateway.tokens.issue_api_token(300)}"}
            resp = await _http_get(f"http://127.0.0.1:{port2}/api/sessions/websocket:video-replay/webui-thread", headers=auth2)
            assert resp.status_code == 200
            b2 = resp.json()
            assert b2["projection"] == "events" and "messages" not in b2
            assistant = next(e for e in b2["events"] if e["event"] == "message")
            media = assistant["media_urls"]
            assert media[0]["kind"] == "video" and media[0]["name"] == "clip.mp4"
            assert media[0]["url"].startswith("/api/media/") and media[0]["url"] != "/api/media/old-sig/old-payload"

            repeated = await _http_get(f"http://127.0.0.1:{port2}/api/sessions/websocket:video-replay/webui-thread", headers=auth2)
            rep_assistant = next(e for e in repeated.json()["events"] if e["event"] == "message")
            assert rep_assistant["projection_id"] == assistant["projection_id"]
            assert rep_assistant["media_urls"][0]["url"] == media[0]["url"]
            assert len(list(websocket_media.iterdir())) == 1

            fetched = await _http_get(f"http://127.0.0.1:{port2}{media[0]['url']}")
            assert fetched.status_code == 200 and fetched.content == b"video"
        finally:
            await ch2.stop()
            await t2
            if sm2._state is not None:
                await sm2.state.aclose()

    # 3. Complete transcript skips canonical read_session_file
    d3 = tmp_path / "skip_canonical"
    d3.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: d3)
        fast_key = "websocket:fast-thread"
        sm_fast = _seed_session(d3, key=fast_key)
        for ev in (
            {"event": "user", "chat_id": "fast-thread", "text": "hi"},
            {"event": "message", "chat_id": "fast-thread", "text": "hello back"},
            {"event": "turn_end", "chat_id": "fast-thread"},
        ):
            append_transcript_object(fast_key, ev, sessions=sm_fast)
        read_session_file = MagicMock(side_effect=AssertionError("complete transcripts must not read canonical history"))
        mp.setattr(sm_fast, "read_session_file", read_session_file)
        port3 = _free_port()
        ch3 = _ch(bus, session_manager=sm_fast, workspace_path=d3, port=port3)
        t3 = asyncio.create_task(ch3.start())
        try:
            auth3 = {"Authorization": f"Bearer {ch3.gateway.tokens.issue_api_token(300)}"}
            r3 = await _http_get(
                f"http://127.0.0.1:{port3}/api/sessions/websocket%3Afast-thread/webui-thread?limit=160&direction=latest",
                headers=auth3,
            )
            assert r3.status_code == 200
            b3 = r3.json()
            assert b3["projection"] == "events" and "messages" not in b3
            assert [e["text"] for e in b3["events"] if "text" in e] == ["hi", "hello back"]
            read_session_file.assert_not_called()
        finally:
            await ch3.stop()
            await t3
            if sm_fast._state is not None:
                await sm_fast.state.aclose()


@pytest.mark.asyncio
async def test_webui_thread_gzip_revalidation_and_trace_details(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Negotiates gzip for large payloads and honors q=0 / 401
    d1 = tmp_path / "gzip"
    d1.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: d1)
        sm1 = SessionManager(d1)
        append_transcript_object(
            "websocket:gzip-thread",
            {"event": "user", "chat_id": "gzip-thread", "text": "compress me " * 1_000},
            sessions=sm1,
        )
        port1 = _free_port()
        ch1 = _ch(bus, session_manager=sm1, workspace_path=d1, port=port1)
        t1 = asyncio.create_task(ch1.start())
        try:
            token = ch1.gateway.tokens.issue_api_token(300)
            url = f"http://127.0.0.1:{port1}/api/sessions/websocket%3Agzip-thread/webui-thread?limit=80&direction=latest"
            compressed = await _http_get(url, headers={"Authorization": f"Bearer {token}", "Accept-Encoding": "br, gzip"})
            assert compressed.status_code == 200
            assert compressed.headers["Content-Encoding"] == "gzip"
            assert compressed.headers["Vary"] == "Accept-Encoding"
            assert int(compressed.headers["Content-Length"]) < len(compressed.content)
            assert compressed.json()["projection"] == "events" and "messages" not in compressed.json()
            assert compressed.json()["events"][0]["text"].startswith("compress me")

            identity = await _http_get(url, headers={"Authorization": f"Bearer {token}", "Accept-Encoding": "gzip;q=0, br"})
            assert identity.status_code == 200 and "Content-Encoding" not in identity.headers
            assert identity.json() == compressed.json()

            unauthorized = await _http_get(url, headers={"Accept-Encoding": "gzip"})
            assert unauthorized.status_code == 401 and "Content-Encoding" not in unauthorized.headers
        finally:
            await ch1.stop()
            await t1
            if sm1._state is not None:
                await sm1.state.aclose()

    # 2. ETag / 304 revalidation and on-demand trace-detail loading
    d2 = tmp_path / "revalidate"
    d2.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: d2)
        key = "websocket:revalidated-thread"
        sm_rev = _seed_session(d2, key=key)
        writer = SessionManager(d2)
        trace = f'exec({json.dumps({"command": "x" * 40_000})})'
        for ev in (
            {"event": "user", "chat_id": "revalidated-thread", "text": "run it"},
            {"event": "message", "chat_id": "revalidated-thread", "kind": "progress", "text": trace},
            {"event": "message", "chat_id": "revalidated-thread", "text": "done"},
            {"event": "turn_end", "chat_id": "revalidated-thread"},
        ):
            append_transcript_object(key, ev, sessions=writer)
        port2 = _free_port()
        ch2 = _ch(bus, session_manager=sm_rev, workspace_path=d2, port=port2)
        t2 = asyncio.create_task(ch2.start())
        try:
            auth = {"Authorization": f"Bearer {ch2.gateway.tokens.issue_api_token(300)}"}
            url = f"http://127.0.0.1:{port2}/api/sessions/websocket%3Arevalidated-thread/webui-thread?limit=40&direction=latest"
            first = await _http_get(url, headers=auth)
            assert first.status_code == 200
            assert first.headers["Cache-Control"] == "no-store"
            assert first.headers["ETag"] == f'"{first.json()["revision"]}"'
            assert first.json()["projection"] == "events" and "messages" not in first.json()
            trace_event = next(e for e in first.json()["events"] if e.get("kind") == "progress")
            assert trace_event["text"] == "exec(…)"

            unchanged = await _http_get(url, headers={**auth, "If-None-Match": first.headers["ETag"]})
            assert unchanged.status_code == 304 and unchanged.content == b""

            detail = await _http_get(
                f"http://127.0.0.1:{port2}/api/sessions/websocket%3Arevalidated-thread/webui-thread/trace-detail"
                f"?ref={trace_event['trace_detail']['ref']}",
                headers=auth,
            )
            assert detail.status_code == 200
            assert detail.json()["message_id"] == trace_event["projection_id"]
            assert detail.json()["events"][0]["text"] == trace

            append_transcript_object(key, {"event": "user", "chat_id": "revalidated-thread", "text": "again"}, sessions=writer)
            changed = await _http_get(url, headers={**auth, "If-None-Match": first.headers["ETag"]})
            assert changed.status_code == 200 and changed.headers["ETag"] != first.headers["ETag"]
        finally:
            await ch2.stop()
            await t2
            if sm_rev._state is not None:
                await sm_rev.state.aclose()


# ---------------------------------------------------------------------------
# Group 3: Session Delete, Validation, Automation Blocking/Cascade, SQLite Lock
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_session_delete_canonical_display_unpersisted_and_key_validation(
    history, bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    sm = history.sessions

    # 1. Deletes canonical + display history
    draft = sm.get_or_create("websocket:doomed")
    draft.add_message("user", "canonical")
    sm.save(draft)
    history.append("websocket:doomed", {"event": "user", "chat_id": "doomed", "text": "x"})

    # 2. Deletes display-only transcript without model messages
    tr_key = "websocket:transcript-only"
    history.append(tr_key, {"event": "user", "chat_id": "transcript-only", "text": "recover me"})
    assert sm.read_session_snapshot(tr_key).messages == []
    assert history.read(tr_key)[0]["text"] == "recover me"

    # 3. Accepts encoded/plain websocket keys; rejects non-websocket and invalid keys
    for k in ("websocket:encoded-key", "websocket:kept", "cli:direct", "slack:C123"):
        s = Session(key=k)
        s.add_message("user", f"hi from {k}")
        sm.save(s)

    port = _free_port()
    ch = _ch(bus, session_manager=sm, port=port)
    t = asyncio.create_task(ch.start())
    try:
        assert sm.read_session_snapshot("websocket:doomed") is not None
        assert history.read("websocket:doomed")[0]["text"] == "x"
        r1 = await _webui_mutate(ch, "session.delete", {"key": "websocket:doomed"})
        assert r1.status_code == 200 and r1.result["deleted"] is True
        assert sm.read_session_snapshot("websocket:doomed") is None and history.read("websocket:doomed") == []

        r2 = await _webui_mutate(ch, "session.delete", {"key": tr_key})
        assert r2.status_code == 200 and r2.result["deleted"] is True
        assert sm.read_session_snapshot(tr_key) is None and history.read(tr_key) == []

        r3 = await _webui_mutate(ch, "session.delete", {"key": "websocket:encoded-key"})
        assert r3.status_code == 200 and r3.result["deleted"] is True
        assert sm.read_session_snapshot("websocket:encoded-key") is None

        auth = {"Authorization": f"Bearer {ch.gateway.tokens.issue_api_token(300)}"}
        assert (await _http_get(f"http://127.0.0.1:{port}/api/sessions/slack:C123/delete", headers=auth)).status_code == 405
        r_non_ws = await _webui_mutate(ch, "session.delete", {"key": "slack:C123"})
        assert r_non_ws.status_code == 404 and sm.read_session_snapshot("slack:C123") is not None

        r_bad = await _webui_mutate(ch, "session.delete", {"key": "bad key"})
        assert r_bad.status_code in {400, 404}
    finally:
        await ch.stop()
        await t

    # 4. Deletes unpersisted new_chat and resets workspace scope
    d_new = tmp_path / "unpersisted_new_chat"
    d_new.mkdir()
    sm_new = SessionManager(d_new / "sessions")
    project = d_new / "project"
    project.mkdir()
    ch_new = _ch(bus, session_manager=sm_new, workspace_path=d_new, port=_free_port())
    conn = AsyncMock()
    ch_new._webui_connections.add(conn)
    conn.remote_address = ("127.0.0.1", 50123)
    conn.request.headers = {"Host": "localhost"}
    await ch_new._dispatch_envelope(conn, "webui-client", {
        "type": "new_chat",
        "workspace_scope": {"project_path": str(project), "access_mode": "full"},
    })
    attached = next(p for p in (json.loads(c.args[0]) for c in conn.send.await_args_list) if p.get("event") == "attached")
    new_key = f"websocket:{attached['chat_id']}"
    assert sm_new.list_sessions() == []
    assert ch_new.gateway.workspaces.scope_for_session_key(new_key).project_path == project.resolve()
    r_del = await _webui_mutate(ch_new, "session.delete", {"key": new_key})
    assert r_del.status_code == 200 and r_del.result["deleted"] is True
    assert ch_new.gateway.workspaces.scope_for_session_key(new_key).project_path == d_new.resolve()


@pytest.mark.asyncio
async def test_session_delete_automation_blocking_and_cascade(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Blocks when bound cron job exists (including origin automation)
    for case_name, job_name, job_msg in (
        ("bound_cron", "Daily check", "Check the repo"),
        ("origin_unified", "Chat daily check", "Check this chat"),
    ):
        cdir = tmp_path / case_name
        cdir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.paths.get_data_dir", lambda _d=cdir: _d)
            sm = _seed_session(cdir, key="websocket:doomed")
            cron = CronService(cdir / "cron" / "jobs.json")
            cron.add_job(
                name=job_name, schedule=CronSchedule(kind="every", every_ms=86_400_000),
                message=job_msg, session_key="websocket:doomed", origin_channel="websocket", origin_chat_id="doomed",
            )
            ch = _ch(bus, session_manager=sm, cron_service=cron, port=_free_port())
            t = asyncio.create_task(ch.start())
            try:
                resp = await _webui_mutate(ch, "session.delete", {"key": "websocket:doomed"})
                assert resp.status_code == 200
                assert resp.result["deleted"] is False and resp.result["blocked_by_automations"] is True
                assert [j["name"] for j in resp.result["automations"]] == [job_name]
                assert sm.read_session_snapshot("websocket:doomed") is not None
                assert [j.name for j in cron.list_bound_cron_jobs_for_session("websocket:doomed")] == [job_name]
            finally:
                await ch.stop()
                await t

    # 2. Blocks and cascades local triggers (verifying stale confirmation set re-blocks)
    c_trig = tmp_path / "local_triggers"
    c_trig.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: c_trig)
        sm = _seed_session(c_trig, key="websocket:doomed")
        trigger_store = LocalTriggerStore(c_trig)
        trigger = trigger_store.create(name="PR review", channel="websocket", chat_id="doomed", session_key="websocket:doomed")
        ch = _ch(bus, session_manager=sm, local_trigger_store=trigger_store, port=_free_port())
        t = asyncio.create_task(ch.start())
        try:
            blocked = await _webui_mutate(ch, "session.delete", {"key": "websocket:doomed"})
            assert blocked.status_code == 200 and blocked.result["blocked_by_automations"] is True
            assert trigger_store.get(trigger.id) is not None
            assert "command" not in blocked.result["automations"][0]["payload"]

            approved = [j["id"] for j in blocked.result["automations"]]
            second = trigger_store.create(name="New task", channel="websocket", chat_id="doomed", session_key="websocket:doomed")
            changed = await _webui_mutate(ch, "session.delete", {"key": "websocket:doomed", "confirmed_automation_ids": approved})
            assert changed.result["blocked_by_automations"]
            assert trigger_store.get(trigger.id) and trigger_store.get(second.id)

            deleted = await _webui_mutate(ch, "session.delete", {"key": "websocket:doomed", "confirmed_automation_ids": [*approved, second.id]})
            assert deleted.status_code == 200 and deleted.result["deleted"] is True
            assert trigger_store.get(trigger.id) is None
        finally:
            await ch.stop()
            await t

    # 3. Cascades bound & legacy cron jobs when confirmed
    c_casc = tmp_path / "cascade_cron"
    c_casc.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: c_casc)
        sm = _seed_session(c_casc, key="websocket:doomed")
        cron = CronService(c_casc / "cron" / "jobs.json")
        cron.add_job(
            name="Daily check", schedule=CronSchedule(kind="every", every_ms=86_400_000),
            message="Check the repo", session_key="websocket:doomed", origin_channel="websocket", origin_chat_id="doomed",
        )
        cron.add_job(
            name="Legacy same target", schedule=CronSchedule(kind="every", every_ms=86_400_000),
            message="Legacy job remains", channel="websocket", to="doomed",
        )
        ch = _ch(bus, session_manager=sm, cron_service=cron, port=_free_port())
        t = asyncio.create_task(ch.start())
        try:
            resp = await _webui_mutate(ch, "session.delete", {
                "key": "websocket:doomed",
                "confirmed_automation_ids": [j.id for j in cron.list_jobs(include_disabled=True)],
            })
            assert resp.status_code == 200 and resp.result["deleted"] is True
            assert sm.read_session_snapshot("websocket:doomed") is None
            assert cron.list_bound_cron_jobs_for_session("websocket:doomed") == []
            assert cron.list_jobs(include_disabled=True) == []
        finally:
            await ch.stop()
            await t


@pytest.mark.asyncio
async def test_session_delete_waiting_on_sqlite_does_not_block_event_loop(
    bus: MagicMock, tmp_path: Path,
) -> None:
    sm = _seed_session(tmp_path, key="websocket:locked-delete")
    channel = _ch(bus, session_manager=sm, port=_free_port())
    blocker = sqlite3.connect(sm._store.path, isolation_level=None)
    blocker.execute("BEGIN IMMEDIATE")
    try:
        deletion = asyncio.create_task(_webui_mutate(channel, "session.delete", {"key": "websocket:locked-delete"}))
        ticked = False

        async def tick() -> None:
            nonlocal ticked
            await asyncio.sleep(0.05)
            ticked = True

        await asyncio.wait_for(tick(), timeout=1.5)
        assert ticked and not deletion.done()
        blocker.rollback()
        response = await asyncio.wait_for(deletion, timeout=2)
        assert response.status_code == 200
        assert sm.read_session_snapshot("websocket:locked-delete") is None
    finally:
        if blocker.in_transaction:
            blocker.rollback()
        blocker.close()


# ---------------------------------------------------------------------------
# Group 4: Session & WebUI Automations + Local Triggers
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_session_automations_filtering_unified_and_local_triggers(
    bus: MagicMock, tmp_path: Path,
) -> None:
    # 1. Filters cron jobs by WebUI session and pending state
    d1 = tmp_path / "filter"
    d1.mkdir()
    cron = CronService(d1 / "cron" / "jobs.json")
    hourly = CronSchedule(kind="every", every_ms=3_600_000)
    pending_job_id = ""
    for name, message, to in (("Morning check", "Check the project status", "abc"), ("Other session", "Do not show", "other")):
        job = cron.add_job(name=name, schedule=hourly, message=message, session_key=f"websocket:{to}", origin_channel="websocket", origin_chat_id=to)
        if name == "Morning check":
            pending_job_id = job.id
    cron.add_job(name="Legacy same target", schedule=hourly, message="Legacy job should be migrated", deliver=True, channel="websocket", to="abc", session_key="websocket:abc")
    cron.register_system_job(CronJob(id="heartbeat", name="heartbeat", schedule=CronSchedule(kind="every", every_ms=60_000), payload=CronPayload(kind="system_event")))
    port1 = _free_port()
    ch1 = _ch(
        bus, session_manager=_seed_session(d1, key="websocket:abc"), cron_service=cron, port=port1,
        pending_automations_for_session=lambda key: {("cron", pending_job_id)} if key == "websocket:abc" else set(),
    )
    t1 = asyncio.create_task(ch1.start())
    try:
        assert (await _http_get(f"http://127.0.0.1:{port1}/api/sessions/websocket:abc/automations")).status_code == 401
        auth = {"Authorization": f"Bearer {ch1.gateway.tokens.issue_api_token(300)}"}
        resp = await _http_get(f"http://127.0.0.1:{port1}/api/sessions/websocket%3Aabc/automations", headers=auth)
        assert resp.status_code == 200
        body = resp.json()
        assert [j["name"] for j in body["jobs"]] == ["Morning check", "Legacy same target"]
        assert (body["jobs"][0]["schedule"]["kind"], body["jobs"][0]["schedule"]["every_ms"]) == ("every", 3_600_000)
        assert body["jobs"][0]["payload"]["message"] == "Check the project status"
        assert body["jobs"][0]["state"]["pending"] is True and body["jobs"][1]["state"]["pending"] is False
    finally:
        await ch1.stop()
        await t1

    # 2. Ignores unified:default owner on per-session automations route
    d2 = tmp_path / "unified"
    d2.mkdir()
    cron2 = CronService(d2 / "cron" / "jobs.json")
    cron2.add_job(name="Unified check", schedule=hourly, message="Check the shared session", session_key="unified:default", origin_channel="websocket", origin_chat_id="abc")
    cron2.add_job(name="Visible chat job", schedule=hourly, message="Show for this chat", session_key="websocket:abc", origin_channel="websocket", origin_chat_id="abc")
    port2 = _free_port()
    ch2 = _ch(bus, session_manager=_seed_session(d2, key="websocket:abc"), cron_service=cron2, port=port2)
    t2 = asyncio.create_task(ch2.start())
    try:
        auth2 = {"Authorization": f"Bearer {ch2.gateway.tokens.issue_api_token(300)}"}
        r_abc = await _http_get(f"http://127.0.0.1:{port2}/api/sessions/websocket%3Aabc/automations", headers=auth2)
        assert r_abc.status_code == 200 and [j["name"] for j in r_abc.json()["jobs"]] == ["Visible chat job"]
        r_other = await _http_get(f"http://127.0.0.1:{port2}/api/sessions/websocket%3Aother/automations", headers=auth2)
        assert r_other.status_code == 200 and r_other.json()["jobs"] == []
    finally:
        await ch2.stop()
        await t2

    # 3. Lists local triggers and latest enqueued message
    d3 = tmp_path / "triggers"
    d3.mkdir()
    port3 = _free_port()
    trigger_store = LocalTriggerStore(d3)
    trigger = trigger_store.create(name="PR review", channel="websocket", chat_id="abc", session_key="websocket:abc")
    ch3 = _ch(
        bus, session_manager=_seed_session(d3, key="websocket:abc"), local_trigger_store=trigger_store, port=port3,
        pending_automations_for_session=lambda key: {("local_trigger", trigger.id)} if key == "websocket:abc" else set(),
    )
    t3 = asyncio.create_task(ch3.start())
    try:
        auth3 = {"Authorization": f"Bearer {ch3.gateway.tokens.issue_api_token(300)}"}
        url3 = f"http://127.0.0.1:{port3}/api/sessions/websocket%3Aabc/automations"
        fresh, = (await _http_get(url3, headers=auth3)).json()["jobs"]
        assert fresh["payload"]["message"] == ""
        trigger_store.enqueue(trigger.id, "First review")
        trigger_store.enqueue(trigger.id, "Review PR #4591\nthen report")
        r3 = await _http_get(url3, headers=auth3)
        assert r3.status_code == 200
        job, = r3.json()["jobs"]
        assert (job["id"], job["kind"], job["schedule"]["kind"], job["payload"]["kind"]) == (trigger.id, "local_trigger", "local", "local_trigger")
        assert job["payload"]["message"] == "Review PR #4591\nthen report"
        assert job["state"]["last_run_at_ms"] is None and job["state"]["pending"] is True
        assert shlex.split(job["payload"]["command"])[-4:] == ["--workspace", str(d3), trigger.id, "message"]
    finally:
        await ch3.stop()
        await t3


@pytest.mark.asyncio
async def test_global_automations_query_pending_once_per_session(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    cron = CronService(tmp_path / "cron" / "jobs.json")
    triggers = LocalTriggerStore(tmp_path)
    hourly = CronSchedule(kind="every", every_ms=3_600_000)
    shared = cron.add_job("Check", hourly, "check", session_key="websocket:shared",
                          origin_channel="websocket", origin_chat_id="shared")
    other = cron.add_job("Notify", hourly, "notify", session_key="websocket:other",
                         origin_channel="websocket", origin_chat_id="other")
    other_trigger = triggers.create(name="Ping", channel="websocket", chat_id="other", session_key="websocket:other")
    # Force a cross-kind ID collision in the same session.
    monkeypatch.setattr("nanobot.triggers.local_store._new_trigger_id", lambda _: shared.id)
    triggers.create(name="Review", channel="websocket", chat_id="shared", session_key="websocket:shared")

    queried: list[str] = []

    def pending(key: str) -> set[tuple[str, str]]:
        queried.append(key)
        return {("local_trigger", shared.id)} if key == "websocket:shared" else set()

    port = _free_port()
    channel = _ch(bus, cron_service=cron, local_trigger_store=triggers, pending_automations_for_session=pending, port=port)
    try:
        auth = {"Authorization": f"Bearer {channel.gateway.tokens.issue_api_token(300)}"}
        response = await _http_get(f"http://127.0.0.1:{port}/api/webui/automations", headers=auth)
        assert response.status_code == 200
        assert sorted(queried) == ["websocket:other", "websocket:shared"]
        assert {(row.get("kind", "cron"), row["id"]): row["state"]["pending"] for row in response.json()["jobs"]} == {
            ("cron", shared.id): False, ("local_trigger", shared.id): True,
            ("cron", other.id): False, ("local_trigger", other_trigger.id): False,
        }
    finally:
        await channel.stop()


@pytest.mark.asyncio
async def test_webui_automations_list_actions_edit_and_result(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Editing an automation preserves pending next_run_at_ms across every/cron/at schedules
    for kind in ("every", "cron", "at"):
        cdir = tmp_path / f"edit_{kind}"
        cdir.mkdir()
        now = 1_900_000_000_000
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.cron.service._now_ms", lambda: now)
            schedules = {
                "every": CronSchedule(kind="every", every_ms=60_000),
                "cron": CronSchedule(kind="cron", expr="* * * * *", tz="UTC"),
                "at": CronSchedule(kind="at", at_ms=now + 60_000),
            }
            cron_e = CronService(cdir / "cron" / "jobs.json")
            job_e = cron_e.add_job(
                name="Report", schedule=schedules[kind], message="Write the report",
                session_key="websocket:report", origin_channel="websocket", origin_chat_id="report",
            )
            due_at = job_e.state.next_run_at_ms
            assert due_at is not None
            now = due_at + 1_000
            ch_e = _ch(bus, cron_service=cron_e, workspace_path=cdir, port=_free_port())
            try:
                res_e = await _webui_mutate(ch_e, "automation.update", {
                    "id": job_e.id,
                    "values": {
                        "name": "Updated report",
                        "message": "Include the latest figures",
                        "schedule": {
                            "kind": kind, "every_ms": job_e.schedule.every_ms,
                            "at_ms": job_e.schedule.at_ms, "expr": job_e.schedule.expr, "tz": job_e.schedule.tz,
                        },
                    },
                })
                assert res_e.status_code == 200
                row = next(item for item in res_e.result["jobs"] if item["id"] == job_e.id)
                assert (row["name"], row["payload"]["message"], row["state"]["next_run_at_ms"]) == (
                    "Updated report", "Include the latest figures", due_at,
                )
                persisted = CronService(cron_e.store_path).get_job(job_e.id)
                assert persisted is not None and persisted.state.next_run_at_ms == due_at
            finally:
                await ch_e.stop()

    # 2. Automation result endpoint auth, privacy, and query validation
    d_res = tmp_path / "result_route"
    d_res.mkdir()
    port_r = _free_port()
    base_r = f"http://127.0.0.1:{port_r}"

    async def execute(job: CronJob) -> CronRunResult:
        cron_r.write_run_record("selected-run", {
            "job_id": job.id, "session_key": job.payload.session_key,
            "status": "ok", "response": "Selected **reply**", "rendered_prompt": "private prompt",
        })
        return CronRunResult(run_id="selected-run", response="Selected **reply**")

    cron_r = CronService(d_res / "cron" / "jobs.json", on_job=execute)
    job_r = cron_r.add_job(name="Reminder", schedule=CronSchedule(kind="every", every_ms=86400000),
                           message="hi", session_key="websocket:abc", origin_channel="websocket", origin_chat_id="abc")
    assert await cron_r.run_job(job_r.id, force=True)
    completed = cron_r.get_job(job_r.id)
    assert completed is not None
    run_at = completed.state.run_history[-1].run_at_ms
    cron_r.register_system_job(CronJob(id="system", name="system", schedule=CronSchedule(kind="every", every_ms=86400000), payload=CronPayload(kind="system_event")))
    ch_r = _ch(bus, session_manager=_seed_session(d_res, key="websocket:abc"), cron_service=cron_r, port=port_r)
    t_r = asyncio.create_task(ch_r.start())
    try:
        rpath = f"{base_r}/api/webui/automations/result?id={job_r.id}&run_at_ms={run_at}"
        assert (await _http_get(rpath)).status_code == 401
        auth_r = {"Authorization": f"Bearer {ch_r.gateway.tokens.issue_api_token(300)}"}
        res_ok = await _http_get(rpath, headers=auth_r)
        assert res_ok.status_code == 200 and res_ok.json() == {"response": "Selected **reply**"}
        assert "Selected **reply**" not in (await _http_get(f"{base_r}/api/webui/automations", headers=auth_r)).text
        for query, status in (
            (f"id={job_r.id}&run_at_ms=invalid", 400),
            (f"id={job_r.id}&run_at_ms=0", 404),
            (f"id=missing&run_at_ms={run_at}", 404),
            (f"id=system&run_at_ms={run_at}", 403),
            (f"id={job_r.id}&run_at_ms={run_at}&kind=invalid", 400),
        ):
            assert (await _http_get(f"{base_r}/api/webui/automations/result?{query}", headers=auth_r)).status_code == status
    finally:
        await ch_r.stop()
        await t_r

    # 3. Full WebUI automations listing, counts, redaction, update/disable/enable/run/delete & protected guards
    d_all = tmp_path / "all_jobs"
    d_all.mkdir()
    port_a = _free_port()
    base_a = f"http://127.0.0.1:{port_a}"
    cron_a = CronService(d_all / "cron" / "jobs.json")
    user_job = cron_a.add_job(name="Daily repo check", schedule=CronSchedule(kind="every", every_ms=86_400_000),
                              message="Check the repo status", session_key="websocket:abc", origin_channel="websocket", origin_chat_id="abc")
    incomplete_job = cron_a.add_job(name="english-quiz", schedule=CronSchedule(kind="every", every_ms=3_600_000),
                                    message="Practice English", session_key="unified:default")
    external_job = cron_a.add_job(name="WeChat quiz", schedule=CronSchedule(kind="every", every_ms=3_600_000),
                                  message="Send a quiz", session_key="weixin:wx-chat", origin_channel="weixin", origin_chat_id="wx-chat")
    past_one_shot_job = cron_a.add_job(name="Past one-shot", schedule=CronSchedule(kind="at", at_ms=1),
                                       message="Old one-shot message", session_key="websocket:abc",
                                       origin_channel="websocket", origin_chat_id="abc", delete_after_run=True)
    cron_a.register_system_job(CronJob(id="heartbeat", name="heartbeat", schedule=CronSchedule(kind="every", every_ms=60_000), payload=CronPayload(kind="system_event")))
    sm_a = _seed_session(d_all, key="websocket:abc")
    ext_s = Session(key="weixin:wx-chat")
    ext_s.add_message("user", "Scheduled cron job triggered")
    sm_a.save(ext_s)
    ch_a = _ch(
        bus, session_manager=sm_a, cron_service=cron_a, port=port_a,
        pending_automations_for_session=lambda key: {("cron", user_job.id)} if key == "websocket:abc" else set(),
    )
    t_a = asyncio.create_task(ch_a.start())
    try:
        assert (await _http_get(f"{base_a}/api/webui/automations")).status_code == 401
        assert (await _http_get(f"{base_a}/api/webui/automations/counts")).status_code == 401
        auth_a = {"Authorization": f"Bearer {ch_a.gateway.tokens.issue_api_token(300)}"}
        assert (await _http_get(f"{base_a}/api/webui/automations/counts", headers=auth_a)).json() == {"counts": {"websocket:abc": 2}}
        resp_a = await _http_get(f"{base_a}/api/webui/automations", headers=auth_a)
        assert resp_a.status_code == 200
        assert "wx-chat" not in resp_a.text and "unified:default" not in resp_a.text
        by_id = {j["id"]: j for j in resp_a.json()["jobs"]}
        assert by_id[user_job.id]["protected"] is False and by_id[user_job.id]["state"]["pending"] is True
        assert by_id[user_job.id]["state"]["run_history"] == []
        assert by_id[user_job.id]["origin"]["session_key"] == "websocket:abc" and by_id[user_job.id]["origin"]["preview"] == "hi"
        for hidden_key in ("session_key", "origin_channel", "origin_chat_id"):
            assert hidden_key not in by_id[incomplete_job.id]["payload"]
            assert hidden_key not in by_id[external_job.id]["payload"]
        assert by_id[incomplete_job.id]["origin"] is None
        assert by_id[external_job.id]["origin"]["channel"] == "weixin" and by_id[external_job.id]["origin"]["preview"] == ""
        assert "session_key" not in by_id[external_job.id]["origin"] and "chat_id" not in by_id[external_job.id]["origin"]
        assert by_id["heartbeat"]["protected"] is True

        upd = await _webui_mutate(ch_a, "automation.update", {
            "id": user_job.id,
            "values": {"name": "Daily quiz", "message": "Ask the daily quiz", "schedule": {"kind": "cron", "expr": "0 9 * * *", "tz": "UTC"}},
        })
        assert upd.status_code == 200
        u_row = {j["id"]: j for j in upd.result["jobs"]}[user_job.id]
        assert (u_row["name"], u_row["payload"]["message"], u_row["schedule"]["kind"], u_row["schedule"]["expr"], u_row["schedule"]["tz"]) == (
            "Daily quiz", "Ask the daily quiz", "cron", "0 9 * * *", "UTC",
        )
        assert (await _webui_mutate(ch_a, "automation.update", {"id": user_job.id, "values": {"name": "每日测验", "message": "问今日测验"}})).status_code == 200
        assert (cron_a.get_job(user_job.id).name, cron_a.get_job(user_job.id).payload.message) == ("每日测验", "问今日测验")
        assert (await _webui_mutate(ch_a, "automation.update", {"id": user_job.id, "values": {"message": ["bad"]}})).status_code == 400
        assert cron_a.get_job(user_job.id).payload.message == "问今日测验"
        assert (await _webui_mutate(ch_a, "automation.update", {"id": user_job.id, "values": {"schedule": {"kind": "cron", "expr": "not a cron", "tz": "UTC"}}})).status_code == 400
        assert cron_a.get_job(user_job.id).schedule.expr == "0 9 * * *"
        assert (await _webui_mutate(ch_a, "automation.update", {"id": past_one_shot_job.id, "values": {"message": "Updated one-shot message", "schedule": {"kind": "at", "at_ms": 1}}})).status_code == 200
        assert cron_a.get_job(past_one_shot_job.id).payload.message == "Updated one-shot message" and cron_a.get_job(past_one_shot_job.id).schedule.at_ms == 1
        assert (await _webui_mutate(ch_a, "automation.update", {"id": "heartbeat", "values": {"name": "bad"}})).status_code == 403

        dis = await _webui_mutate(ch_a, "automation.disable", {"id": user_job.id})
        assert dis.status_code == 200 and {j["id"]: j for j in dis.result["jobs"]}[user_job.id]["enabled"] is False
        assert (await _webui_mutate(ch_a, "automation.run", {"id": user_job.id})).status_code == 409
        for act in ("automation.run", "automation.enable"):
            r_unb = await _webui_mutate(ch_a, act, {"id": incomplete_job.id})
            assert r_unb.status_code == 409 and "no linked chat" in r_unb.message
        for act in ("automation.delete", "automation.disable", "automation.run"):
            assert (await _webui_mutate(ch_a, act, {"id": "heartbeat"})).status_code == 403

        en = await _webui_mutate(ch_a, "automation.enable", {"id": user_job.id})
        assert en.status_code == 200 and {j["id"]: j for j in en.result["jobs"]}[user_job.id]["enabled"] is True
        deleted = await _webui_mutate(ch_a, "automation.delete", {"id": user_job.id})
        assert deleted.status_code == 200
        rem_ids = {j["id"] for j in deleted.result["jobs"]}
        assert user_job.id not in rem_ids and "heartbeat" in rem_ids
    finally:
        await ch_a.stop()
        await t_a


@pytest.mark.asyncio
async def test_webui_automations_route_manages_local_triggers(
    bus: MagicMock, tmp_path: Path,
) -> None:
    port = _free_port()
    base_url = f"http://127.0.0.1:{port}"
    trigger_store = LocalTriggerStore(tmp_path)
    trigger = trigger_store.create(name="PR review", channel="websocket", chat_id="abc", session_key="websocket:abc")
    delivery = trigger_store.enqueue(trigger.id, "Review queued PR")
    assert delivery.path is not None
    channel = _ch(
        bus, session_manager=_seed_session(tmp_path, key="websocket:abc"), local_trigger_store=trigger_store, port=port,
        pending_automations_for_session=lambda key: {("local_trigger", trigger.id)} if key == "websocket:abc" else set(),
    )
    server_task = asyncio.create_task(channel.start())
    try:
        auth = {"Authorization": f"Bearer {channel.gateway.tokens.issue_api_token(300)}"}
        listed = await _http_get(f"{base_url}/api/webui/automations", headers=auth)
        assert listed.status_code == 200
        row = {j["id"]: j for j in listed.json()["jobs"]}[trigger.id]
        assert row["kind"] == "local_trigger" and row["state"]["pending"] is True and row["payload"]["message"] == "Review queued PR"
        command = row["trigger"]["command"]
        assert shlex.split(command)[-4:] == ["--workspace", str(tmp_path), trigger.id, "message"]
        assert row["payload"]["command"] == command

        assert (await _webui_mutate(channel, "automation.disable", {"id": trigger.id})).status_code == 200
        assert trigger_store.get(trigger.id) is not None and trigger_store.get(trigger.id).enabled is False
        assert (await _http_get(f"{base_url}/api/webui/automations/counts", headers=auth)).json() == {"counts": {"websocket:abc": 1}}

        run = await _webui_mutate(channel, "automation.run", {"id": trigger.id})
        assert run.status_code == 409 and "CLI message" in run.message
        assert (await _webui_mutate(channel, "automation.update", {"id": trigger.id, "values": {"name": "Release review"}})).status_code == 200
        assert trigger_store.get(trigger.id).name == "Release review"
        assert (await _webui_mutate(channel, "automation.update", {"id": trigger.id, "values": {"message": "coupled"}})).status_code == 400
        assert (await _webui_mutate(channel, "automation.delete", {"id": trigger.id})).status_code == 200
        assert trigger_store.get(trigger.id) is None and not delivery.path.exists()
    finally:
        await channel.stop()
        await server_task


# ---------------------------------------------------------------------------
# Group 5: WebUI Skills & Marketplace Routes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_webui_skills_read_management_and_marketplace_routes(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. List & detail auth, path redaction, availability & requirements
    d1 = tmp_path / "skills_read"
    ws_skill = d1 / "skills" / "workspace-skill"
    ws_skill.mkdir(parents=True)
    (ws_skill / "SKILL.md").write_text("---\nname: workspace-skill\ndescription: Workspace skill.\n---\n", encoding="utf-8")
    unavail = d1 / "skills" / "zz-unavailable-skill"
    unavail.mkdir(parents=True)
    (unavail / "SKILL.md").write_text(
        "\n".join([
            "---", "name: zz-unavailable-skill", "description: Missing CLI skill.",
            "metadata:", "  nanobot:", "    requires:", "      bins:",
            "        - definitely-missing-nanobot-skill-cli", "      env:",
            "        - DEFINITELY_MISSING_NANOBOT_SKILL_ENV", "---",
            "Use the missing CLI and env var.",
        ]),
        encoding="utf-8",
    )
    port1 = _free_port()
    ch1 = _ch(bus, session_manager=_seed_session(d1), workspace_path=d1, port=port1)
    t1 = asyncio.create_task(ch1.start())
    try:
        assert (await _http_get(f"http://127.0.0.1:{port1}/api/webui/skills")).status_code == 401
        assert (await _http_get(f"http://127.0.0.1:{port1}/api/webui/skills/workspace-skill")).status_code == 401
        auth1 = {"Authorization": f"Bearer {ch1.gateway.tokens.issue_api_token(300)}"}
        resp = await _http_get(f"http://127.0.0.1:{port1}/api/webui/skills", headers=auth1)
        assert resp.status_code == 200
        body = resp.json()
        assert body["skills"][0] == {
            "name": "workspace-skill", "description": "Workspace skill.", "source": "workspace",
            "enabled": True, "deletable": True, "available": True, "unavailable_reason": "",
        }
        assert any(s["source"] == "builtin" for s in body["skills"])
        assert all("path" not in s for s in body["skills"])
        u_skill = next(s for s in body["skills"] if s["name"] == "zz-unavailable-skill")
        assert u_skill["available"] is False
        assert u_skill["unavailable_reason"] == "CLI: definitely-missing-nanobot-skill-cli, ENV: DEFINITELY_MISSING_NANOBOT_SKILL_ENV"

        detail = await _http_get(f"http://127.0.0.1:{port1}/api/webui/skills/zz-unavailable-skill", headers=auth1)
        assert detail.status_code == 200
        db = detail.json()
        assert "path" not in db and "Use the missing CLI and env var." in db["raw_markdown"]
        assert db["requirements"] == {
            "bins": ["definitely-missing-nanobot-skill-cli"], "env": ["DEFINITELY_MISSING_NANOBOT_SKILL_ENV"],
            "missing_bins": ["definitely-missing-nanobot-skill-cli"], "missing_env": ["DEFINITELY_MISSING_NANOBOT_SKILL_ENV"],
        }
    finally:
        await ch1.stop()
        await t1

    # 2. Skill management mutations (enable/disable & delete)
    d2 = tmp_path / "skills_mgmt"
    c_skill = d2 / "skills" / "custom-skill"
    c_skill.mkdir(parents=True)
    (c_skill / "SKILL.md").write_text("---\nname: custom-skill\ndescription: Custom skill.\n---\n", encoding="utf-8")

    def set_enabled(workspace: Path, name: str, *, enabled: bool, disabled_skills: set[str], config_path: Path | None = None) -> dict[str, Any]:
        assert (workspace, name, enabled) == (d2, "custom-skill", False)
        disabled_skills.add(name)
        return {"name": name, "enabled": enabled, "deleted": False}

    def delete_skill(workspace: Path, name: str, *, disabled_skills: set[str], config_path: Path | None = None) -> dict[str, Any]:
        assert (workspace, name) == (d2, "custom-skill")
        disabled_skills.discard(name)
        for child in c_skill.iterdir():
            child.unlink()
        c_skill.rmdir()
        return {"name": name, "enabled": False, "deleted": True}

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.ws_http.set_webui_skill_enabled", set_enabled)
        mp.setattr("nanobot.webui.ws_http.delete_webui_skill", delete_skill)
        ch2 = _ch(bus, session_manager=_seed_session(d2), workspace_path=d2, port=_free_port())
        t2 = asyncio.create_task(ch2.start())
        try:
            headers = {"Authorization": f"Bearer {ch2.gateway.tokens.issue_api_token(300)}"}
            upd = await _webui_mutate(ch2, "skill.update", {"name": "custom-skill", "enabled": False}, headers=headers)
            assert upd.status_code == 200 and upd.result["last_action"]["enabled"] is False
            assert next(i for i in upd.result["skills"] if i["name"] == "custom-skill")["enabled"] is False
            rem = await _webui_mutate(ch2, "skill.delete", {"name": "custom-skill"}, headers=headers)
            assert rem.status_code == 200 and rem.result["last_action"]["deleted"] is True
            assert all(i["name"] != "custom-skill" for i in rem.result["skills"])
        finally:
            await ch2.stop()
            await t2

    # 3. Marketplace search, trending, trends, and install
    d3 = tmp_path / "skills_mkt"
    d3.mkdir()
    search = AsyncMock(return_value={
        "query": "react", "install_supported": True,
        "skills": [{"id": "acme/agent-skills/react-testing", "skill_id": "react-testing", "name": "React Testing",
                    "source": "acme/agent-skills", "installs": 42, "url": "https://skills.sh/acme/agent-skills/react-testing", "installed": False}],
    })
    trending = AsyncMock(return_value={
        "period": "24h", "install_supported": True,
        "skills": [{"id": "acme/agent-skills/react-testing", "skill_id": "react-testing", "name": "React Testing",
                    "source": "acme/agent-skills", "installs": 12, "url": "https://skills.sh/acme/agent-skills/react-testing", "installed": False, "rank": 1}],
    })
    trends = AsyncMock(return_value={"trends": {"acme/agent-skills/react-testing": [2, 4, 3, 8]}})

    async def install(source: str, skill_id: str, workspace: Path, *, provider: str, version: str) -> dict[str, Any]:
        assert (source, skill_id, workspace, provider, version) == ("acme/agent-skills", "react-testing", d3, "skills_sh", "")
        sdir = workspace / "skills" / skill_id
        sdir.mkdir(parents=True)
        (sdir / "SKILL.md").write_text("---\nname: react-testing\ndescription: Test React apps.\n---\n", encoding="utf-8")
        return {"installed": True, "already_installed": False, "name": skill_id}

    install_mock = AsyncMock(side_effect=install)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.ws_http.search_marketplace_skills", search)
        mp.setattr("nanobot.webui.ws_http.trending_marketplace_skills", trending)
        mp.setattr("nanobot.webui.ws_http.marketplace_skill_trends", trends)
        mp.setattr("nanobot.webui.ws_http.install_marketplace_skill", install_mock)
        port3 = _free_port()
        ch3 = _ch(bus, session_manager=_seed_session(d3), workspace_path=d3, port=port3)
        t3 = asyncio.create_task(ch3.start())
        try:
            assert (await _http_get(f"http://127.0.0.1:{port3}/api/webui/skills/search?q=react")).status_code == 401
            h3 = {"Authorization": f"Bearer {ch3.gateway.tokens.issue_api_token(300)}"}
            sr = await _http_get(f"http://127.0.0.1:{port3}/api/webui/skills/search?q=react", headers=h3)
            assert sr.status_code == 200 and sr.json()["skills"][0]["skill_id"] == "react-testing"
            search.assert_awaited_once_with("react", d3, provider="all")

            tr = await _http_get(f"http://127.0.0.1:{port3}/api/webui/skills/trending", headers=h3)
            assert tr.status_code == 200 and tr.json()["period"] == "24h"
            trending.assert_awaited_once_with(d3, provider="all")

            td = await _http_get(f"http://127.0.0.1:{port3}/api/webui/skills/trends?id=acme%2Fagent-skills%2Freact-testing", headers=h3)
            assert td.status_code == 200 and td.json()["trends"] == {"acme/agent-skills/react-testing": [2, 4, 3, 8]}
            trends.assert_awaited_once_with(["acme/agent-skills/react-testing"])

            ir = await _webui_mutate(ch3, "skill.install", {"source": "acme/agent-skills", "skill": "react-testing"}, headers=h3)
            assert ir.status_code == 200
            assert ir.result["last_action"] == {"installed": True, "already_installed": False, "name": "react-testing"}
            assert next(s for s in ir.result["skills"] if s["name"] == "react-testing")["source"] == "workspace"
            install_mock.assert_awaited_once()
        finally:
            await ch3.stop()
            await t3

    # 4. Source identity enforcement across public reads and install mutations
    d4 = tmp_path / "skills_origin"
    odir = d4 / "skills" / "agent-browser"
    odir.mkdir(parents=True)
    orig_content = "---\nname: agent-browser\n---\nKeep my local skill.\n"
    (odir / "SKILL.md").write_text(orig_content, encoding="utf-8")
    (odir / ".nanobot-origin.json").write_text(json.dumps({
        "provider": "skills_sh", "source": "vercel-labs/agent-browser", "skill_id": "agent-browser",
    }), encoding="utf-8")

    def respond(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"skills": [
            {"skillId": "agent-browser", "source": "vercel-labs/agent-browser"},
            {"skillId": "agent-browser", "source": "101-skills/superpowers"},
        ]})

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.skills_marketplace._skills_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(respond)))
        port4 = _free_port()
        ch4 = _ch(bus, session_manager=_seed_session(d4), workspace_path=d4, port=port4)
        t4 = asyncio.create_task(ch4.start())
        try:
            h4 = {"Authorization": f"Bearer {ch4.gateway.tokens.issue_api_token(300)}"}
            for endpoint in ("search?q=agent-browser&provider=skills_sh", "trending?provider=skills_sh"):
                r = await _http_get(f"http://127.0.0.1:{port4}/api/webui/skills/{endpoint}", headers=h4)
                assert r.status_code == 200 and [row["installation_status"] for row in r.json()["skills"]] == ["installed", "conflict"]
            assert (await _webui_mutate(ch4, "skill.install", {"source": "101-skills/superpowers", "skill": "agent-browser"}, headers=h4)).status_code == 409
            same = await _webui_mutate(ch4, "skill.install", {"source": "vercel-labs/agent-browser", "skill": "agent-browser"}, headers=h4)
            assert same.status_code == 200 and same.result["last_action"]["already_installed"] is True
            assert any(s["name"] == "agent-browser" for s in same.result["skills"])
            assert (odir / "SKILL.md").read_text(encoding="utf-8") == orig_content
        finally:
            await ch4.stop()
            await t4


@pytest.mark.asyncio
async def test_webui_skill_reads_do_not_block_other_http_routes(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    discover = SkillsLoader._discover_skills
    loop = asyncio.get_running_loop()

    for idx, suffix in enumerate(("", "/workspace-skill")):
        case_dir = tmp_path / f"case_{idx}"
        skill_dir = case_dir / "skills" / "workspace-skill"
        skill_dir.mkdir(parents=True)
        (skill_dir / "SKILL.md").write_text("---\nname: workspace-skill\ndescription: Workspace skill.\n---\n", encoding="utf-8")
        entered = asyncio.Event()
        release = Event()

        def slow_discovery(loader: SkillsLoader, _e=entered, _r=release) -> list[dict[str, str]]:
            loop.call_soon_threadsafe(_e.set)
            if not _r.wait(3.0):
                raise TimeoutError("skill scan was not released")
            return discover(loader)

        with monkeypatch.context() as mp:
            mp.setattr(SkillsLoader, "_discover_skills", slow_discovery)
            port = _free_port()
            ch = _ch(bus, session_manager=_seed_session(case_dir), workspace_path=case_dir, port=port)
            server_task = asyncio.create_task(ch.start())
            auth = {"Authorization": f"Bearer {ch.gateway.tokens.issue_api_token(300)}"}
            skills_task = asyncio.create_task(_http_get(f"http://127.0.0.1:{port}/api/webui/skills{suffix}", headers=auth))
            try:
                await asyncio.wait_for(entered.wait(), 2.0)
                workspaces = await asyncio.wait_for(_http_get(f"http://127.0.0.1:{port}/api/workspaces", headers=auth), 1.0)
                assert workspaces.status_code == 200 and not skills_task.done()
                release.set()
                assert (await skills_task).status_code == 200
            finally:
                release.set()
                await asyncio.gather(skills_task, return_exceptions=True)
                await ch.stop()
                await server_task


@pytest.mark.asyncio
async def test_webui_skill_install_concurrency_and_remote_policies(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Overlapping skill.install requests return 409
    d1 = tmp_path / "overlap"
    d1.mkdir()
    started, finish = asyncio.Event(), asyncio.Event()

    async def slow_install(source: str, skill_id: str, workspace: Path, *, provider: str, version: str) -> dict[str, Any]:
        started.set()
        await finish.wait()
        sdir = workspace / "skills" / skill_id
        sdir.mkdir(parents=True)
        (sdir / "SKILL.md").write_text("---\nname: react-testing\ndescription: Test React apps.\n---\n", encoding="utf-8")
        return {"installed": True, "already_installed": False, "name": skill_id}

    install_mock = AsyncMock(side_effect=slow_install)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.ws_http.install_marketplace_skill", install_mock)
        ch1 = _ch(bus, session_manager=_seed_session(d1), workspace_path=d1, port=_free_port())
        first = asyncio.create_task(_webui_mutate(ch1, "skill.install", {"source": "acme/agent-skills", "skill": "react-testing"}))
        await started.wait()
        overlapping = await _webui_mutate(ch1, "skill.install", {"source": "acme/agent-skills", "skill": "react-testing"})
        assert overlapping.status_code == 409 and "already in progress" in overlapping.message and install_mock.await_count == 1
        finish.set()
        assert (await first).status_code == 200 and install_mock.await_count == 1

    # 2. Remote skill.delete remains blocked even when remote install opt-in is true
    d2 = tmp_path / "remote_del"
    d2.mkdir()
    delete_mock = MagicMock()
    policy_mock = MagicMock()
    policy_mock.tools.webui_allow_remote_package_install = True
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader.load_config", lambda: policy_mock)
        mp.setattr("nanobot.webui.ws_http.delete_webui_skill", delete_mock)
        ch2 = _ch(bus, session_manager=_seed_session(d2), workspace_path=d2, port=_free_port())
        r_del = await _webui_mutate(ch2, "skill.delete", {"name": "custom-skill"}, connection=_REMOTE)
        assert r_del.status_code == 403 and "remote skill deletion is disabled" in r_del.message
        delete_mock.assert_not_called()

    # 3. Remote skill.install succeeds when remote install opt-in is enabled in config
    d3 = tmp_path / "remote_inst"
    d3.mkdir()

    async def fast_install(source: str, skill_id: str, workspace: Path, *, provider: str, version: str) -> dict[str, Any]:
        sdir = workspace / "skills" / skill_id
        sdir.mkdir(parents=True)
        (sdir / "SKILL.md").write_text("---\nname: react-testing\ndescription: Test React apps.\n---\n", encoding="utf-8")
        return {"installed": True, "already_installed": False, "name": skill_id}

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", d3 / "config.json")
        mp.setattr("nanobot.webui.ws_http.install_marketplace_skill", AsyncMock(side_effect=fast_install))
        ch3 = _ch(bus, session_manager=_seed_session(d3), workspace_path=d3, port=_free_port())
        cfg = load_config(ch3.gateway.settings.config.path)
        cfg.tools.webui_allow_remote_package_install = True
        save_config(cfg, ch3.gateway.settings.config.path)
        r_inst = await _webui_mutate(ch3, "skill.install", {"source": "acme/agent-skills", "skill": "react-testing"}, connection=_REMOTE)
        assert r_inst.status_code == 200 and r_inst.result["last_action"]["name"] == "react-testing"


# ---------------------------------------------------------------------------
# Group 6: CLI Apps & MCP Presets Routes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_cli_apps_routes_and_non_blocking_catalog(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.apps.cli import service as cli_service
    from nanobot.config import loader
    from nanobot.config.schema import Config

    # 1. Auth, full payload, installed_only flag, and install mutation
    calls: list[bool] = []

    async def fake_payload(*, installed_only: bool = False, config_path: Path | None = None) -> dict[str, Any]:
        calls.append(installed_only)
        if installed_only:
            return {"apps": [], "installed_count": 0, "catalog_updated_at": None}
        return {
            "apps": [{
                "name": "gimp", "display_name": "GIMP", "category": "image", "description": "Image editing",
                "requires": "Python", "source": "harness", "entry_point": "cli-anything-gimp",
                "install_supported": True, "installed": False, "available": False, "status": "not_installed",
                "logo_url": None, "brand_color": None, "skill_installed": False,
            }],
            "installed_count": 0, "catalog_updated_at": "2026-04-18",
        }

    action_calls: list[tuple[str, str]] = []

    def fake_cli_action(action: str, params: Any, *, config_path: Path | None = None) -> dict[str, Any]:
        action_calls.append((action, str(params.values["name"])))
        return {
            "apps": [], "installed_count": 1, "catalog_updated_at": "2026-04-18",
            "last_action": {"ok": True, "message": f"{action}:{params.values['name']}"},
        }

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.settings_routes.cli_apps_payload", fake_payload)
        mp.setattr("nanobot.webui.settings_routes.cli_apps_action", fake_cli_action)
        port1 = _free_port()
        ch1 = _ch(bus, session_manager=_seed_session(tmp_path / "cli_apps"), port=port1)
        t1 = asyncio.create_task(ch1.start())
        try:
            assert (await _http_get(f"http://127.0.0.1:{port1}/api/settings/cli-apps")).status_code == 401
            auth = {"Authorization": f"Bearer {ch1.gateway.tokens.issue_api_token(300)}"}
            cat = await _http_get(f"http://127.0.0.1:{port1}/api/settings/cli-apps", headers=auth)
            assert cat.status_code == 200 and cat.json()["apps"][0]["name"] == "gimp"

            inst_only = await _http_get(f"http://127.0.0.1:{port1}/api/settings/cli-apps?installed_only=1", headers=auth)
            assert inst_only.status_code == 200 and inst_only.json()["apps"] == []
            assert calls == [False, True]

            # Remote CLI app install/update/uninstall are rejected by default (SNA-09)
            for mutation in ("settings.cli_app.install", "settings.cli_app.update", "settings.cli_app.uninstall"):
                remote_res = await _webui_mutate(ch1, mutation, {"name": "gimp"}, connection=_REMOTE)
                assert remote_res.status_code == 403, mutation
                proxied_res = await _webui_mutate(
                    ch1, mutation, {"name": "gimp"}, headers={"X-Forwarded-For": "203.0.113.42"},
                )
                assert proxied_res.status_code == 403, mutation
            assert action_calls == []

            # Read-only cli_app.test remains allowed remotely
            tested = await _webui_mutate(ch1, "settings.cli_app.test", {"name": "gimp"}, connection=_REMOTE)
            assert tested.status_code == 200 and tested.result["last_action"]["message"] == "test:gimp"

            # Local browser can install, update, and uninstall
            for mutation, expected in (
                ("settings.cli_app.install", "install:gimp"),
                ("settings.cli_app.update", "update:gimp"),
                ("settings.cli_app.uninstall", "uninstall:gimp"),
            ):
                local_res = await _webui_mutate(ch1, mutation, {"name": "gimp"})
                assert local_res.status_code == 200 and local_res.result["last_action"]["message"] == expected

            # Enabling webui_allow_remote_package_install permits remote install/update, but keeps uninstall local-only
            cfg = load_config(ch1.gateway.settings.config.path)
            cfg.tools.webui_allow_remote_package_install = True
            save_config(cfg, ch1.gateway.settings.config.path)
            action_calls.clear()
            for mutation, expected in (
                ("settings.cli_app.install", "install:gimp"),
                ("settings.cli_app.update", "update:gimp"),
            ):
                allowed = await _webui_mutate(ch1, mutation, {"name": "gimp"}, connection=_REMOTE)
                assert allowed.status_code == 200 and allowed.result["last_action"]["message"] == expected
            remote_uninstall = await _webui_mutate(
                ch1, "settings.cli_app.uninstall", {"name": "gimp"}, connection=_REMOTE,
            )
            assert remote_uninstall.status_code == 403
            assert action_calls == [("install", "gimp"), ("update", "gimp")]
        finally:
            await ch1.stop()
            await t1

    # 2. Catalog scan runs off event loop for both installed_only=False and True
    for installed_only in (False, True):
        cdir = tmp_path / f"cli_nonblock_{installed_only}"
        workspace = cdir / "workspace"
        cdir.mkdir()
        config = Config()
        config.agents.defaults.workspace = str(workspace)
        config_path = cdir / "config.json"
        loader.save_config(config, config_path)
        with monkeypatch.context() as mp:
            mp.setattr(loader, "_current_config_path", config_path)
            mp.setenv("PATH", str(cdir / "empty-bin"))
            manager = cli_service.CliAppManager(workspace=workspace)
            app = {"name": "blocked", "entry_point": "nanobot-blocked-cli", "package_manager": "bundled"}
            for source, *_ in cli_service._CATALOG_SOURCES:
                manager._cache_path(source).write_text(
                    json.dumps({"_cached_at": time.time(), "data": {"clis": [app]}}), encoding="utf-8",
                )
            manager._save_installed({"blocked": {"entry_point": app["entry_point"], "strategy": "bundled"}})

            loop = asyncio.get_running_loop()
            entered = asyncio.Event()
            release = Event()
            watchdog_fired = Event()
            native_which = cli_service.shutil.which

            def slow_which(command: str, *args: Any, **kwargs: Any) -> str | None:
                if command == app["entry_point"]:
                    loop.call_soon_threadsafe(entered.set)
                    release.wait()
                return native_which(command, *args, **kwargs)

            def unblock() -> None:
                watchdog_fired.set()
                release.set()

            mp.setattr(cli_service.shutil, "which", slow_which)
            watchdog = Timer(5.0, unblock)
            watchdog.daemon = True
            port2 = _free_port()
            cfg = {"host": "127.0.0.1", "port": port2, "allowFrom": ["*"], "websocketRequiresToken": False}
            gateway = _make_handler(cfg, bus, session_manager=_seed_session(workspace), workspace_path=workspace)
            ch2 = WebSocketChannel(cfg, bus, gateway=gateway)
            server_task = asyncio.create_task(ch2.start())
            catalog_task = None
            try:
                auth2 = {"Authorization": f"Bearer {gateway.tokens.issue_api_token(300)}"}
                url = f"http://127.0.0.1:{port2}"
                assert (await _http_get(f"{url}/api/workspaces", headers=auth2)).status_code == 200
                watchdog.start()
                query = "?installed_only=1" if installed_only else ""
                catalog_task = asyncio.create_task(_http_get(f"{url}/api/settings/cli-apps{query}", headers=auth2))
                assert await asyncio.wait_for(entered.wait(), 2.0) and not catalog_task.done()
                assert (await asyncio.wait_for(_http_get(f"{url}/api/workspaces", headers=auth2), 2.0)).status_code == 200
                assert not release.is_set() and not watchdog_fired.is_set()
                release.set()
                catalog = await asyncio.wait_for(catalog_task, 2.0)
                assert catalog.status_code == 200
                pl = catalog.json()
                assert pl["apps"][0]["name"] == "blocked" and pl["apps"][0]["status"] == "missing"
                assert ("catalog_refresh_pending" in pl) is not installed_only
            finally:
                release.set()
                watchdog.cancel()
                if watchdog.ident is not None:
                    watchdog.join()
                if catalog_task is not None:
                    with suppress(Exception, asyncio.CancelledError):
                        await asyncio.wait_for(catalog_task, 5.0)
                await ch2.stop()
                await server_task


@pytest.mark.asyncio
async def test_mcp_presets_routes_require_token_and_return_payload(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "nanobot.webui.mcp_presets_api.mcp_presets_payload",
        lambda **_kwargs: {
            "presets": [{
                "name": "browserbase", "display_name": "Browserbase", "category": "browser",
                "description": "Cloud browser automation",
                "docs_url": "https://docs.browserbase.com/integrations/mcp/configuration",
                "transport": "streamableHttp", "requires": "Browserbase API key", "note": "",
                "install_supported": True, "installed": False, "configured": False, "available": False,
                "status": "not_installed", "logo_url": None, "brand_color": "#111827",
                "required_fields": [], "connection_summary": "", "icons": [],
            }],
            "plugin_server_icons": {}, "installed_count": 0,
        },
    )
    preset_calls: list[tuple[str, dict[str, Any]]] = []
    custom_calls: list[tuple[str, dict[str, Any]]] = []

    def _mcp_preset_action(action: str, params: MutationParams, *, config_path: Path | None = None) -> dict[str, Any]:
        preset_calls.append((action, params.values))
        return {
            "presets": [], "plugin_server_icons": {}, "installed_count": 1,
            "requires_restart": action != "test",
            "last_action": {"ok": True, "message": f"{action}:{params.values['name']}"},
        }

    def _custom_action(action: str, params: MutationParams, *, config_path: Path | None = None) -> dict[str, Any]:
        custom_calls.append((action, params.values))
        return {
            "presets": [], "plugin_server_icons": {}, "installed_count": 1, "requires_restart": True,
            "last_action": {"ok": True, "message": f"{action}:{params.values.get('name', 'config')}"},
        }

    monkeypatch.setattr("nanobot.webui.mcp_presets_api.mcp_presets_action", _mcp_preset_action)
    monkeypatch.setattr("nanobot.webui.mcp_presets_api.custom_mcp_action", _custom_action)

    async def _hot_reload():
        return {"ok": True, "message": "MCP config reloaded.", "requires_restart": False}

    port = _free_port()
    channel = _ch(bus, session_manager=_seed_session(tmp_path), port=port, mcp_reload=_hot_reload)
    server_task = asyncio.create_task(channel.start())
    try:
        assert (await _http_get(f"http://127.0.0.1:{port}/api/settings/mcp-presets")).status_code == 401
        auth = {"Authorization": f"Bearer {channel.gateway.tokens.issue_api_token(300)}"}
        catalog = await _http_get(f"http://127.0.0.1:{port}/api/settings/mcp-presets", headers=auth)
        assert catalog.status_code == 200 and catalog.json()["presets"][0]["name"] == "browserbase"

        enabled = await _webui_mutate(channel, "settings.mcp.enable", {"name": "browserbase", "browserbase_api_key": "bb_live_secret"})
        assert enabled.status_code == 200 and preset_calls[-1][1]["browserbase_api_key"] == "bb_live_secret"
        assert "bb_live_secret" not in json.dumps(enabled.result)
        assert enabled.result["last_action"]["message"] == "enable:browserbase MCP config reloaded."
        assert enabled.result["hot_reload"]["ok"] is True and enabled.result["restart_required_sections"] == []

        disabled = await _webui_mutate(channel, "settings.mcp.disable", {"name": "browserbase"})
        assert disabled.status_code == 200 and preset_calls[-1][0] == "disable"

        custom = await _webui_mutate(channel, "settings.mcp.custom", {"name": "docs", "command": "npx"})
        assert custom.status_code == 200 and custom_calls[-1][1]["command"] == "npx"
        assert custom.result["last_action"]["message"] == "custom:docs MCP config reloaded."

        imported = await _webui_mutate(channel, "settings.mcp.import", {"config": "{}"})
        assert imported.status_code == 200 and imported.result["last_action"]["message"] == "import:config MCP config reloaded."

        tools = await _webui_mutate(channel, "settings.mcp.tools", {"name": "docs", "enabled_tools": []})
        assert tools.status_code == 200 and custom_calls[-1] == ("tools", {"name": "docs", "enabled_tools": []})
        assert tools.result["last_action"]["message"] == "tools:docs MCP config reloaded."
    finally:
        await channel.stop()
        await server_task


# ---------------------------------------------------------------------------
# Group 7: Nanobot Features, Pairing, Channel Connect, Channel Configure
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_nanobot_feature_routes_enable_disable_failure_and_hot_reload(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Auth, catalog, enable/disable matrix, reject disabling websocket
    d1 = tmp_path / "feat_basic"
    d1.mkdir()
    cfg1 = d1 / "config.json"
    with monkeypatch.context() as mp:
        _stub_matrix_feature(mp, cfg1, channels=["matrix", "websocket"])
        port1 = _free_port()
        ch1 = _ch(bus, session_manager=_seed_session(d1), port=port1)
        t1 = asyncio.create_task(ch1.start())
        try:
            assert (await _http_get(f"http://127.0.0.1:{port1}/api/settings/nanobot-features")).status_code == 401
            auth1 = {"Authorization": f"Bearer {ch1.gateway.tokens.issue_api_token(300)}"}
            cat = await _http_get(f"http://127.0.0.1:{port1}/api/settings/nanobot-features", headers=auth1)
            assert cat.status_code == 200
            features = {f["name"]: f for f in cat.json()["features"]}
            assert features["matrix"]["status"] == "not_enabled"
            assert features["websocket"]["enabled"] is True and features["websocket"]["ready"] is True

            en = await _webui_mutate(ch1, "settings.feature.enable", {"name": "matrix"})
            assert en.status_code == 200 and en.result["last_action"]["message"] == "Enabled channel 'matrix'"
            assert en.result["restart_required_sections"] == ["runtime"]

            dis_ws = await _webui_mutate(ch1, "settings.feature.disable", {"name": "websocket"})
            assert dis_ws.status_code == 400 and "cannot be disabled from WebUI" in dis_ws.message
            assert "websocket" not in json.loads(cfg1.read_text(encoding="utf-8"))["channels"]

            dis = await _webui_mutate(ch1, "settings.feature.disable", {"name": "matrix"})
            assert dis.status_code == 200 and dis.result["last_action"]["message"] == "Disabled channel 'matrix'"
            assert dis.result["restart_required_sections"] == ["runtime"]
            assert json.loads(cfg1.read_text(encoding="utf-8"))["channels"]["matrix"]["enabled"] is False
        finally:
            await ch1.stop()
            await t1

    # 2. Reports live channel failure status
    d2 = tmp_path / "feat_failure"
    d2.mkdir()
    cfg2 = d2 / "config.json"
    cfg2.write_text(json.dumps({"channels": {"matrix": {"enabled": True}}}), encoding="utf-8")
    with monkeypatch.context() as mp:
        _stub_matrix_feature(mp, cfg2, channels=["matrix", "websocket"])
        port2 = _free_port()
        ch2 = _ch(
            bus, session_manager=_seed_session(d2), port=port2,
            channel_runtime_status=lambda: {
                "websocket": {"owner": "websocket", "instance_id": "default", "state": "running", "running": True},
                "matrix": {"owner": "matrix", "instance_id": "default", "state": "failed", "running": False,
                           "error": "Channel failed to start. Check gateway logs."},
            },
        )
        t2 = asyncio.create_task(ch2.start())
        try:
            auth2 = {"Authorization": f"Bearer {ch2.gateway.tokens.issue_api_token(300)}"}
            resp2 = await _http_get(f"http://127.0.0.1:{port2}/api/settings/nanobot-features", headers=auth2)
            assert resp2.status_code == 200
            b2 = resp2.json()
            matrix = next(f for f in b2["features"] if f["name"] == "matrix")
            assert matrix["enabled"] is True and matrix["running"] is False and matrix["ready"] is False
            assert matrix["runtime_status"] == "failed" and matrix["runtime_error"] == "Channel failed to start. Check gateway logs."
            assert b2["enabled_count"] == 1
        finally:
            await ch2.stop()
            await t2

    # 3. Channel feature action can hot-reload without restart
    d3 = tmp_path / "feat_hot"
    d3.mkdir()
    calls3: list[tuple[str, str, str | None]] = []

    async def hot_action(action: str, name: str, instance_id: str | None) -> dict[str, Any]:
        calls3.append((action, name, instance_id))
        return {"handled": True, "ok": True, "requires_restart": False, "message": "Matrix channel applied without restart."}

    with monkeypatch.context() as mp:
        _stub_matrix_feature(mp, d3 / "config.json", deps=["matrix-nio>=0.25.2"])
        ch3 = _ch(bus, session_manager=_seed_session(d3), port=_free_port(), channel_feature_action=hot_action)
        r3 = await _webui_mutate(ch3, "settings.feature.enable", {"name": "matrix"})
        assert r3.status_code == 200 and calls3 == [("enable", "matrix", None)]
        assert r3.result["requires_restart"] is False and r3.result["restart_required_sections"] == []
        assert r3.result["last_action"]["hot_reload"] is True
        assert r3.result["last_action"]["message"].endswith("Matrix channel applied without restart.")

    # 4. install_only tracks pending restart without starting channel (installed_now=True/False)
    for installed_now in (True, False):
        d4 = tmp_path / f"feat_instonly_{installed_now}"
        d4.mkdir()
        runtime_calls: list[tuple[str, str, str | None]] = []

        def features_payload(**_kwargs: Any) -> dict[str, Any]:
            return {
                "features": [{
                    "name": n, "type": "channel", "enabled": False, "installed": True,
                    "ready": False, "status": "not_enabled", "requires_restart": True,
                } for n in ("whatsapp", "email")],
                "enabled_count": 0,
            }

        def feature_action(action: str, params: MutationParams, *, allow_install: bool, config_path: Path, _in=installed_now) -> dict[str, Any]:
            assert action == "enable" and params.values == {"name": "whatsapp", "install_only": True} and allow_install is True
            return {**features_payload(), "requires_restart": _in}

        async def ch_action(action: str, name: str, instance_id: str | None) -> dict[str, Any]:
            runtime_calls.append((action, name, instance_id))
            return {"handled": True, "ok": True, "requires_restart": False}

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.webui.settings_routes.nanobot_features_payload", features_payload)
            mp.setattr("nanobot.webui.settings_routes.nanobot_features_action", feature_action)
            ch4 = _ch(bus, session_manager=_seed_session(d4), port=_free_port(), channel_feature_action=ch_action)
            r4 = await _webui_mutate(ch4, "settings.feature.enable", {"name": "whatsapp", "install_only": True})
            assert r4.status_code == 200 and runtime_calls == []
            assert r4.result["features"][0]["enabled"] is False
            assert [f["restart_pending"] for f in r4.result["features"]] == [installed_now, False]

            refreshed = await _http_get(
                f"http://127.0.0.1:{ch4.config.port}/api/settings/nanobot-features",
                headers={"Authorization": f"Bearer {ch4.gateway.tokens.issue_api_token(300)}"},
            )
            assert refreshed.status_code == 200
            assert [f["restart_pending"] for f in refreshed.json()["features"]] == [installed_now, False]

            restarted = _ch(bus, session_manager=SessionManager(d4), port=_free_port())
            after_restart = await _http_get(
                f"http://127.0.0.1:{restarted.config.port}/api/settings/nanobot-features",
                headers={"Authorization": f"Bearer {restarted.gateway.tokens.issue_api_token(300)}"},
            )
            assert after_restart.status_code == 200
            assert all(not f["restart_pending"] for f in after_restart.json()["features"])


@pytest.mark.asyncio
async def test_nanobot_feature_install_policy_local_remote_and_proxy(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Remote client and loopback reverse-proxy both require opt-in for package install
    for name, mutate_kwargs in (
        ("remote", {"connection": _REMOTE}),
        ("proxy", {"headers": {"Host": "nanobot.example", "X-Forwarded-For": "203.0.113.42"}}),
    ):
        d = tmp_path / f"policy_{name}"
        d.mkdir()
        cfg = d / "config.json"
        install_calls: list[str] = []
        with monkeypatch.context() as mp:
            _stub_matrix_feature(mp, cfg, deps=["matrix-nio>=0.25.2"], installed=False, install_calls=install_calls)
            ch = _ch(bus, session_manager=_seed_session(d), port=_free_port())
            blocked = await _webui_mutate(ch, "settings.feature.enable", {"name": "matrix"}, **mutate_kwargs)
            assert blocked.status_code == 403 and install_calls == []
            if name == "remote":
                assert "remote WebUI is disabled" in blocked.message

            cfg.write_text(json.dumps({"tools": {"webuiAllowRemotePackageInstall": True}}), encoding="utf-8")
            allowed = await _webui_mutate(ch, "settings.feature.enable", {"name": "matrix"}, **mutate_kwargs)
            assert allowed.status_code == 200 and install_calls == ["matrix"]

    # 2. Local install allowed by default
    d_loc = tmp_path / "policy_local"
    d_loc.mkdir()
    cfg_loc = d_loc / "config.json"
    loc_calls: list[str] = []
    with monkeypatch.context() as mp:
        _stub_matrix_feature(mp, cfg_loc, deps=["matrix-nio>=0.25.2"], installed=False, install_calls=loc_calls)
        ch = _ch(bus, session_manager=_seed_session(d_loc), port=_free_port())
        r = await _webui_mutate(ch, "settings.feature.enable", {"name": "matrix"})
        assert r.status_code == 200 and loc_calls == ["matrix"]
        assert json.loads(cfg_loc.read_text(encoding="utf-8"))["channels"]["matrix"]["enabled"] is True

    # 3. Remote enable without install (already installed) is allowed
    d_en = tmp_path / "policy_remote_en"
    d_en.mkdir()
    cfg_en = d_en / "config.json"
    en_calls: list[str] = []
    with monkeypatch.context() as mp:
        _stub_matrix_feature(mp, cfg_en, deps=["matrix-nio>=0.25.2"], installed=True, install_calls=en_calls)
        ch = _ch(bus, session_manager=_seed_session(d_en), port=_free_port())
        r = await _webui_mutate(ch, "settings.feature.enable", {"name": "matrix"}, connection=_REMOTE)
        assert r.status_code == 200 and en_calls == []
        assert json.loads(cfg_en.read_text(encoding="utf-8"))["channels"]["matrix"]["enabled"] is True

    # 4. Remote disable does not require install policy and preserves existing config keys
    d_dis = tmp_path / "policy_remote_dis"
    d_dis.mkdir()
    cfg_dis = d_dis / "config.json"
    cfg_dis.write_text(json.dumps({"channels": {"matrix": {"enabled": True, "homeserver": "keep"}}}), encoding="utf-8")
    with monkeypatch.context() as mp:
        _stub_matrix_feature(mp, cfg_dis, deps=["matrix-nio>=0.25.2"], installed=False)
        ch = _ch(bus, session_manager=_seed_session(d_dis), port=_free_port())
        r = await _webui_mutate(ch, "settings.feature.disable", {"name": "matrix"}, connection=_REMOTE)
        assert r.status_code == 200
        data = json.loads(cfg_dis.read_text(encoding="utf-8"))
        assert data["channels"]["matrix"] == {"enabled": False, "homeserver": "keep"}


@pytest.mark.asyncio
async def test_pairing_routes_and_committed_snapshot_events(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.bus.queue import MessageBus
    from nanobot.pairing import store
    from nanobot.pairing.events import PairingChanged

    # 1. Pairing GET requires token and approve/deny/missing-code mutations work
    pending = [{"code": "ABCD-EFGH", "channel": "feishu", "sender_id": "ou_123", "created_at": 1_000.0, "expires_at": 1_600.0}]
    approved: list[str] = []
    denied: list[str] = []
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.settings_routes.list_pending", lambda: list(pending))
        mp.setattr("nanobot.webui.settings_routes.approve_code", lambda code, **_kw: approved.append(code) or ("feishu", "ou_123") if code == "ABCD-EFGH" else None)
        mp.setattr("nanobot.webui.settings_routes.deny_code", lambda code, **_kw: denied.append(code) or code == "ABCD-EFGH")

        ch = _ch(bus, session_manager=_seed_session(tmp_path / "pair_routes"), port=_free_port())
        token = ch.gateway.tokens.issue_api_token(300)
        unauth = await ch.gateway.http.settings_routes.dispatch(_LOCAL, _FakeReq(path="/api/settings/pairing"), "/api/settings/pairing")
        assert unauth is not None and unauth.status_code == 401

        listed = await ch.gateway.http.settings_routes.dispatch(
            _LOCAL, _FakeReq({"Authorization": f"Bearer {token}"}, path="/api/settings/pairing"), "/api/settings/pairing",
        )
        assert listed is not None and listed.status_code == 200
        req0 = json.loads(listed.body.decode())["requests"][0]
        assert (req0["code"], req0["channel"], req0["sender_id"], req0["created_at_ms"], req0["expires_at_ms"]) == (
            "ABCD-EFGH", "feishu", "ou_123", 1_000_000, 1_600_000,
        )

        ap = await _webui_mutate(ch, "settings.pairing.approve", {"code": "ABCD-EFGH"})
        assert ap.status_code == 200 and ap.result["last_action"]["action"] == "approve" and ap.result["last_action"]["sender_id"] == "ou_123"
        assert approved == ["ABCD-EFGH"]

        dn = await _webui_mutate(ch, "settings.pairing.deny", {"code": "ABCD-EFGH"})
        assert dn.status_code == 200 and dn.result["last_action"]["action"] == "deny" and denied == ["ABCD-EFGH"]

        missing = await _webui_mutate(ch, "settings.pairing.approve")
        assert missing.status_code == 400 and "Missing pairing code" in missing.message

    # 2. Approve and deny mutations publish committed PairingChanged snapshot once
    for action in ("approve", "deny"):
        cdir = tmp_path / f"pair_evt_{action}"
        cdir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr(store, "_store_path", lambda _d=cdir: _d / "pairing.json")
            code = store.generate_code("telegram", "alice")
            real_bus = MessageBus()
            snapshots: list[Any] = []
            real_bus.subscribe(lambda _event, _s=snapshots: _s.append(store.list_pending()), PairingChanged)
            ch = _ch(real_bus, session_manager=_seed_session(cdir), port=_free_port())
            res = await _webui_mutate(ch, f"settings.pairing.{action}", {"code": code})
            await real_bus.drain()
            assert res.status_code == 200 and snapshots == [[]]
            assert store.is_approved("telegram", "alice") == (action == "approve")
            res2 = await _webui_mutate(ch, f"settings.pairing.{action}", {"code": code})
            await real_bus.drain()
            assert res2.status_code == 404 and snapshots == [[]]


@pytest.mark.asyncio
async def test_channel_connect_and_configure_routes(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.channels.feishu import runtime as feishu_module
    from nanobot.channels.feishu.connect import FeishuConnectStore
    from nanobot.channels.whatsapp import runtime as whatsapp
    from nanobot.channels.whatsapp.manifest import PLUGIN as WHATSAPP_PLUGIN
    from nanobot.config import loader
    from nanobot.config.schema import Config

    # 1. Runtime ImportError in connector returns 500 rather than unsupported
    class BrokenConnector:
        async def handle(self, _action: str, _query: dict[str, list[str]]) -> dict[str, Any]:
            raise ImportError("missing optional sdk")

    class FakePlugin:
        @staticmethod
        def load_connector() -> BrokenConnector:
            return BrokenConnector()

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.settings_routes.load_channel_plugin", lambda _name: FakePlugin())
        ch = _ch(bus, session_manager=_seed_session(tmp_path / "conn_err"), port=_free_port())
        r = await _webui_mutate(ch, "settings.channel.connect.start", {"channel": "fake"})
        assert r.status_code == 500 and "failed to start fake connection" in r.message

    # 2. WhatsApp connect reports libmagic failure as 400
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.settings_routes.load_channel_plugin", lambda _name: WHATSAPP_PLUGIN)

        def missing_libmagic():
            raise whatsapp.WhatsAppDependencyError("WhatsApp could not load libmagic.")

        mp.setattr(whatsapp, "_load_neonize", missing_libmagic)
        ch = _ch(bus, session_manager=_seed_session(tmp_path / "wa_err"), port=_free_port())
        r = await _webui_mutate(ch, "settings.channel.connect.start", {"channel": "whatsapp", "force": True})
        assert r.status_code == 400 and "WhatsApp could not load libmagic" in r.message

    # 3. Feishu connect start/poll writes config, redacts secret, and hot-reloads; create mode appends & dedupes
    d_fs = tmp_path / "feishu_connect"
    d_fs.mkdir()
    cfg_fs = d_fs / "config.json"
    loader.save_config(Config(), cfg_fs)
    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", cfg_fs)
        mp.setattr(feishu_module, "_init_registration", lambda _domain: None)
        mp.setattr(feishu_module, "_begin_registration", lambda _domain: {
            "device_code": "device", "qr_url": "https://accounts.feishu.cn/login?device_code=device", "interval": 2, "expire_in": 600,
        })
        mp.setattr(feishu_module, "poll_registration_once", lambda *, device_code, domain: {
            "status": "succeeded", "app_id": "cli_app", "app_secret": "secret", "domain": "feishu",
        })
        mp.setattr(feishu_module, "fetch_feishu_app_identity", lambda app_id, app_secret, domain: {
            "displayName": "Voraflare Bot", "avatarUrl": "https://example.com/feishu.png", "identityFetchedAt": "2026-07-06T00:00:00Z",
        })
        mp.setattr("nanobot.webui.settings_routes.nanobot_features_action", lambda _a, _q, *, allow_install=True, config_path=None: {
            "features": [{"name": "feishu", "display_name": "Feishu", "type": "channel", "enabled": True, "installed": True,
                          "ready": True, "status": "enabled", "install_supported": True, "requires_restart": True}],
            "enabled_count": 1, "requires_restart": True,
            "last_action": {"ok": True, "message": "Enabled channel 'feishu'", "enabled": True},
        })
        fs_calls: list[tuple[str, str, str]] = []

        async def fs_action(action: str, name: str, instance_id: str) -> dict[str, Any]:
            fs_calls.append((action, name, instance_id))
            return {"handled": True, "ok": True, "requires_restart": False, "message": "Feishu channel applied without restart."}

        ch_fs = _ch(bus, session_manager=_seed_session(d_fs), port=_free_port(), channel_feature_action=fs_action)
        started = await _webui_mutate(ch_fs, "settings.channel.connect.start", {"channel": "feishu", "domain": "feishu", "instance_id": "default"})
        assert started.status_code == 200 and started.result["status"] == "pending" and started.result["instance_id"] == "default"
        assert started.result["qr_url"].startswith("https://accounts.feishu.cn/")

        polled = await _webui_mutate(ch_fs, "settings.channel.connect.poll", {"channel": "feishu", "session_id": started.result["session_id"]})
        assert polled.status_code == 200 and polled.result["status"] == "succeeded" and polled.result["instance_id"] == "default"
        assert "app_secret" not in polled.result and fs_calls == [("enable", "feishu", "default")]
        assert polled.result["nanobot_features"]["requires_restart"] is False
        inst0 = json.loads(cfg_fs.read_text(encoding="utf-8"))["channels"]["feishu"]["instances"][0]
        assert (inst0["id"], inst0["appId"], inst0["appSecret"], inst0["enabled"], inst0["displayName"], inst0["avatarUrl"]) == (
            "default", "cli_app", "secret", True, "Voraflare Bot", "https://example.com/feishu.png",
        )

    d_fsc = tmp_path / "feishu_create"
    d_fsc.mkdir()
    cfg_fsc = d_fsc / "config.json"
    cfg_fsc.write_text(json.dumps({
        "channels": {"feishu": {"instances": [{"id": "default", "name": "nanobot", "enabled": True, "appId": "cli_default", "appSecret": "default-secret"}]}}
    }), encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", cfg_fsc)
        mp.setattr(feishu_module, "_init_registration", lambda _domain: None)
        mp.setattr(feishu_module, "_begin_registration", lambda _domain: {
            "device_code": "device", "qr_url": "https://accounts.feishu.cn/login?device_code=device", "interval": 2, "expire_in": 600,
        })
        mp.setattr(feishu_module, "poll_registration_once", lambda *, device_code, domain: {
            "status": "succeeded", "app_id": "cli_new", "app_secret": "new-secret", "domain": "feishu",
        })
        mp.setattr(feishu_module, "fetch_feishu_app_identity", lambda app_id, app_secret, domain: {
            "displayName": f"Assistant {app_id}", "avatarUrl": f"https://example.com/{app_id}.png", "identityFetchedAt": "2026-07-06T00:00:00Z",
        })
        store = FeishuConnectStore()
        p1 = store.poll(store.start(mode="create")["session_id"])
        assert p1["status"] == "succeeded" and p1["instance_id"] != "default"
        instances = json.loads(cfg_fsc.read_text(encoding="utf-8"))["channels"]["feishu"]["instances"]
        assert [i["id"] for i in instances] == ["default", p1["instance_id"]]
        assert instances[0]["appId"] == "cli_default" and instances[0].get("displayName") is None
        assert (instances[1]["appId"], instances[1]["displayName"], instances[1]["avatarUrl"]) == (
            "cli_new", "Assistant cli_new", "https://example.com/cli_new.png",
        )
        p2 = store.poll(store.start(mode="create")["session_id"])
        assert p2["instance_id"] == p1["instance_id"]
        assert len(json.loads(cfg_fsc.read_text(encoding="utf-8"))["channels"]["feishu"]["instances"]) == 2

    # 4. Channel configure: Discord save+hot-reload, preserve existing values, Matrix deviceId, Mattermost setup
    d_disc = tmp_path / "cfg_discord"
    d_disc.mkdir()
    cfg_disc = d_disc / "config.json"
    loader.save_config(Config(), cfg_disc)
    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", cfg_disc)

        def fake_disc_action(action: str, query: dict[str, list[str]], *, allow_install: bool = True, config_path: Path | None = None) -> dict[str, Any]:
            assert action == "enable" and query == {"name": ["discord"], "instance_id": ["default"]}
            cfg = loader.load_config()
            sec = dict(getattr(cfg.channels, "discord", {}) or {})
            sec["enabled"] = True
            setattr(cfg.channels, "discord", sec)
            loader.save_config(cfg)
            return {
                "features": [{"name": "discord", "display_name": "Discord", "type": "channel", "enabled": True, "installed": True,
                              "ready": True, "status": "enabled", "install_supported": True, "requires_restart": True}],
                "enabled_count": 1, "requires_restart": True,
                "last_action": {"ok": True, "message": "Enabled channel 'discord'", "enabled": True},
            }

        mp.setattr("nanobot.webui.settings_routes.nanobot_features_action", fake_disc_action)
        d_calls: list[tuple[str, str, str]] = []

        async def disc_hot(action: str, name: str, instance_id: str) -> dict[str, Any]:
            d_calls.append((action, name, instance_id))
            assert getattr(loader.load_config().channels, "discord")["token"] == "discord-token"
            return {"handled": True, "ok": True, "requires_restart": False, "message": "Discord channel applied without restart."}

        ch_d = _ch(bus, session_manager=_seed_session(d_disc), port=_free_port(), channel_feature_action=disc_hot)
        rd = await _webui_mutate(ch_d, "settings.channel.configure", {
            "name": "discord", "enable": True,
            "values": {"channels.discord.token": "discord-token", "channels.discord.allowChannels": "123, 456", "channels.discord.groupPolicy": "open"},
        })
        assert rd.status_code == 200 and rd.result["saved"] is True and rd.result["name"] == "discord"
        assert "discord-token" not in json.dumps(rd.result) and d_calls == [("enable", "discord", "default")]
        assert rd.result["nanobot_features"]["requires_restart"] is False
        assert json.loads(cfg_disc.read_text(encoding="utf-8"))["channels"]["discord"] == {
            "token": "discord-token", "allowChannels": ["123", "456"], "groupPolicy": "open", "enabled": True,
        }

    d_keep = tmp_path / "cfg_preserve"
    d_keep.mkdir()
    cfg_keep = d_keep / "config.json"
    c_keep = Config()
    setattr(c_keep.channels, "discord", {
        "enabled": True, "token": "old-discord-token", "allowChannels": ["old-channel"],
        "groupPolicy": "mention", "customExtra": "keep-me", "nested": {"value": 42},
    })
    setattr(c_keep.channels, "matrix", {
        "enabled": False, "homeserver": "https://matrix.example", "userId": "@nanobot:matrix.example", "accessToken": "saved-token",
    })
    loader.save_config(c_keep, cfg_keep)
    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", cfg_keep)
        ch_k = _ch(bus, session_manager=_seed_session(d_keep), port=_free_port())
        rk = await _webui_mutate(ch_k, "settings.channel.configure", {
            "name": "discord", "values": {"channels.discord.token": "", "channels.discord.allowChannels": "new-channel"},
        })
        assert rk.status_code == 200 and rk.result["saved_keys"] == ["channels.discord.allowChannels"]
        disc_feat = next(f for f in rk.result["nanobot_features"]["features"] if f["name"] == "discord")
        assert disc_feat["configured"] is True and disc_feat["config_values"]["channels.discord.allowChannels"] == "new-channel"
        assert json.loads(cfg_keep.read_text(encoding="utf-8"))["channels"]["discord"] == {
            "enabled": True, "token": "old-discord-token", "allowChannels": ["new-channel"],
            "groupPolicy": "mention", "customExtra": "keep-me", "nested": {"value": 42},
        }

        rm = await _webui_mutate(ch_k, "settings.channel.configure", {
            "name": "matrix", "values": {"channels.matrix.accessToken": "", "channels.matrix.deviceId": "DEVICE-ID"},
        })
        assert rm.status_code == 200
        mat_data = json.loads(cfg_keep.read_text(encoding="utf-8"))["channels"]["matrix"]
        assert mat_data["accessToken"] == "saved-token" and mat_data["deviceId"] == "DEVICE-ID"

        rmm = await _webui_mutate(ch_k, "settings.channel.configure", {
            "name": "mattermost",
            "values": {
                "channels.mattermost.serverUrl": "https://chat.example.com",
                "channels.mattermost.token": "mattermost-token",
                "channels.mattermost.teamId": "platform",
            },
        })
        assert rmm.status_code == 200
        assert json.loads(cfg_keep.read_text(encoding="utf-8"))["channels"]["mattermost"] == {
            "serverUrl": "https://chat.example.com", "token": "mattermost-token", "teamId": "platform",
        }


# ---------------------------------------------------------------------------
# Group 8: Static Assets, 404, Recovery, Star Prompt, Workspaces & Projects
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_static_assets_404_recovery_and_star_prompt(
    bus: MagicMock, tmp_path: Path,
) -> None:
    from nanobot.webui.star_prompt import StarPromptState, get_webui_dir

    # 1. Static index, asset, SPA fallback, path traversal guard, and 404 on unknown API route
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<!doctype html><title>nbweb</title>")
    (dist / "favicon.svg").write_text("<svg/>")
    (tmp_path / "secret.txt").write_text("classified")
    port = _free_port()
    ch = _ch(bus, session_manager=_seed_session(tmp_path / "ws_state"), static_dist_path=dist, port=port)
    t = asyncio.create_task(ch.start())
    try:
        root = await _http_get(f"http://127.0.0.1:{port}/")
        assert root.status_code == 200 and "nbweb" in root.text
        asset = await _http_get(f"http://127.0.0.1:{port}/favicon.svg")
        assert asset.status_code == 200 and "<svg" in asset.text
        spa = await _http_get(f"http://127.0.0.1:{port}/sessions/abc")
        assert spa.status_code == 200 and "nbweb" in spa.text
        trav = await _http_get(f"http://127.0.0.1:{port}/../secret.txt")
        assert "classified" not in trav.text
        assert (await _http_get(f"http://127.0.0.1:{port}/api/unknown")).status_code == 404
    finally:
        await ch.stop()
        await t

    # 2. recovery.continue mutation dispatches to recovery_action
    recovery_action = AsyncMock(return_value={"status": "resuming", "recovery_id": "recovery-1"})
    ch_rec = _ch(bus, recovery_action=recovery_action, port=_free_port())
    r_rec = await _webui_mutate(ch_rec, "recovery.continue", {"chat_id": "chat-1", "recovery_id": "recovery-1"})
    assert r_rec.status_code == 200 and r_rec.result["status"] == "resuming"
    recovery_action.assert_awaited_once_with("continue", {"chat_id": "chat-1", "recovery_id": "recovery-1"})

    # 3. Star prompt requires authenticated mutation, claims once, and persists dismissal
    state_path = get_webui_dir() / "star-prompt.json"
    state_path.write_text(StarPromptState(
        completed_replies=10, active_days=["2026-09-20", "2026-09-21", "2026-09-22"],
    ).model_dump_json(), encoding="utf-8")
    port_s = _free_port()
    ch_s = _ch(bus, port=port_s)
    t_s = asyncio.create_task(ch_s.start())
    try:
        assert (await _http_get(f"http://127.0.0.1:{port_s}/api/webui/star-prompt/claim")).status_code in {401, 405}
        first = await _webui_mutate(ch_s, "star_prompt.claim", {})
        assert first.status_code == 200 and first.result == {"show": True}
        assert (await _webui_mutate(ch_s, "star_prompt.claim", {})).result == {"show": False}
        assert (await _webui_mutate(ch_s, "star_prompt.dismiss", {})).status_code == 200
        assert StarPromptState.model_validate_json(state_path.read_text()).dismissed_forever
    finally:
        await ch_s.stop()
        await t_s


@pytest.mark.asyncio
async def test_workspace_controls_directories_project_selection_and_remote_new_chat(
    bus: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Workspace payload controls & locations picker for local and remote clients
    for conn, headers in (
        (_REMOTE, {"Host": "nas.example", "X-Forwarded-For": "203.0.113.42"}),
        (_LOCAL, {"Host": "nas.example", "X-Forwarded-For": "203.0.113.42"}),
        (_LOCAL, {"Host": "127.0.0.1:8765"}),
    ):
        ch = _ch(bus, port=_free_port())
        token = ch.gateway.tokens.issue_api_token(300)
        req = _FakeReq({"Authorization": f"Bearer {token}", **headers}, path="/api/workspaces")
        resp = await ch.gateway.http.dispatch(conn, req)
        assert resp.status_code == 200
        payload = json.loads(resp.body.decode())
        assert "locations" not in payload
        picker = _FakeReq(req.headers, path="/api/workspaces?locations=1")
        locations = await ch.gateway.http.dispatch(conn, picker)
        assert json.loads(locations.body)["locations"]["home"] == str(Path.home())
        controls = payload["controls"]
        assert all(controls[k] is True for k in ("can_change_project", "can_browse_directories", "can_resolve_project", "can_manage_favorites"))

    # 2. Remote new_chat accepts server project path with restricted & full access
    d_rem = tmp_path / "remote_chat"
    proj_a, proj_b = d_rem / "remote-project", d_rem / "other-project"
    proj_a.mkdir(parents=True)
    proj_b.mkdir(parents=True)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: d_rem)
        ch_rem = _ch(bus, workspace_path=d_rem, port=_free_port())
        ws_conn = AsyncMock()
        ch_rem._webui_connections.add(ws_conn)
        ws_conn.remote_address = ("192.168.1.5", 50123)
        ws_conn.request = _FakeReq({"Host": "nas.example", "X-Forwarded-For": "203.0.113.42"})
        for proj, mode in ((proj_a, "restricted"), (proj_b, "full")):
            ws_conn.send.reset_mock()
            await ch_rem._dispatch_envelope(ws_conn, "remote-webui", {
                "type": "new_chat", "workspace_scope": {"project_path": str(proj), "access_mode": mode},
            })
            attached = next(p for p in (json.loads(c.args[0]) for c in ws_conn.send.await_args_list) if p.get("event") == "attached")
            scope = ch_rem.gateway.workspaces.scope_for_session_key(f"websocket:{attached['chat_id']}")
            assert scope.project_path == proj.resolve() and scope.access_mode == mode

    # 3. Project directory HTTP read, project resolution, and favorites for both local & remote
    for label, conn in (("local", _LOCAL), ("remote", _REMOTE)):
        cdir = tmp_path / f"proj_{label}"
        root = cdir / "folders"
        (root / "project").mkdir(parents=True)
        (root / "private.txt").write_text("not returned")
        pinned = cdir / "pinned"
        pinned.mkdir()

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.paths.get_data_dir", lambda _d=cdir: _d)
            # Directories read requires auth, filters files, supports partial=1, keeps default scope
            ch = _ch(bus, workspace_path=cdir, port=_free_port())
            dpath = f"/api/workspaces/directories?path={root}"
            unauth = await ch.gateway.http.dispatch(conn, _FakeReq({}, path=dpath))
            assert unauth is not None and unauth.status_code == 401
            token = ch.gateway.tokens.issue_api_token(300)
            ok = await ch.gateway.http.dispatch(conn, _FakeReq({"Authorization": f"Bearer {token}"}, path=dpath))
            assert ok is not None and ok.status_code == 200
            assert json.loads(ok.body)["entries"] == [{"name": "project", "path": str(root / "project")}]
            partial = await ch.gateway.http.dispatch(
                conn, _FakeReq({"Authorization": f"Bearer {token}"}, path=f"/api/workspaces/directories?path={root / 'proj'}&partial=1"),
            )
            assert partial is not None and partial.status_code == 200
            assert json.loads(partial.body)["partial"] is True
            assert json.loads(partial.body)["entries"] == [{"name": "project", "path": str(root / "project")}]
            assert ch.gateway.workspaces.default_scope().project_path == cdir

            # workspace.favorite persists without selecting project or adding to recents
            fav_on = await _webui_mutate(ch, "workspace.favorite", {"path": str(pinned), "pinned": True}, connection=conn)
            assert fav_on.status_code == 200 and fav_on.result == {"favorite_projects": [{"name": "pinned", "path": str(pinned)}]}
            pl_fav = ch.gateway.workspaces.payload(can_change_project=True)
            assert pl_fav["favorite_projects"] == fav_on.result["favorite_projects"] and pl_fav["recent_projects"] == []
            assert pl_fav["default_scope"]["project_path"] == str(cdir)
            fav_off = await _webui_mutate(ch, "workspace.favorite", {"path": str(pinned), "pinned": False}, connection=conn)
            assert fav_off.status_code == 200 and fav_off.result == {"favorite_projects": []}

            # workspace.resolve_project remembers resolved path without changing default scope; missing returns 400
            scope_before = ch.gateway.workspaces.default_scope()
            res_ok = await _webui_mutate(ch, "workspace.resolve_project", {"path": str(root / "project")}, connection=conn)
            assert res_ok.status_code == 200 and res_ok.result == {"name": "project", "path": str(root / "project")}
            assert ch.gateway.workspaces.default_scope() == scope_before
            pl_res = ch.gateway.workspaces.payload(can_change_project=True)
            assert pl_res["recent_projects"] == [{"name": "project", "path": str(root / "project")}]
            res_bad = await _webui_mutate(ch, "workspace.resolve_project", {"path": str(cdir / "missing")}, connection=conn)
            assert res_bad.status_code == 400
            assert ch.gateway.workspaces.payload(can_change_project=True)["recent_projects"] == pl_res["recent_projects"]
