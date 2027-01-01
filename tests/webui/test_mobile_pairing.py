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
from nanobot.config.loader import save_config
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
    mobile_origin,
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
    conn.request.headers = Headers([("Host", "localhost:8765")])
    conn.close = AsyncMock()
    return conn


def _make_json_post(path: str, payload: dict[str, Any], *, secure: bool = True):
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
    assert req.transport is not None
    req.transport.is_closing.return_value = False
    return req.clone(remote="192.168.1.7", scheme="https" if secure else "http")


@pytest.mark.asyncio
async def test_loopback_pairing_never_changes_the_listener_or_issues_an_unreachable_invite(tmp_path: Path) -> None:
    services = _make_services(tmp_path, host="127.0.0.1", secret="")
    path = tmp_path / "config.json"
    before = path.read_bytes()
    owner = _mock_remote_connection("127.0.0.1")
    owner.request.headers = Headers([("Host", "localhost:8765")])
    res = await services.http.dispatch_webui_mutation(owner, "mobile_devices.pair_start", {})
    assert res.status_code == 400
    assert path.read_bytes() == before
    assert services.mobile_devices.snapshot() == ([], [])


@pytest.mark.asyncio
async def test_owner_can_decline_a_scan_before_the_phone_gets_access(tmp_path: Path) -> None:
    services = _make_services(tmp_path, host="127.0.0.1")
    store = services.mobile_devices
    code = store.start_pair(public_ws_url="wss://phone.example.test/")
    payload = {"pair_token": decode_pairing_code(code["pairing_code"])["t"], "device_name": "Pixel"}
    scan = asyncio.create_task(services.handle_body_request(_make_json_post(MOBILE_PAIR_REDEEM_PATH, payload)))
    async with asyncio.timeout(3):
        while not scan.done() and not any(p.get("phone") for p in store.snapshot()[1]):
            await asyncio.sleep(0.01)
    assert not scan.done() and not store.snapshot()[0]
    assert store.cancel_pair(code["pair_id"])
    denied = await scan
    assert denied.status == 401 and b"device_secret" not in denied.body
    assert store.snapshot() == ([], [])


