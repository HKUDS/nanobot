"""Tests for LAN mobile QR pairing, per-device bootstrap auth, and revocation."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import stat
from contextlib import suppress
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
import websockets
from aiohttp.test_utils import make_mocked_request
from rich.text import Text
from typer.testing import CliRunner
from websockets.datastructures import Headers
from websockets.http11 import Request as WsRequest

from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.cli import mobile
from nanobot.cli.mobile import app as mobile_cli_app
from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.mobile_pairing import (
    DEVICE_ID_HEADER,
    DEVICE_SECRET_HEADER,
    MOBILE_DEVICES_PATH,
    MOBILE_PAIR_REDEEM_PATH,
    MobileDeviceStore,
    MobilePairingError,
    MobilePairingHTTP,
    build_candidate_urls,
    render_terminal_qr,
)


def decode_pairing_code(value: str) -> dict[str, Any]:
    code = value.removeprefix("nanobot://pair?code=")
    assert code.startswith("nbmp1.")
    encoded = code.removeprefix("nbmp1.")
    data = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
    assert data["v"] == 1
    return data


def _make_services(tmp_path: Path, *, host: str = "0.0.0.0", secret: str = "master-secret"):
    config_path = tmp_path / "config.json"
    cfg = Config()
    ws_cfg = WebSocketConfig(
        enabled=True,
        host=host,
        port=8765,
        token_issue_secret=secret,
        websocket_requires_token=True,
    )
    setattr(cfg.channels, "websocket", ws_cfg.model_dump(by_alias=True, exclude_none=True))
    save_config(cfg, config_path)

    return build_gateway_services(
        config=ws_cfg,
        bus=MessageBus(),
        session_manager=None,
        static_dist_path=None,
        workspace_path=tmp_path / "workspace",
        default_restrict_to_workspace=True,
        config_path=config_path,
        runtime_model_name=lambda: "demo-model",
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
    )


def _mock_remote_connection(peer_ip: str = "192.168.1.7") -> MagicMock:
    conn = MagicMock()
    conn.remote_address = (peer_ip, 54321)
    conn.close = AsyncMock()
    return conn


def _make_json_post(path: str, payload: dict[str, Any], *, remote: str = "192.168.1.7"):
    body = json.dumps(payload).encode("utf-8")

    class _Reader:
        def __init__(self, data: bytes) -> None:
            self._data = data

        async def readexactly(self, n: int) -> bytes:
            assert n == len(self._data)
            return self._data

    req = make_mocked_request(
        "POST",
        path,
        headers={
            "Content-Type": "application/json",
            "Content-Length": str(len(body)),
        },
        payload=_Reader(body),
    )
    object.__setattr__(req, "_remote", remote)
    return req


def test_mobile_device_store_pair_redeem_verify_and_revoke(tmp_path: Path) -> None:
    store = MobileDeviceStore(tmp_path / "webui")
    started = store.start_pair(
        label="My Phone",
        ttl_s=180,
        listening_host="0.0.0.0",
        port=8765,
        override_hosts=["192.168.1.5"],
        gateway_id="gw-1",
        gateway_name="devbox",
    )

    assert started["lan_reachable"] is True
    assert "http://192.168.1.5:8765" in started["urls"]
    assert started["pairing_code"].startswith("nbmp1.")
    assert started["pairing_uri"].startswith("nanobot://pair?code=nbmp1.")

    # Decode both raw code and deep-link URI.
    decoded_code = decode_pairing_code(started["pairing_code"])
    decoded_uri = decode_pairing_code(started["pairing_uri"])
    assert decoded_code == decoded_uri
    assert decoded_code["n"] == "devbox"
    assert decoded_code["g"] == "gw-1"

    # Pairing secret is never stored in plaintext on disk.
    raw_disk = store.path.read_text(encoding="utf-8")
    assert decoded_code["t"] not in raw_disk
    if os.name == "posix":
        assert stat.S_IMODE(store.path.stat().st_mode) == 0o600

    # Redeem succeeds once and issues an independent device secret.
    redeemed = store.redeem_pair(
        pair_token=decoded_code["t"],
        device_name="iQOO V2454A",
        platform="android",
        model="V2454A",
        gateway_id="gw-1",
        gateway_name="devbox",
    )
    assert redeemed["device_id"].startswith("dev_")
    assert redeemed["device_secret"].startswith("nbmd_")
    assert redeemed["device_secret"] not in store.path.read_text(encoding="utf-8")

    # Single-use: second redeem must fail.
    with pytest.raises(MobilePairingError) as exc_info:
        store.redeem_pair(pair_token=decoded_code["t"], device_name="Clone")
    assert exc_info.value.code == "pair_invalid_or_expired"

    # Verify active device and wrong secret.
    assert store.verify_device(redeemed["device_id"], redeemed["device_secret"]) == "ok"
    assert store.verify_device(redeemed["device_id"], "nbmd_wrong_secret_value_0000") == "invalid"

    revoked = store.revoke_device(redeemed["device_id"])
    assert revoked["revoked_at"] is not None
    assert store.verify_device(redeemed["device_id"], redeemed["device_secret"]) == "revoked"

    # Delete removes entry completely.
    assert store.delete_device(redeemed["device_id"]) is True
    assert store.verify_device(redeemed["device_id"], redeemed["device_secret"]) == "invalid"


def test_build_candidate_urls_and_terminal_qr() -> None:
    urls = build_candidate_urls(
        listening_host="127.0.0.1",
        port=8765,
        override_hosts=["192.168.1.5", "http://10.0.0.2:9000/"],
        public_ws_url="wss://gw.example.test/ws",
    )
    assert urls[0] == "https://gw.example.test"
    assert "http://192.168.1.5:8765" in urls
    assert "http://10.0.0.2:9000" in urls

    qr = render_terminal_qr("nanobot://pair?code=nbmp1.test")
    assert "\n" in qr
    assert any(ch in qr for ch in ("█", "▀", "▄"))


@pytest.mark.asyncio
async def test_gateway_mobile_pairing_bootstrap_and_live_revocation(tmp_path: Path) -> None:
    services = _make_services(tmp_path, host="0.0.0.0", secret="master-secret")

    # 1. Start pairing via authenticated WebSocket mutation.
    pair_res = await services.http.dispatch_webui_mutation(
        _mock_remote_connection("127.0.0.1"),
        "mobile_devices.pair_start",
        {"label": "Android Phone", "override_hosts": ["192.168.1.5"]},
    )
    assert pair_res.status_code == 200
    assert pair_res.result is not None
    previous = decode_pairing_code(pair_res.result["pairing_uri"])
    other = services.mobile_devices.start_pair()
    rotated = await services.http.dispatch_webui_mutation(
        _mock_remote_connection("127.0.0.1"), "mobile_devices.pair_start",
        {"replace_pair_id": pair_res.result["pair_id"]},
    )
    assert rotated.status_code == 200 and rotated.result is not None
    assert {p["pair_id"] for p in services.mobile_devices.snapshot()[1]} == {other["pair_id"], rotated.result["pair_id"]}
    stale = await services.handle_body_request(_make_json_post(MOBILE_PAIR_REDEEM_PATH, {"pair_token": previous["t"]}))
    assert stale.status == 401
    decoded = decode_pairing_code(rotated.result["pairing_uri"])
    assert "master-secret" not in rotated.result["pairing_code"]

    # 2. Phone redeems pairing token via POST /api/mobile/pair/redeem.
    redeem_req = _make_json_post(
        MOBILE_PAIR_REDEEM_PATH,
        {
            "pair_token": decoded["t"],
            "device_name": "V2454A",
            "platform": "android",
            "model": "V2454A",
        },
    )
    redeem_resp = await services.handle_body_request(redeem_req)
    assert redeem_resp.status == 201
    redeem_data = json.loads(redeem_resp.body.decode("utf-8"))
    device_id = redeem_data["device_id"]
    device_secret = redeem_data["device_secret"]
    device = services.mobile_devices.snapshot()[0][0]
    assert device.get("pair_id") == rotated.result["pair_id"]
    assert "secret_hash" not in device

    # 3. Phone authenticates /webui/bootstrap using device credentials (NOT master secret).
    bootstrap_req = WsRequest(
        "/webui/bootstrap",
        Headers([
            ("Host", "192.168.1.5:8765"),
            (DEVICE_ID_HEADER, device_id),
            (DEVICE_SECRET_HEADER, device_secret),
        ]),
    )
    boot_resp = await services.http.dispatch(_mock_remote_connection("192.168.1.7"), bootstrap_req)
    assert boot_resp.status_code == 200
    boot_data = json.loads(boot_resp.body.decode("utf-8"))
    ws_token = boot_data["token"]
    api_token = boot_data["api_token"]
    assert "webui.mobile-devices.v1" in boot_data["terminal"]["webui"]["capabilities"]

    # 4. Phone upgrades WebSocket using the issued token and reads GET /api/mobile/devices.
    mobile_ws_conn = _mock_remote_connection("192.168.1.7")
    handshake_resp = services.endpoint.authorize_websocket_handshake(
        mobile_ws_conn, {"token": [ws_token]}, Headers([]),
    )
    assert handshake_resp is None
    assert mobile_ws_conn in services.endpoint.webui_connections

    devices_req = WsRequest(
        MOBILE_DEVICES_PATH,
        Headers([("Authorization", f"Bearer {api_token}")]),
    )
    devices_resp = await services.http.dispatch(_mock_remote_connection("192.168.1.7"), devices_req)
    assert devices_resp.status_code == 200
    devices_data = json.loads(devices_resp.body.decode("utf-8"))
    assert len(devices_data["devices"]) == 1
    assert devices_data["devices"][0]["device_id"] == device_id
    assert "secret_hash" not in devices_data["devices"][0]

    # 5. Revoke device: closes live WS, invalidates API token, blocks future bootstrap.
    revoke_res = await services.http.dispatch_webui_mutation(
        _mock_remote_connection("127.0.0.1"),
        "mobile_devices.revoke",
        {"device_id": device_id},
    )
    assert revoke_res.status_code == 200
    mobile_ws_conn.close.assert_awaited_once_with(code=4001, reason="device_revoked")
    assert mobile_ws_conn not in services.endpoint.webui_connections

    devices_after = await services.http.dispatch(_mock_remote_connection("192.168.1.7"), devices_req)
    assert devices_after.status_code == 401

    boot_after = await services.http.dispatch(_mock_remote_connection("192.168.1.7"), bootstrap_req)
    assert boot_after.status_code == 401
    assert json.loads(boot_after.body.decode("utf-8"))["error"] == "device_revoked"


@pytest.mark.asyncio
async def test_gateway_mobile_enable_lan_updates_loopback_config(tmp_path: Path) -> None:
    services = _make_services(tmp_path, host="127.0.0.1", secret="")
    remote = _mock_remote_connection("192.168.1.7")
    remote.request.headers = Headers([("Host", "localhost:8765")])
    denied = await services.http.dispatch_webui_mutation(remote, "mobile_devices.enable_lan", {})
    assert denied.status_code == 403
    browser = _mock_remote_connection("127.0.0.1")
    browser.request.headers = Headers([("Host", "localhost:8765"), ("Origin", "http://localhost:8765")])
    res = await services.http.dispatch_webui_mutation(browser, "mobile_devices.enable_lan", {})
    assert res.status_code == 200
    assert res.result is not None
    assert res.result["changed"] is True
    assert res.result["requires_restart"] is True

    reloaded = load_config(tmp_path / "config.json")
    # Without a password the gateway would refuse this host and not start again.
    saved = WebSocketConfig.model_validate(getattr(reloaded.channels, "websocket", {}))
    assert saved.host == "0.0.0.0"
    assert saved.token_issue_secret
    assert res.result["new_webui_password"] == saved.token_issue_secret
    again = await services.http.dispatch_webui_mutation(browser, "mobile_devices.enable_lan", {})
    assert again.result is not None and "new_webui_password" not in again.result
    snapshot = services.http._mobile_devices_payload("")
    assert "new_webui_password" not in snapshot
    assert snapshot["requires_restart"] is True
    assert snapshot["lan_reachable"] is False


@pytest.mark.asyncio
async def test_mobile_pairing_http_rate_limit(tmp_path: Path) -> None:
    store = MobileDeviceStore(tmp_path / "webui")
    handler = MobilePairingHTTP(store, gateway_id="gw-1")
    for _ in range(MobilePairingHTTP._RATE_LIMIT_MAX_FAILURES):
        resp = await handler.handle(_make_json_post(MOBILE_PAIR_REDEEM_PATH, {"pair_token": "x" * 32}))
        assert resp.status == 401
    blocked = await handler.handle(_make_json_post(MOBILE_PAIR_REDEEM_PATH, {"pair_token": "x" * 32}))
    assert blocked.status == 429


def test_mobile_cli_pair_list_and_revoke(tmp_path: Path) -> None:
    config_path = tmp_path / "config.json"
    cfg = Config()
    ws_cfg = WebSocketConfig(enabled=True, host="127.0.0.1", port=8765)
    setattr(cfg.channels, "websocket", ws_cfg.model_dump(by_alias=True, exclude_none=True))
    save_config(cfg, config_path)

    runner = CliRunner()
    res = runner.invoke(
        mobile_cli_app,
        ["pair", "--host", "192.168.1.5", "--enable-lan", "--no-qr", "-c", str(config_path)],
    )
    assert res.exit_code == 0, res.output
    assert "nbmp1." in res.output
    assert "http://192.168.1.5:8765" in res.output

    # Extract pairing code and redeem via store.
    code_line = next(line for line in res.output.splitlines() if line.startswith("Pairing code:"))
    code = code_line.split(":", 1)[1].strip()
    token = decode_pairing_code(code)["t"]
    store = MobileDeviceStore(tmp_path / "webui")
    redeemed = store.redeem_pair(pair_token=token, device_name="Pixel Test", platform="android")

    list_res = runner.invoke(mobile_cli_app, ["devices", "-c", str(config_path)])
    assert list_res.exit_code == 0
    assert redeemed["device_id"] in list_res.output
    assert "Pixel Test" in list_res.output
    missing = runner.invoke(mobile_cli_app, ["revoke", "-c", str(config_path)])
    assert missing.exit_code == 2 and "--details" in Text.from_ansi(missing.output).plain

    rev_res = runner.invoke(mobile_cli_app, ["revoke", redeemed["device_id"], "-c", str(config_path)])
    assert rev_res.exit_code == 0
    assert "Revoked" in rev_res.output
    assert store.verify_device(redeemed["device_id"], redeemed["device_secret"]) == "revoked"


def test_mobile_terminal_pair_and_choose_device(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "config.json"
    save_config(Config(), path)
    original = path.read_bytes()
    store = MobileDeviceStore(tmp_path / "webui")
    runner = CliRunner()
    monkeypatch.setattr(mobile, "_interactive_terminal", lambda: True, raising=False)
    config = ["-c", str(path)]
    declined = runner.invoke(mobile_cli_app, ["pair", *config], input="n\n")
    assert "LAN" in declined.output and not store.snapshot()[1]
    assert path.read_bytes() == original

    command = ["pair", "--host", "https://phone.example.test", *config]
    other = runner.invoke(mobile_cli_app, [*command, "--no-wait", "--no-qr"])
    assert other.exit_code == 0 and "Deep link:" in other.output
    other_code = other.output.split("Pairing code:")[1].split()[0]
    other_token = decode_pairing_code(other_code)["t"]
    codes: list[str] = []

    def scan(uri: str) -> str:
        codes.append(uri.split("?code=")[1])
        return "TEST QR"

    def tick(_: float) -> None:
        if not store.snapshot()[0]:
            store.redeem_pair(pair_token=other_token, device_name="Work phone")
        else:
            store.redeem_pair(pair_token=decode_pairing_code(codes[-1])["t"], device_name="Pixel")

    monkeypatch.setattr("nanobot.webui.mobile_pairing.render_terminal_qr", scan)
    monkeypatch.setattr(mobile, "sleep", tick, raising=False)
    result = runner.invoke(mobile_cli_app, command)
    assert result.exit_code == 0, result.output
    assert "TEST QR" in result.output and "Paired Pixel" in result.output
    assert "nbmp1." not in result.output and "Work phone" not in result.output
    listed = runner.invoke(mobile_cli_app, ["devices", *config])
    assert "Pixel" in listed.output and "Work phone" in listed.output and "dev_" not in listed.output
    selected, kept = store.snapshot()[0]
    for answer in ("n", "y"):
        choice = runner.invoke(mobile_cli_app, ["revoke", *config], input=f"9\n1\n{answer}\n")
        assert choice.exit_code == 0, choice.output
        assert selected["name"] in choice.output
        assert bool(store.removed_devices({selected["device_id"]})) == (answer == "y")
    assert not store.removed_devices({kept["device_id"]})
    assert selected["name"] not in runner.invoke(mobile_cli_app, ["devices", *config]).output
    details = runner.invoke(mobile_cli_app, ["devices", "--details", *config])
    assert selected["device_id"] in details.output and "[revoked]" in details.output
    assert path.read_bytes() == original


def test_mobile_terminal_renew_and_cancel(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "config.json"
    save_config(Config(), path)
    store = MobileDeviceStore(tmp_path / "webui")
    monkeypatch.setattr(mobile, "_interactive_terminal", lambda: True, raising=False)
    now = 1800000000
    clock = MagicMock()
    clock.time.side_effect = lambda: now
    monkeypatch.setattr("nanobot.webui.mobile_pairing.time", clock)
    monkeypatch.setattr(mobile, "time", lambda: now)
    outstanding = store.start_pair(ttl_s=900)["pair_id"]
    calls = 0

    def interrupt(_: float) -> None:
        nonlocal calls, now
        calls += 1
        if calls == 1:
            now += 61
        else:
            raise KeyboardInterrupt

    monkeypatch.setattr(mobile, "sleep", interrupt, raising=False)
    result = CliRunner().invoke(mobile_cli_app, [
        "pair", "--host", "https://phone.example.test", "--ttl", "60", "--no-qr", "-c", str(path),
    ], input="y\n")
    assert result.exit_code == 130 and "Pairing cancelled" in result.output
    assert "expired" in result.output and result.output.count("nbmp1.") == 2
    assert [p["pair_id"] for p in store.snapshot()[1]] == [outstanding]


@pytest.mark.asyncio
async def test_pairing_code_carries_the_address_the_webui_was_opened_at(tmp_path: Path) -> None:
    services = _make_services(tmp_path, host="127.0.0.1")

    async def start(*headers: tuple[str, str]) -> dict[str, Any]:
        connection = _mock_remote_connection("127.0.0.1")
        connection.request.headers = Headers(headers)
        res = await services.http.dispatch_webui_mutation(connection, "mobile_devices.pair_start", {})
        assert res.status_code == 200 and res.result is not None
        return res.result

    proxied = await start(("Host", "mac.tailnet.ts.net"), ("X-Forwarded-Proto", "https"))
    assert proxied["urls"] == ["https://mac.tailnet.ts.net"]
    assert proxied["lan_reachable"] is True

    for host in ("127.0.0.1:8765", "0.0.0.0:8765", "[::]:8765", "nanobot.localhost:8765"):
        local = await start(("Host", host))
        assert f"http://{host}" not in local["urls"]
        assert local["lan_reachable"] is False


@pytest.mark.asyncio
@pytest.mark.parametrize("options", [[], ["--delete"]])
async def test_cli_revoke_ends_the_device_connection_on_a_running_gateway(
    tmp_path: Path, options: list[str], monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nanobot.channels.websocket.runtime._DEVICE_CHECK_INTERVAL_S", 0.1)
    services = _make_services(tmp_path, host="127.0.0.1")
    config = services.http.config
    config.port = 0
    channel = WebSocketChannel(config.model_dump(by_alias=True), services.http.bus, gateway=services)
    running = asyncio.create_task(channel.start())
    try:
        async with asyncio.timeout(30):
            while channel._server is None:
                await asyncio.sleep(0.01)
            port = channel._server.sockets[0].getsockname()[1]
            grant = services.tokens.issue_token(60, audience="webui")
            async with (
                httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}") as http,
                websockets.connect(f"ws://127.0.0.1:{port}/?token={grant}") as browser,
            ):
                assert json.loads(await browser.recv())["event"] == "ready"

                async def expect_change() -> None:
                    async with asyncio.timeout(5):
                        assert json.loads(await browser.recv()) == {"event": "mobile_devices_changed"}

                async def connect(name: str):
                    started = await services.http.dispatch_webui_mutation(
                        _mock_remote_connection("127.0.0.1"), "mobile_devices.pair_start", {"label": name},
                    )
                    assert started.status_code == 200 and started.result is not None
                    await expect_change()
                    token = decode_pairing_code(started.result["pairing_code"])["t"]
                    redeemed = await http.post(
                        MOBILE_PAIR_REDEEM_PATH, json={"pair_token": token, "device_name": name},
                    )
                    assert redeemed.status_code == 201
                    device = redeemed.json()
                    await expect_change()  # Redemption must be visible before the phone signs in.
                    boot = (await http.get("/webui/bootstrap", headers={
                        DEVICE_ID_HEADER: device["device_id"], DEVICE_SECRET_HEADER: device["device_secret"],
                    })).json()
                    socket = await websockets.connect(
                        f"ws://127.0.0.1:{port}{boot['ws_path']}?token={boot['token']}&client_id={name}")
                    return device["device_id"], socket, {"Authorization": f"Bearer {boot['api_token']}"}

                # A separate writer, no signed-in phones, and no repeated signals while idle.
                MobileDeviceStore(tmp_path / "webui").start_pair()
                await expect_change()
                with pytest.raises(TimeoutError):
                    await asyncio.wait_for(browser.recv(), timeout=0.25)

                lost_id, lost, lost_auth = await connect("lost")
                _, kept, kept_auth = await connect("kept")
                assert (await http.get(MOBILE_DEVICES_PATH, headers=lost_auth)).status_code == 200

                # Stands in for another process: it shares only the files with the gateway.
                command = ["revoke", lost_id, *options, "-c", str(tmp_path / "config.json")]
                result = await asyncio.to_thread(CliRunner().invoke, mobile_cli_app, command)
                assert result.exit_code == 0, result.output
                await expect_change()

                with suppress(websockets.ConnectionClosed):
                    while True:
                        await lost.recv()
                assert (lost.close_code, lost.close_reason) == (4001, "device_revoked")
                assert (await http.get(MOBILE_DEVICES_PATH, headers=lost_auth)).status_code == 401

                await (await kept.ping())
                assert (await http.get(MOBILE_DEVICES_PATH, headers=kept_auth)).status_code == 200
                await kept.close()
    finally:
        await channel.stop()
        await running


def _pair(store: MobileDeviceStore) -> str:
    token = decode_pairing_code(store.start_pair()["pairing_code"])["t"]
    return store.redeem_pair(pair_token=token)["device_id"]


@pytest.mark.asyncio
async def test_a_silent_phone_does_not_hold_up_the_others(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("nanobot.webui.gateway_endpoint._DEVICE_CLOSE_TIMEOUT_S", 0.05)
    services = _make_services(tmp_path)
    connections: dict[str, MagicMock] = {}
    signed_in_when_closing: list[set[str]] = []
    all_closing = asyncio.Event()

    async def never_answers(**_: Any) -> None:
        signed_in_when_closing.append(services.tokens.device_ids())
        if len(signed_in_when_closing) == 2:
            all_closing.set()
        await asyncio.Event().wait()

    for _ in range(3):
        device_id = _pair(services.mobile_devices)
        connections[device_id] = connection = _mock_remote_connection()
        connection.close.side_effect = never_answers
        connection.transport.abort.side_effect = lambda: all_closing.is_set() or pytest.fail("closed one by one")
        assert services.endpoint.consume_issued_token(connection, services.tokens.issue_token(60, device_id=device_id))
        services.tokens.issue_api_token(60, device_id=device_id)
    *removed, kept = connections
    for device_id in removed:
        services.mobile_devices.revoke_device(device_id)

    async with asyncio.timeout(10):
        await services.endpoint.end_removed_devices()

    assert signed_in_when_closing == [{kept}, {kept}]
    assert [connection.transport.abort.call_count for connection in connections.values()] == [1, 1, 0]


@pytest.mark.asyncio
async def test_an_unreadable_store_neither_loses_nor_signs_out_devices(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    services = _make_services(tmp_path)
    store = services.mobile_devices
    device_id = _pair(store)
    services.tokens.issue_api_token(60, device_id=device_id)
    with monkeypatch.context() as broken:
        broken.setattr(store, "path", MagicMock(read_text=MagicMock(side_effect=PermissionError)))
        with pytest.raises(PermissionError):
            store.start_pair()
        with pytest.raises(PermissionError):
            await services.endpoint.end_removed_devices()
        redeem = await services.mobile_pairing.handle(_make_json_post(MOBILE_PAIR_REDEEM_PATH, {"pair_token": "x" * 32}))
        assert (redeem.status, redeem.headers["Cache-Control"]) == (500, "no-store")
    assert services.tokens.device_ids() == {device_id}
    assert [device["device_id"] for device in store.snapshot()[0]] == [device_id]


@pytest.mark.asyncio
@pytest.mark.parametrize("corrupt", [b'{"devices":', b'[]', b'{"version":1,"devices":[],"pending_pairs":{}}'])
async def test_corrupt_device_file_is_preserved(tmp_path: Path, corrupt: bytes) -> None:
    services = _make_services(tmp_path)
    store = services.mobile_devices
    device_id = _pair(store)
    services.tokens.issue_api_token(60, device_id=device_id)
    store.path.write_bytes(corrupt)
    with pytest.raises(OSError):
        await services.endpoint.end_removed_devices()
    assert services.tokens.device_ids() == {device_id}
    result = await services.http.dispatch_webui_mutation(_mock_remote_connection(), "mobile_devices.pair_start", {})
    assert result.status_code == 500
    assert store.path.read_bytes() == corrupt


@pytest.mark.asyncio
async def test_idle_gateway_skips_device_store_after_expiry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    services = _make_services(tmp_path)
    device_id = _pair(services.mobile_devices)
    services.tokens.issue_token(-1, device_id=device_id)
    services.tokens.issue_api_token(-1, device_id=device_id)
    check = MagicMock(return_value=set())
    monkeypatch.setattr(services.mobile_devices, "removed_devices", check)
    await services.endpoint.end_removed_devices()
    check.assert_not_called()