def test_unconfirmed_scan_expires_without_granting_access(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    clock = MagicMock()
    clock.time.return_value = 1_800_000_000
    monkeypatch.setattr("nanobot.webui.mobile_pairing.time", clock)
    store = MobileDeviceStore(tmp_path / "webui")
    invite = store.start_pair(public_ws_url="wss://phone.example.test/")
    pair_id = store.request_pair(pair_token=decode_pairing_code(invite["pairing_code"])["t"], device_name="Pixel")
    clock.time.return_value += 46
    with pytest.raises(MobilePairingError):
        store.approve_pair(pair_id)
    with pytest.raises(MobilePairingError):
        store.finish_pair(pair_id)
    assert store.snapshot() == ([], [])


def test_mobile_device_store_pair_redeem_verify_and_revoke(tmp_path: Path) -> None:
    store = MobileDeviceStore(tmp_path / "webui")
    started = store.start_pair(
        label="My Phone",
        ttl_s=180,
        public_ws_url="wss://phone.example.test/",
        gateway_id="gw-1",
    )

    assert store.snapshot()[1][0]["label"] == "My Phone"
    assert started["expires_at"] - started["created_at"] == 180
    assert started["pairing_code"].startswith("nbmp1.")
    assert started["pairing_uri"].startswith("nanobot://pair?code=nbmp1.")

    # Decode both raw code and deep-link URI.
    decoded_code = decode_pairing_code(started["pairing_code"])
    decoded_uri = decode_pairing_code(started["pairing_uri"])
    assert decoded_code == decoded_uri
    assert decoded_code["u"] == ["https://phone.example.test"]
    assert decoded_code["n"] == store.gateway_name
    assert decoded_code["g"] == "gw-1"

    # Pairing secret is never stored in plaintext on disk.
    raw_disk = store.path.read_text(encoding="utf-8")
    assert decoded_code["t"] not in raw_disk
    if os.name == "posix":
        assert stat.S_IMODE(store.path.stat().st_mode) == 0o600

    with pytest.raises(MobilePairingError):
        store.approve_pair(started["pair_id"])
    pair_id = store.request_pair(
        pair_token=decoded_code["t"], device_name="iQOO V2454A", platform="android", model="V2454A",
    )
    assert store.finish_pair(pair_id) is None
    with pytest.raises(MobilePairingError):
        store.request_pair(pair_token=decoded_code["t"], device_name="Clone")
    store.approve_pair(pair_id)
    redeemed = store.finish_pair(pair_id)
    assert redeemed is not None and redeemed["name"] == "iQOO V2454A"
    assert redeemed["device_id"].startswith("dev_")
    assert redeemed["device_secret"].startswith("nbmd_")
    assert redeemed["device_secret"] not in store.path.read_text(encoding="utf-8")

    # Single-use: second redeem must fail.
    with pytest.raises(MobilePairingError) as exc_info:
        store.request_pair(pair_token=decoded_code["t"], device_name="Clone")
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


def test_secure_origin_and_terminal_qr() -> None:
    assert mobile_origin("wss://gw.example.test/ws") == "https://gw.example.test"
    assert mobile_origin("https://[2001:db8::1]:9000") == "https://[2001:db8::1]:9000"
    assert mobile_origin("ws://10.0.0.2:8765/ws") == "http://10.0.0.2:8765"
    assert mobile_origin("http://[fd00::123]:8765") == "http://[fd00::123]:8765"
    for invalid in ("ws://gw.example.test", "http://8.8.8.8", "https://user:secret@example.test",
                    "http://127.0.0.1", "http://0.0.0.0", "http://192.0.2.1", "http://169.254.1.1",
                    "http://100.64.1.1", "http://[2001:db8::2]", "http://192.168.1.7.example.test",
                    "https://127.0.0.1", "https://[::]", "https://nanobot.localhost", "https://gw:99999"):
        assert not mobile_origin(invalid)

    qr = render_terminal_qr("nanobot://pair?code=nbmp1.test")
    assert "\n" in qr
    assert any(ch in qr for ch in ("█", "▀", "▄"))


@pytest.mark.asyncio
async def test_gateway_mobile_pairing_bootstrap_and_live_revocation(tmp_path: Path) -> None:
    services = _make_services(tmp_path, host="0.0.0.0", secret="master-secret")

    services.http.config.ssl_certfile = "test.pem"
    services.http.config.public_ws_url = "wss://phone.example.test/"
    # 1. Closing a QR and starting another must not cancel another owner's invitation.
    owner = _mock_remote_connection("127.0.0.1")
    pair_res = await services.http.dispatch_webui_mutation(owner, "mobile_devices.pair_start", {})
    assert pair_res.status_code == 200 and pair_res.result is not None
    previous = decode_pairing_code(pair_res.result["pairing_uri"])
    other = services.mobile_devices.start_pair(public_ws_url="wss://phone.example.test/")
    cancelled = await services.http.dispatch_webui_mutation(
        owner, "mobile_devices.pair_cancel", {"pair_id": pair_res.result["pair_id"]},
    )
    assert cancelled.status_code == 200
    rotated = await services.http.dispatch_webui_mutation(owner, "mobile_devices.pair_start", {})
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
    scan = asyncio.create_task(services.handle_body_request(redeem_req))
    async with asyncio.timeout(3):
        while not any(p.get("phone") for p in services.mobile_devices.snapshot()[1]):
            await asyncio.sleep(0.01)
    approved = await services.http.dispatch_webui_mutation(
        owner, "mobile_devices.pair_approve", {"pair_id": rotated.result["pair_id"]},
    )
    assert approved.status_code == 200
    redeem_resp = await scan
    assert redeem_resp.status == 201
    redeem_data = json.loads(redeem_resp.body.decode("utf-8"))
    device_id = redeem_data["device_id"]
    device_secret = redeem_data["device_secret"]
    device = services.mobile_devices.snapshot()[0][0]
    assert redeem_data["gateway_id"] == decoded["g"] == services.tokens.instance_id
    assert redeem_data["gateway_name"] == decoded["n"]
    assert device["pair_id"] == rotated.result["pair_id"]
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
    for action in ("pair_start", "pair_approve", "pair_cancel", "delete"):
        denied = await services.http.dispatch_webui_mutation(mobile_ws_conn, f"mobile_devices.{action}", {})
        assert denied.status_code == 403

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
    assert not devices_data["can_manage"] and not devices_data["pending_pairs"]
    services.http.config.ssl_certfile = ""
    for req in (bootstrap_req, devices_req):
        req.headers["X-Forwarded-Proto"] = "https"
        assert (await services.http.dispatch(_mock_remote_connection(), req)).status_code in {401, 403}
    services.http.config.ssl_certfile = "test.pem"

    # 5. Remove the device from Settings and invalidate its connection and credentials.
    removed = await services.http.dispatch_webui_mutation(owner, "mobile_devices.delete", {"device_id": device_id})
    assert removed.status_code == 200
    assert not services.mobile_devices.snapshot()[0]
    mobile_ws_conn.close.assert_awaited_once_with(code=4001, reason="device_revoked")
    assert mobile_ws_conn not in services.endpoint.webui_connections

    devices_after = await services.http.dispatch(_mock_remote_connection("192.168.1.7"), devices_req)
    assert devices_after.status_code == 401

    boot_after = await services.http.dispatch(_mock_remote_connection("192.168.1.7"), bootstrap_req)
    assert boot_after.status_code == 401
    assert boot_after.body == b"Unauthorized"


@pytest.mark.asyncio
async def test_direct_lan_pairing_and_device_access(tmp_path: Path) -> None:
    services = _make_services(tmp_path)
    authority = "192.168.1.5:8765"
    owner = _mock_remote_connection("192.168.1.5")
    owner.request.headers = Headers([("Host", authority)])
    invitation = await services.http.dispatch_webui_mutation(owner, "mobile_devices.pair_start", {})
    assert invitation.status_code == 200 and invitation.result is not None
    code = decode_pairing_code(invitation.result["pairing_code"])
    assert code["u"] == [f"http://{authority}"]
    req = _make_json_post(MOBILE_PAIR_REDEEM_PATH, {"pair_token": code["t"]}, secure=False)
    req = req.clone(remote="192.168.1.7", scheme="http", headers={**req.headers, "Host": authority})
    for peer, headers in [("8.8.8.8", {}), ("192.168.1.7", {"Host": "public.example"}),
                          ("192.168.1.7", {"Forwarded": "for=8.8.8.8"})]:
        blocked = req.clone(remote=peer, headers={**req.headers, **headers})
        assert (await services.handle_body_request(blocked)).status == 403
    scan = asyncio.create_task(services.handle_body_request(req))
    async with asyncio.timeout(3):
        while not scan.done() and not services.mobile_devices.snapshot()[1][0].get("phone"):
            await asyncio.sleep(0.01)
    assert not scan.done() and not services.mobile_devices.snapshot()[0]
    approved = await services.http.dispatch_webui_mutation(
        owner, "mobile_devices.pair_approve", {"pair_id": invitation.result["pair_id"]},
    )
    assert approved.status_code == 200
    device = json.loads((await scan).body)
    phone = _mock_remote_connection()
    phone.request.headers = Headers([("Host", authority)])
    credentials = Headers([("Host", authority), (DEVICE_ID_HEADER, device["device_id"]),
                           (DEVICE_SECRET_HEADER, device["device_secret"])])
    boot = WsRequest("/webui/bootstrap", credentials)
    remote = _mock_remote_connection("8.8.8.8")
    assert (await services.http.dispatch(remote, boot)).status_code == 403
    session = json.loads((await services.http.dispatch(phone, boot)).body)
    assert session["ws_url"].startswith(f"ws://{authority}/")
    auth = Headers([("Host", authority), ("Authorization", f"Bearer {session['api_token']}")])
    assert (await services.http.dispatch(remote, WsRequest(MOBILE_DEVICES_PATH, auth))).status_code == 401
    listing = await services.http.dispatch(phone, WsRequest(MOBILE_DEVICES_PATH, auth))
    assert listing.status_code == 200 and not json.loads(listing.body)["can_manage"]
    extra = json.loads((await services.http.dispatch(phone, boot)).body)
    assert not services.endpoint.consume_issued_token(remote, extra["token"], phone.request.headers)
    assert services.endpoint.consume_issued_token(phone, session["token"], phone.request.headers)
    assert (await services.http.dispatch_webui_mutation(phone, "mobile_devices.pair_start", {})).status_code == 403
    assert (await services.http.dispatch_webui_mutation(owner, "mobile_devices.delete", device)).status_code == 200
    phone.close.assert_awaited_once_with(code=4001, reason="device_revoked")


@pytest.mark.asyncio
async def test_redeem_requires_https_before_consuming_code(tmp_path: Path) -> None:
    services = _make_services(tmp_path)
    store = services.mobile_devices
    started = store.start_pair(public_ws_url="wss://phone.example.test/")
    data = {"pair_token": decode_pairing_code(started["pairing_code"])["t"]}
    req = _make_json_post(MOBILE_PAIR_REDEEM_PATH, data, secure=False).clone(
        headers={"X-Forwarded-Proto": "https"},
    )
    assert (await services.handle_body_request(req)).status == 403
    assert store.request_pair(pair_token=data["pair_token"]) == started["pair_id"]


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
        ["pair", "--host", "https://phone.example.test", "--no-qr", "-c", str(config_path)],
    )
    assert res.exit_code == 0, res.output
    assert "nbmp1." in res.output
    assert "https://phone.example.test" in res.output
    assert "Settings" in res.output

    # Extract pairing code and redeem via store.
    code_line = next(line for line in res.output.splitlines() if line.startswith("Pairing code:"))
    code = code_line.split(":", 1)[1].strip()
    token = decode_pairing_code(code)["t"]
    store = MobileDeviceStore(tmp_path / "webui")
    pair_id = store.request_pair(pair_token=token, device_name="Pixel Test", platform="android")
    store.approve_pair(pair_id)
    redeemed = store.finish_pair(pair_id)
    assert redeemed is not None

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
    monkeypatch.setattr(mobile, "_interactive_terminal", lambda: True)
    config = ["-c", str(path)]
    for args in ([], ["--host", "http://phone.example.test"]):
        declined = runner.invoke(mobile_cli_app, ["pair", *args, *config])
        assert declined.exit_code != 0 and not store.snapshot()[1]
        assert path.read_bytes() == original

    lan = ["pair", "--host", "http://192.168.1.5:8765", *config]
    declined = runner.invoke(mobile_cli_app, lan, input="n\n")
    assert "without encryption" in declined.output and not store.snapshot()[1]
    scripted = runner.invoke(mobile_cli_app, [*lan, "--no-wait", "--no-qr"])
    assert scripted.exit_code == 0 and "http://192.168.1.5:8765" in scripted.output
    assert store.cancel_pair(store.snapshot()[1][0]["pair_id"])
    command = ["pair", "--host", "https://phone.example.test", *config]
    other = runner.invoke(mobile_cli_app, [*command, "--no-wait", "--no-qr"])
    assert other.exit_code == 0 and "Deep link:" in other.output
    other_code = other.output.split("Pairing code:")[1].split()[0]
    other_token = decode_pairing_code(other_code)["t"]
    codes: list[str] = []

    def scan(uri: str) -> str:
        codes.append(uri.split("?code=")[1])
        return "TEST QR"

    requested = ""

    def tick(_: float) -> None:
        nonlocal requested
        if not store.snapshot()[0]:
            first = store.request_pair(pair_token=other_token, device_name="Work phone")
            store.approve_pair(first)
            assert store.finish_pair(first)
        elif not requested:
            requested = store.request_pair(pair_token=decode_pairing_code(codes[-1])["t"], device_name="Pixel")
        else:
            assert store.finish_pair(requested)

    monkeypatch.setattr("nanobot.webui.mobile_pairing.render_terminal_qr", scan)
    monkeypatch.setattr(mobile, "sleep", tick)
    declined = runner.invoke(mobile_cli_app, command, input="n\n")
    assert "Pairing cancelled" in declined.output and not store.snapshot()[1]
    requested = ""
    result = runner.invoke(mobile_cli_app, command, input="y\n")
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
    monkeypatch.setattr(mobile, "_interactive_terminal", lambda: True)
    now = 1800000000
    clock = MagicMock()
    clock.time.side_effect = lambda: now
    monkeypatch.setattr("nanobot.webui.mobile_pairing.time", clock)
    monkeypatch.setattr(mobile, "time", lambda: now)
    outstanding = store.start_pair(ttl_s=900, public_ws_url="wss://phone.example.test/")["pair_id"]
    calls = 0

    def interrupt(_: float) -> None:
        nonlocal calls, now
        calls += 1
        if calls == 1:
            now += 61
        else:
            raise KeyboardInterrupt

    monkeypatch.setattr(mobile, "sleep", interrupt)
    result = CliRunner().invoke(mobile_cli_app, [
        "pair", "--host", "https://phone.example.test", "--ttl", "60", "--no-qr", "-c", str(path),
    ], input="y\n")
    assert result.exit_code == 130 and "Pairing cancelled" in result.output
    assert "expired" in result.output and result.output.count("nbmp1.") == 2
    assert [p["pair_id"] for p in store.snapshot()[1]] == [outstanding]


@pytest.mark.asyncio
async def test_pairing_code_carries_the_address_the_webui_was_opened_at(tmp_path: Path) -> None:
    services = _make_services(tmp_path, host="127.0.0.1")

    connection = _mock_remote_connection("127.0.0.1")
    connection.request.headers = Headers([("Host", "mac.tailnet.ts.net"), ("X-Forwarded-Proto", "https")])
    res = await services.http.dispatch_webui_mutation(connection, "mobile_devices.pair_start", {})
    assert res.status_code == 200 and res.result is not None
    assert decode_pairing_code(res.result["pairing_uri"])["u"] == ["https://mac.tailnet.ts.net"]
    remote = _mock_remote_connection()
    remote.request.headers = connection.request.headers
    assert (await services.http.dispatch_webui_mutation(remote, "mobile_devices.pair_start", {})).status_code == 403


@pytest.mark.asyncio
@pytest.mark.parametrize("options", [[], ["--delete"]])
async def test_cli_revoke_ends_the_device_connection_on_a_running_gateway(
    tmp_path: Path, options: list[str], monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nanobot.channels.websocket.runtime._DEVICE_CHECK_INTERVAL_S", 0.1)
    services = _make_services(tmp_path, host="127.0.0.1")
    config = services.http.config
    config.port = 0
    config.public_ws_url = "wss://phone.example.test/"
    proxy_headers = {"X-Forwarded-Proto": "https"}
    channel = WebSocketChannel(config.model_dump(by_alias=True), services.http.bus, gateway=services)
    running = asyncio.create_task(channel.start())
    try:
        async with asyncio.timeout(30):
            while channel._server is None:
                await asyncio.sleep(0.01)
            port = channel._server.sockets[0].getsockname()[1]
            grant = services.tokens.issue_token(60, audience="webui")
            async with (
                httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", headers=proxy_headers) as http,
                websockets.connect(f"ws://127.0.0.1:{port}/?token={grant}") as browser,
            ):
                assert json.loads(await browser.recv())["event"] == "ready"

                async def expect_change() -> None:
                    async with asyncio.timeout(5):
                        assert json.loads(await browser.recv()) == {"event": "mobile_devices_changed"}

                async def connect(name: str):
                    started = await services.http.dispatch_webui_mutation(
                        _mock_remote_connection("127.0.0.1"), "mobile_devices.pair_start", {},
                    )
                    assert started.status_code == 200 and started.result is not None
                    await expect_change()
                    token = decode_pairing_code(started.result["pairing_code"])["t"]
                    scan = asyncio.create_task(http.post(
                        MOBILE_PAIR_REDEEM_PATH, json={"pair_token": token, "device_name": name},
                    ))
                    await expect_change()
                    assert not scan.done()
                    services.mobile_devices.approve_pair(started.result["pair_id"])
                    redeemed = await scan
                    assert redeemed.status_code == 201
                    device = redeemed.json()
                    # The notifier may coalesce approval and registration into one update.
                    await expect_change()
                    while True:
                        try:
                            event = await asyncio.wait_for(browser.recv(), timeout=0.25)
                        except TimeoutError:
                            break
                        assert json.loads(event) == {"event": "mobile_devices_changed"}
                    credentials = {DEVICE_ID_HEADER: device["device_id"], DEVICE_SECRET_HEADER: device["device_secret"]}
                    boot = (await http.get("/webui/bootstrap", headers=credentials)).json()
                    socket = await websockets.connect(
                        f"ws://127.0.0.1:{port}{boot['ws_path']}?token={boot['token']}&client_id={name}",
                        additional_headers=proxy_headers,
                    )
                    return credentials, socket, {"Authorization": f"Bearer {boot['api_token']}"}

                # A separate writer, no signed-in phones, and no repeated signals while idle.
                MobileDeviceStore(tmp_path / "webui").start_pair(public_ws_url=config.public_ws_url)
                await expect_change()
                with pytest.raises(TimeoutError):
                    await asyncio.wait_for(browser.recv(), timeout=0.25)

                credentials, lost, lost_auth = await connect("lost")
                _, kept, kept_auth = await connect("kept")
                assert (await http.get(MOBILE_DEVICES_PATH, headers=lost_auth)).status_code == 200

                # Stands in for another process: it shares only the files with the gateway.
                command = ["revoke", credentials[DEVICE_ID_HEADER], *options, "-c", str(tmp_path / "config.json")]
                result = await asyncio.to_thread(CliRunner().invoke, mobile_cli_app, command)
                assert result.exit_code == 0, result.output
                await expect_change()

                with suppress(websockets.ConnectionClosed):
                    while True:
                        await lost.recv()
                assert (lost.close_code, lost.close_reason) == (4001, "device_revoked")
                assert (await http.get(MOBILE_DEVICES_PATH, headers=lost_auth)).status_code == 401
                denied = await http.get("/webui/bootstrap", headers=credentials)
                assert denied.status_code == 401
                if options:
                    assert denied.text == "Unauthorized"
                else:
                    assert denied.json()["error"] == "device_revoked"

                await (await kept.ping())
                assert (await http.get(MOBILE_DEVICES_PATH, headers=kept_auth)).status_code == 200
                await kept.close()
    finally:
        await channel.stop()
        await running


def _pair(store: MobileDeviceStore) -> str:
    token = decode_pairing_code(store.start_pair(public_ws_url="wss://phone.example.test/")["pairing_code"])["t"]
    pair_id = store.request_pair(pair_token=token)
    store.approve_pair(pair_id)
    result = store.finish_pair(pair_id)
    assert result
    return result["device_id"]


@pytest.mark.asyncio
async def test_a_silent_phone_does_not_hold_up_the_others(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("nanobot.webui.gateway_endpoint._DEVICE_CLOSE_TIMEOUT_S", 0.05)
    services = _make_services(tmp_path)
    services.http.config.ssl_certfile = "test.pem"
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
        token = services.tokens.issue_token(60, device_id=device_id)
        assert services.endpoint.consume_issued_token(connection, token, connection.request.headers)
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
            store.start_pair(public_ws_url="wss://phone.example.test/")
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
    services.http.config.public_ws_url = "wss://phone.example.test/"
    result = await services.http.dispatch_webui_mutation(_mock_remote_connection("127.0.0.1"), "mobile_devices.pair_start", {})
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
