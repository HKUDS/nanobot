import asyncio
import base64
import json
import socket
import sys
import time
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from aiohttp.test_utils import make_mocked_request
from websockets.asyncio.client import ClientConnection, connect
from websockets.asyncio.server import serve
from websockets.datastructures import Headers
from websockets.exceptions import InvalidStatus
from websockets.http11 import Request

from nanobot.channels.websocket.binary_http import BinaryHTTPBridge
from nanobot.channels.websocket.runtime import TrustedProxyAuthConfig, WebSocketConfig
from nanobot.webui import remote_ssh
from nanobot.webui.client_contract import webui_contract
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.local_client_assets import LocalClientAssets
from nanobot.webui.remote_proxy import RemoteProxy
from nanobot.webui.remote_ssh import RemoteProfile, Tunnel, open_tunnel

ROOT = "synthetic-remote-root"
MEDIA = "/api/media/AAAAAAAAAAAAAAAAAAAAAA/remoteFilePayload"
SIZED_MEDIA = MEDIA + "#nb-size=13x7"


class _DirectTunnel:
    def __init__(self, port: int) -> None:
        self.port = port
        self.active = True

    async def pause(self) -> None:
        self.active = False

    def resume(self, *_args, **_kwargs) -> None:
        self.active = True

    async def close(self) -> None:
        self.active = False


def _remote_fixture(*, use_real_tunnel: bool):
    @pytest.fixture
    async def _fixture(tmp_path, monkeypatch):
        monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
        assets = tmp_path / "local-dist"
        assets.mkdir()
        (assets / "index.html").write_text("<!doctype html><title>Local nanobot</title>", encoding="utf-8")
        (assets / "_app" / "immutable").mkdir(parents=True)
        for name in ["immutable/index-AbcD1234.js", "immutable/index-AbcD1234.css", "index.js"]:
            (assets / "_app" / name).write_text("local client asset", encoding="utf-8")
        monkeypatch.setattr("nanobot.webui.remote_proxy.LocalClientAssets", lambda: LocalClientAssets(assets))
        config = WebSocketConfig(host="127.0.0.1", token_issue_secret=ROOT, path="/custom/ws")
        services = build_gateway_services(
            config=config, bus=MagicMock(), session_manager=None, static_dist_path=None,
            workspace_path=tmp_path, config_path=tmp_path / "config.json",
            default_restrict_to_workspace=False, runtime_model_name=None,
            runtime_surface="browser", runtime_capabilities_overrides=None,
        )
        seen, children = [], []
        state = SimpleNamespace(block=asyncio.Event(), entered=asyncio.Event(), ws_redirect=False,
                                binary_upload=False,
                                contract={"version": "0.3.5", "min_protocol": 1, "max_protocol": 1,
                                          "capabilities": ["webui.core.v1"]})

        async def process(connection, request):
            seen.append(request)
            path = urlsplit(request.path).path
            if path.startswith("/_app/"):
                response = connection.respond(200, "fixture asset")
                response.headers["Content-Type"] = "application/javascript"
                response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
                if "private" in request.path:
                    response.headers["Cache-Control"] = "private, no-store"
                if "cookie" in request.path:
                    response.headers["Set-Cookie"] = "session=private"
                return response
            if path == "/redirect" or (state.ws_redirect and path == config.path):
                response = connection.respond(302, "redirect")
                response.headers["Location"] = "http://127.0.0.1:1/?token=" + ROOT
                response.headers["Set-Cookie"] = "credential=" + ROOT
                return response
            if path == "/api/fixture" or path == "/api/block":
                if not services.tokens.check_api_token(request):
                    return connection.respond(401, "Unauthorized")
                if path == "/api/block":
                    state.entered.set()
                    await state.block.wait()
                response = connection.respond(200, json.dumps({"text": f"![image]({SIZED_MEDIA})"}))
                response.headers["Content-Type"] = "application/json"
                response.headers["Set-Cookie"] = "credential=" + ROOT
                return response
            if path == MEDIA:
                assert request.headers.get("Authorization") is None
                response = connection.respond(206, "bytes")
                response.headers["Content-Type"] = "image/png"
                response.headers["Content-Range"] = "bytes 0-4/10"
                return response
            response = await services.endpoint.process_request(connection, request, is_allowed=lambda _: True)
            if path == "/webui/bootstrap" and response.status_code == 200:
                payload = json.loads(response.body)
                payload["terminal"]["webui"] = state.contract
                response.body = json.dumps(payload).encode()
                del response.headers["Content-Length"]
                response.headers["Content-Length"] = str(len(response.body))
            return response

        async def messages(ws):
            assert ws in services.endpoint.webui_connections
            assert ws.request.headers.get("X-Nanobot-Auth") is None
            try:
                await ws.send(json.dumps({"ready": True, "media": SIZED_MEDIA,
                                          "query": parse_qs(urlsplit(ws.request.path).query).get("client_id"),
                                          **({"event": "ready", "upload": services.uploads.issue(ws)}
                                             if state.binary_upload else {})}))
                async for message in ws:
                    await ws.send(message)
            finally:
                services.uploads.revoke(ws)

        bridge = BinaryHTTPBridge(services.handle_body_request)
        async with serve(messages, "127.0.0.1", 0, process_request=process,
                         create_connection=bridge.connection_factory, max_size=64 * 1024 * 1024) as server:
            port = server.sockets[0].getsockname()[1]
            profile = RemoteProfile(name="Test", host="fixture.test")
            if use_real_tunnel:
                real_spawn = asyncio.create_subprocess_exec
                monkeypatch.setattr(remote_ssh.shutil, "which", lambda _: "fixture-ssh")
                monkeypatch.setattr(remote_ssh.SSHMaster, "arguments", AsyncMock(side_effect=lambda channel: channel))
                pipe = f"""
import os, socket, threading
upstream = socket.create_connection(('127.0.0.1', {port}))
def upload():
    while data := os.read(0, 65536):
        upstream.sendall(data)
    upstream.shutdown(socket.SHUT_WR)
threading.Thread(target=upload, daemon=True).start()
while data := upstream.recv(65536):
    os.write(1, data)
"""

                async def spawn(*args, **kwargs):
                    child = await real_spawn(sys.executable, "-u", "-c", pipe, **kwargs)
                    children.append(child)
                    return child

                monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
                tunnel = await open_tunnel(profile, port)
            else:
                tunnel = _DirectTunnel(port)
            proxy = await RemoteProxy.open(tunnel, ROOT, services.tokens.instance_id)
            try:
                async with httpx.AsyncClient(trust_env=False) as client:
                    yield SimpleNamespace(proxy=proxy, tunnel=tunnel, client=client, services=services,
                                          seen=seen, state=state, profile=profile, port=port)
            finally:
                state.block.set()
                await proxy.close()
                await bridge.shutdown()
                services.uploads.store.clear()
                assert all(child.returncode is not None for child in children)

    return _fixture


remote = _remote_fixture(use_real_tunnel=False)
real_tunnel_remote = _remote_fixture(use_real_tunnel=True)


async def bootstrap(remote, headers=None):
    response = await remote.client.get(remote.proxy.origin + "/webui/bootstrap", headers=(
        headers or {"X-Nanobot-Auth": remote.proxy.secret}
    ))
    assert response.status_code == 200, response.text
    return response.json()


async def test_local_assets_serving_and_missing_paths_never_reach_remote(remote):
    for path, cacheable in (
        ("/_app/immutable/index-AbcD1234.js", True),
        ("/_app/immutable/index-AbcD1234.css", True),
        ("/_app/index.js", False),
        ("/", False),
    ):
        response = await remote.client.get(remote.proxy.origin + path)
        assert response.status_code == 200, path
        assert response.headers["cache-control"] == (
            "private, max-age=31536000, immutable" if cacheable else "no-cache"
        ), path
        assert response.headers["x-nanobot-ui"] == "local", path
        assert "set-cookie" not in response.headers, path
        assert remote.seen == [], path
        assert "local" in response.text.lower(), path

    for page in ("/t/some-topic", "/settings/hosts"):
        response = await remote.client.get(remote.proxy.origin + page, headers={"Accept": "text/html"})
        assert response.status_code == 200 and "Local nanobot" in response.text, page
        assert response.headers["cache-control"] == "no-cache", page
    for path in ("/auth/callback", "/webui/anything", "/missing.js"):
        response = await remote.client.get(remote.proxy.origin + path, headers={"Accept": "text/html"})
        assert response.status_code == 404, path

    for missing_path in (
        "/_app/remote-only-AbcD1234.js",
        "/auth/callback",
        "/missing",
        "/_app/%2e%2e/config.json",
        "/_app/%2e%2e/%2e%2e/config.json",
        "/_app/foo%5cbar.js",
    ):
        assert (await remote.client.get(remote.proxy.origin + missing_path)).status_code == 404, missing_path
        assert remote.seen == [], missing_path


async def test_static_and_compressed_symlinks_cannot_escape_local_bundle(remote, tmp_path):
    outside_js = tmp_path / "private.js"
    outside_js.write_text("not a UI asset", encoding="utf-8")
    escape_link = remote.proxy.assets.directory / "_app" / "escape.js"

    outside_gz = tmp_path / "private.gz"
    outside_gz.write_bytes(b"not a UI asset")
    gz_link = remote.proxy.assets.directory / "_app" / "index.js.gz"

    try:
        escape_link.symlink_to(outside_js)
        gz_link.symlink_to(outside_gz)
    except OSError:
        pytest.skip("This platform does not permit unprivileged symlinks")

    assert (await remote.client.get(remote.proxy.origin + "/_app/escape.js")).status_code == 404
    assert remote.seen == []

    response = await remote.client.get(remote.proxy.origin + "/_app/index.js", headers={
        "Accept-Encoding": "gzip",
    })
    assert response.status_code == 404
    assert remote.seen == []


async def test_bootstrap_origin_contract_and_token_issuer_guards(remote):
    for headers in (
        {"Host": "evil.test"},
        {"Origin": "https://evil.test"},
        {"Origin": "null"},
    ):
        response = await remote.client.get(remote.proxy.origin + "/webui/bootstrap", headers={
            "X-Nanobot-Auth": remote.proxy.secret, **headers,
        })
        assert response.status_code == 403, headers
        assert remote.seen == [], headers

    original_contract = remote.state.contract
    for contract, error in (
        (None, "webui_compatibility_unknown"),
        ({**webui_contract(), "min_protocol": 2, "max_protocol": 2}, "client_update_required"),
        ({**webui_contract(), "capabilities": []}, "host_update_required"),
    ):
        remote.state.contract = contract
        response = await remote.client.get(remote.proxy.origin + "/webui/bootstrap",
                                           headers={"X-Nanobot-Auth": remote.proxy.secret})
        assert response.status_code == 409, error
        assert response.json()["error"] == error
        assert "token" not in response.json() and ROOT not in response.text
        assert not remote.proxy._api and not remote.proxy._ws
    remote.state.contract = original_contract

    remote.services.http.config.token_issue_path = "/_app/token"
    remote.proxy.resume(ROOT, remote.services.tokens.instance_id, "/_app/token")
    issued = await bootstrap(remote)
    for path in ("/_app/token", "/_app/token/", "/_app/token?token=" + issued["api_token"]):
        response = await remote.client.get(remote.proxy.origin + path, headers={"X-Nanobot-Auth": remote.proxy.secret})
        assert response.status_code == 403, path
    remote.services.http.config.token_issue_path = "/webui/bootstrap"
    assert (await remote.client.get(remote.proxy.origin + "/webui/bootstrap", headers={
        "X-Nanobot-Auth": remote.proxy.secret,
    })).status_code == 502


async def test_search_post_direct_and_through_remote_origin(remote, monkeypatch, tmp_path):
    from agent.session_helpers import append_session_history

    from nanobot.session.manager import SessionManager
    from nanobot.webui.history import fact_from_record

    sessions = SessionManager(tmp_path / 'search-workspace')
    append_session_history(sessions, 'websocket:old', [fact_from_record({'event': 'user', 'text': 'old needle'})])
    monkeypatch.setattr(remote.services.session_search, 'sessions', sessions)
    issued = await bootstrap(remote)
    local_token = issued['api_token']
    remote_token = remote.services.tokens.issue_api_token(60)
    payload = {'query': 'needle', 'chatIds': ['missing' + str(i) for i in range(3000)] + ['old']}
    try:
        for origin, token in [(f'http://127.0.0.1:{remote.port}', remote_token), (remote.proxy.origin, local_token)]:
            url = origin + '/api/session-search'
            assert (await remote.client.post(url, json=payload)).status_code == 401
            headers = {'Authorization': 'Bearer ' + token}
            response = await remote.client.post(url, json=payload, headers=headers)
            assert response.status_code == 200 and response.json()['matches'][0]['preview'] == 'old needle'
            assert response.headers['cache-control'] == 'no-store'
            assert (await remote.client.post(url + '?other=route', json=payload, headers=headers)).status_code in {404, 405}
    finally:
        await sessions.state.aclose()


async def test_preview_post_requires_api_auth_direct_and_through_remote_origin(remote, monkeypatch):
    url = "https://site.test/page"
    card = {"domain": "site.test", "title": "Fixture", "description": "", "image": None}
    fetched = []

    async def preview(target, *, proxy):
        fetched.append((target, proxy))
        return card

    monkeypatch.setattr("nanobot.webui.link_preview.fetch_link_preview", preview)
    issued = await bootstrap(remote)
    direct = f"http://127.0.0.1:{remote.port}/api/link-preview"
    proxy = remote.proxy.origin + "/api/link-preview"
    for endpoint in [direct, proxy]:
        denied = await remote.client.post(endpoint, json={"url": url})
        assert denied.status_code == 401
    assert not fetched
    headers = {"Authorization": "Bearer " + issued["api_token"]}
    assert (await remote.client.post(proxy, content=b"x" * 16385, headers={
        **headers, "Content-Type": "application/json"})).status_code == 400
    assert (await remote.client.post(proxy, json={"url": "file:///private"}, headers=headers)).status_code == 400
    assert not fetched
    response = await remote.client.post(proxy, json={"url": url}, headers=headers)
    assert response.status_code == 200 and response.json() == card
    assert response.headers["cache-control"] == "no-store"
    assert fetched == [(url, None)]
    config_path = remote.services.settings.config.path

    def configure_web_proxy(proxy_address):
        config_path.write_text(json.dumps({
            "network": {"proxy": proxy_address}, "tools": {"web": {"enable": False, "useProxy": True}},
        }), encoding="utf-8")

    configure_web_proxy(None)
    assert (await remote.client.post(proxy, json={"url": url}, headers=headers)).status_code == 422
    assert fetched == [(url, None)]
    configure_web_proxy("http://proxy.test:3128")
    remote.services.http.config.trusted_proxy_auth = TrustedProxyAuthConfig(
        trusted_peer_cidrs=["127.0.0.1/32"], assertion_header="X-Verified-User")
    assert (await remote.client.post(direct, json={"url": url})).status_code == 401
    response = await remote.client.post(direct, json={"url": url}, headers={"X-Verified-User": "alice"})
    assert response.status_code == 200 and response.json() == card
    assert fetched == [(url, None), (url, "http://proxy.test:3128")]


async def test_remote_credentials_isolation_auth_parsing_and_redirects(remote):
    first, second = await asyncio.gather(bootstrap(remote), bootstrap(remote))
    assert first["token"] != second["token"]
    for issued in (first, second):
        assert ROOT not in json.dumps(issued)
        assert issued["token"] not in remote.services.tokens.issued_tokens
        assert issued["api_token"] not in remote.services.tokens.api_tokens
        assert issued["ws_url"].startswith(f"ws://127.0.0.1:{remote.proxy.port}/remote-session/")
        response = await remote.client.get(remote.proxy.origin + "/api/fixture", headers={
            "Authorization": "Bearer " + issued["api_token"], "Cookie": "injected=1",
            "X-Forwarded-User": "admin", "X-Forwarded-Host": "evil.test",
        })
        assert response.status_code == 200
        assert MEDIA not in response.text and ROOT not in response.text
        assert "set-cookie" not in response.headers
        request = remote.seen[-1]
        assert request.headers.get("Cookie") is None
        assert request.headers.get("X-Forwarded-User") is None
        assert request.headers.get("X-Forwarded-Host") is None
        assert request.headers["Authorization"] != "Bearer " + issued["api_token"]

    for query in ("?token={token}&token=evil", "?%74oken={token}&token=evil"):
        response = await remote.client.get(
            remote.proxy.origin + "/api/fixture" + query.format(token=first["api_token"])
        )
        assert response.status_code == 401, query

    bearer_issued = await bootstrap(remote, {"authorization": "bearer " + remote.proxy.secret})
    response = await remote.client.get(remote.proxy.origin + "/api/fixture?%74oken=" + bearer_issued["api_token"])
    assert response.status_code == 200
    assert "token=" not in remote.seen[-1].path
    response = await remote.client.get(remote.proxy.origin + "/api/fixture?token=" + bearer_issued["api_token"],
                                       headers={"Authorization": "Bearer " + bearer_issued["api_token"]})
    assert response.status_code == 401

    redirect_response = await remote.client.get(remote.proxy.origin + "/redirect")
    assert redirect_response.status_code == 404
    assert ROOT not in redirect_response.text and "location" not in redirect_response.headers
    assert "set-cookie" not in redirect_response.headers
    remote.state.ws_redirect = True
    redirect_issued = await bootstrap(remote)
    with pytest.raises(InvalidStatus) as rejected:
        async with connect(redirect_issued["ws_url"] + "?token=" + redirect_issued["token"], proxy=None):
            pass
    assert rejected.value.response.status_code == 502


async def test_websocket_custom_paths_public_url_tabs_and_binary_echo(remote):
    issued = await bootstrap(remote)
    url = issued["ws_url"] + "?token=" + issued["token"] + "&client_id=original-tab"
    async with connect(url, proxy=None, origin=remote.proxy.origin, max_size=64 * 1024 * 1024) as ws:
        ready = json.loads(await ws.recv())
        assert ready["query"] == ["original-tab"]
        assert ready["media"].startswith("/api/media/local/")
        binary = bytes(range(256)) * 8192
        await ws.send(binary)
        assert await ws.recv() == binary
        await ws.send(json.dumps({"text": "normal message", "nested": [1, 2]}))
        assert json.loads(await ws.recv())["text"] == "normal message"
        with pytest.raises(InvalidStatus) as rejected:
            async with connect(url, proxy=None):
                pass
        assert rejected.value.response.status_code == 401
        second = await bootstrap(remote)
        async with connect(second["ws_url"] + "?token=" + second["token"], proxy=None) as other:
            assert json.loads(await other.recv())["ready"] is True

    public_url = "wss://public.test/custom/ws"
    remote.services.http.config.public_ws_url = public_url
    host = f"http://127.0.0.1:{remote.port}"
    direct = await remote.client.get(host + "/webui/bootstrap", headers={"X-Nanobot-Auth": ROOT})
    assert direct.status_code == 200 and direct.json()["ws_url"] == public_url
    for attempt in range(2):
        proxied = await bootstrap(remote)
        assert proxied["ws_url"].startswith(f"ws://127.0.0.1:{remote.proxy.port}/remote-session/")
        assert public_url not in json.dumps(proxied)
        async with connect(proxied["ws_url"] + "?token=" + proxied["token"], origin=remote.proxy.origin) as ws:
            assert json.loads(await ws.recv())["ready"] is True
            await ws.send(f'{{"synthetic_turn":{attempt}}}')
            assert json.loads(await ws.recv())["synthetic_turn"] == attempt
    remote.services.http.config.public_ws_url = None

    for path in ("/", "/custom/%61pi"):
        remote.seen.clear()
        remote.services.http.config.path = path
        custom_issued = await bootstrap(remote)
        async with connect(custom_issued["ws_url"] + "?token=" + custom_issued["token"], proxy=None) as ws:
            assert json.loads(await ws.recv())["ready"] is True
        assert any(urlsplit(request.path).path == path for request in remote.seen), path


async def test_binary_http_upload_capability_framing_and_stall_recovery(remote, monkeypatch):
    remote.state.binary_upload = True
    issued = await bootstrap(remote)
    raw = b"x" * 1_453_245
    url = issued["ws_url"] + "?token=" + issued["token"]

    async def chunks():
        yield b"bytes"

    async with connect(url, proxy=None, origin=remote.proxy.origin) as ws:
        capability = json.loads(await ws.recv())["upload"]

        for encoded in (False, True):
            response = await remote.client.post(
                remote.proxy.origin + capability["path"],
                content=b"bytes" if encoded else chunks(),
                headers={
                    "Authorization": "Bearer " + capability["token"],
                    "Content-Type": "image/png",
                    **({"Content-Encoding": "gzip"} if encoded else {}),
                },
            )
            assert response.status_code == 400, f"encoded={encoded}"
            assert not remote.services.uploads.store._entries

        with monkeypatch.context() as stalled_timeout:
            stalled_timeout.setattr("nanobot.webui.remote_proxy.UPLOAD_IDLE_TIMEOUT_SECONDS", .1)
            reader, writer = await asyncio.open_connection("127.0.0.1", remote.proxy.port)
            try:
                writer.write((
                    f"POST /api/attachments HTTP/1.1\r\nHost: 127.0.0.1:{remote.proxy.port}\r\n"
                    f"Authorization: Bearer {capability['token']}\r\nContent-Type: image/png\r\n"
                    "Content-Length: 2\r\nConnection: close\r\n\r\nx"
                ).encode())
                await writer.drain()
                stalled_response = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 2)
                assert b"502 Bad Gateway" in stalled_response
            finally:
                writer.close()
                await writer.wait_closed()
        retry = await remote.client.post(
            remote.proxy.origin + capability["path"],
            content=b"xx",
            headers={"Authorization": "Bearer " + capability["token"], "Content-Type": "image/png"},
        )
        assert retry.status_code == 201, retry.text

        headers = {"Authorization": "Bearer " + capability["token"],
                   "Content-Type": "image/png", "X-Attachment-Name": "clipboard.png"}
        response = await remote.client.post(remote.proxy.origin + capability["path"],
                                            content=raw, headers=headers)
        assert response.status_code == 201, response.text
        assert response.headers["cache-control"] == "no-store"
        assert capability["token"] not in remote.services.uploads._tokens
        owner = next(iter(remote.services.uploads._tokens))
        paths = remote.services.uploads.store.resolve([response.json()["reference"]], owner=owner)
        assert Path(paths[0]).read_bytes() == raw
        assert (await remote.client.post(remote.proxy.origin + "/api/attachments", content=raw,
            headers={**headers, "Authorization": "Bearer " + issued["api_token"]})).status_code == 401
        assert (await remote.client.post(remote.proxy.origin + "/api/fixture", content=b"write",
            headers={"Authorization": "Bearer " + issued["api_token"]})).status_code == 405
        assert (await remote.client.post(remote.proxy.origin + capability["path"], content=raw,
            headers={**headers, "Origin": "https://foreign.test"})).status_code == 403

    async with asyncio.timeout(5):
        while remote.services.uploads._tokens:
            await asyncio.sleep(.01)
    assert (await remote.client.post(remote.proxy.origin + capability["path"],
                                    content=raw, headers=headers)).status_code == 401
    assert not remote.services.uploads.store._entries


async def test_media_rewriting_range_eviction_and_capability_tampering(remote):
    for prefix in ("https://images.example", "//cdn.example", "file:///tmp"):
        remote.proxy._media_cache.clear()
        external = prefix + MEDIA
        text = f"![external]({external}) and ![local]({MEDIA})"
        rewritten = remote.proxy._rewrite(text)
        assert external in rewritten, prefix
        assert rewritten.count("/api/media/local/") == 1, prefix
        assert len(remote.proxy._media_cache) == 1, prefix
    remote.proxy._media_cache.clear()

    issued = await bootstrap(remote)
    response = await remote.client.get(remote.proxy.origin + "/api/fixture", headers={
        "Authorization": "Bearer " + issued["api_token"],
    })
    local = response.json()["text"].split("(")[1][:-1]
    assert urlsplit(local).fragment == "nb-size=13x7"
    async with connect(issued["ws_url"] + "?token=" + issued["token"], proxy=None) as ws:
        assert json.loads(await ws.recv())["media"] == local
    response = await remote.client.get(remote.proxy.origin + local, headers={"Range": "bytes=0-4"})
    assert response.status_code == 206 and response.content == b"bytes"
    assert response.headers["content-range"] == "bytes 0-4/10"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["content-security-policy"].startswith("sandbox;")
    assert "allow-scripts" not in response.headers["content-security-policy"]
    assert remote.seen[-1].path == MEDIA
    assert remote.seen[-1].headers["Range"] == "bytes=0-4"
    assert (await remote.client.get(remote.proxy.origin + MEDIA)).status_code == 401

    remote.proxy._media_cache.clear()
    first = remote.proxy._rewrite(MEDIA)
    for index in range(10001):
        remote.proxy._rewrite(f"/api/media/BBBBBBBBBBBBBBBBBBBBBB/{index}")
    assert len(remote.proxy._media_cache) == 10000
    assert MEDIA not in remote.proxy._media_cache
    assert (await remote.client.get(remote.proxy.origin + first)).status_code == 206
    latest = remote.proxy._rewrite(MEDIA)
    assert (await remote.client.get(remote.proxy.origin + latest)).status_code == 206
    assert MEDIA.encode() not in base64.urlsafe_b64decode(first.rsplit("/", 1)[1])
    await remote.proxy.pause()
    remote.tunnel.resume(remote.profile, remote.port, None)
    remote.proxy.resume(ROOT, remote.services.tokens.instance_id)
    assert (await remote.client.get(remote.proxy.origin + first)).status_code == 206

    prefix, token = latest.rsplit("/", 1)
    ciphertext = bytearray(base64.urlsafe_b64decode(token))
    ciphertext[40] ^= 1
    tampered = prefix + "/" + base64.urlsafe_b64encode(ciphertext).decode()
    assert (await remote.client.get(remote.proxy.origin + tampered)).status_code == 401
    remote.proxy.resume(ROOT, "replacement-gateway")
    assert (await remote.client.get(remote.proxy.origin + latest)).status_code == 401


async def test_token_expiry_pause_resume_and_restarts_lifecycle(remote):
    issued = await bootstrap(remote)
    for grants, token in ((remote.proxy._api, issued["api_token"]), (remote.proxy._ws, issued["token"])):
        grants[token] = replace(grants[token], expires=time.monotonic() - 1)
    assert (await remote.client.get(remote.proxy.origin + "/api/fixture", headers={
        "Authorization": "Bearer " + issued["api_token"],
    })).status_code == 401
    with pytest.raises(InvalidStatus) as rejected:
        async with connect(issued["ws_url"] + "?token=" + issued["token"], proxy=None):
            pass
    assert rejected.value.response.status_code == 401
    renewed = await bootstrap(remote)
    assert (await remote.client.get(remote.proxy.origin + "/api/fixture", headers={
        "Authorization": "Bearer " + renewed["api_token"],
    })).status_code == 200

    await remote.proxy.pause()
    with socket.socket() as competitor:
        competitor.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        with pytest.raises(OSError):
            competitor.bind(("127.0.0.1", remote.proxy.port))
            competitor.listen()
    assert (await remote.client.get(remote.proxy.origin + "/")).status_code == 503
    remote.tunnel.resume(remote.profile, remote.port, None)
    remote.proxy.resume(ROOT, remote.services.tokens.instance_id)
    assert (await remote.client.get(remote.proxy.origin + "/api/fixture", headers={
        "Authorization": "Bearer " + renewed["api_token"],
    })).status_code == 401
    resumed = await bootstrap(remote)
    assert resumed["ws_url"] == renewed["ws_url"]

    assert (await remote.client.get(remote.proxy.origin + "/api/fixture", headers={
        "Authorization": "Bearer " + resumed["api_token"],
    })).status_code == 200
    assert remote.proxy._media_cache
    remote.proxy.resume(ROOT, "new-instance")
    assert not remote.proxy._media_cache
    assert remote.proxy._ws_path != resumed["ws_path"]

    secret, port = remote.proxy.secret, remote.proxy.port
    await remote.proxy.close()
    tunnel = _DirectTunnel(remote.port)
    remote.proxy = await RemoteProxy.open(tunnel, ROOT, remote.services.tokens.instance_id,
                                          excluded_ports={port})
    try:
        assert (await remote.client.get(remote.proxy.origin + "/webui/bootstrap", headers={
            "X-Nanobot-Auth": secret,
        })).status_code == 401
        assert (await remote.client.get(remote.proxy.origin + "/api/fixture", headers={
            "Authorization": "Bearer " + resumed["api_token"],
        })).status_code == 401
        restarted = await bootstrap(remote)
        assert urlsplit(restarted["ws_url"]).path != urlsplit(resumed["ws_url"]).path
    finally:
        await remote.proxy.close()


async def test_disconnect_during_websocket_close_releases_transport_before_reconnect(remote, monkeypatch):
    issued = await bootstrap(remote)
    closing = asyncio.get_running_loop().create_future()
    close = ClientConnection.close

    async def delay_upstream_close(ws, *args, **kwargs):
        if ws.remote_address == ("127.0.0.1", remote.tunnel.port):
            closing.set_result(ws)
            await asyncio.Future()
        await close(ws, *args, **kwargs)

    monkeypatch.setattr(ClientConnection, "close", delay_upstream_close)
    async with connect(issued["ws_url"] + "?token=" + issued["token"], proxy=None) as browser:
        assert json.loads(await browser.recv())["ready"]
    upstream = await asyncio.wait_for(closing, 3)
    await remote.proxy.pause()
    assert upstream.transport.is_closing()
    await asyncio.wait_for(upstream.wait_closed(), 3)
    remote.tunnel.resume(remote.profile, remote.port, None)
    remote.proxy.resume(ROOT, remote.services.tokens.instance_id)
    await bootstrap(remote)


async def test_shutdown_cancels_inflight_proxy_requests_before_closing_private_origin(real_tunnel_remote):
    remote = real_tunnel_remote
    issued = await bootstrap(remote)
    pending = asyncio.create_task(remote.client.get(remote.proxy.origin + "/api/block", headers={
        "Authorization": "Bearer " + issued["api_token"],
    }))
    await asyncio.wait_for(remote.state.entered.wait(), 3)
    close = remote.tunnel.close

    async def guarded_close():
        assert not remote.proxy._tasks
        await close()

    remote.tunnel.close = guarded_close
    await asyncio.wait_for(remote.proxy.close(), 5)
    await asyncio.gather(pending, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("capabilities", [
    ["webui.core.v1"],
    ["webui.core.v1", "webui.prompt-navigation.v1"],
    ["webui.core.v1", "webui.prompt-navigation.v1", "webui.link-preview.v1"],
])
async def test_proxy_preserves_independently_declared_host_capabilities(monkeypatch, capabilities):
    tunnel = MagicMock(spec=Tunnel)
    tunnel.active = True
    tunnel.port = 18791
    proxy = RemoteProxy(tunnel, "private-upstream-secret", "gateway-test", "")
    declaration = {
        "version": "custom-host", "min_protocol": 1, "max_protocol": 1,
        "capabilities": capabilities,
    }

    def upstream(request):
        assert request.url.path == "/webui/bootstrap"
        assert request.headers["X-Nanobot-Auth"] == "private-upstream-secret"
        return httpx.Response(200, json={
            "terminal": {"protocolVersion": 1, "gatewayId": "gateway-test", "webui": declaration},
            "token": "upstream-ws-token", "api_token": "upstream-api-token",
            "expires_in": 300, "ws_path": "/custom/ws",
        })

    client_type = httpx.AsyncClient
    monkeypatch.setattr("nanobot.webui.remote_proxy.httpx.AsyncClient", lambda **kwargs: (
        client_type(transport=httpx.MockTransport(upstream), **kwargs)
    ))
    request = make_mocked_request("GET", "/webui/bootstrap", headers={
        "Host": "127.0.0.1:0", "X-Nanobot-Auth": proxy.secret,
    })
    try:
        response = await proxy._handle(request)
        assert response.status == 200
        payload = json.loads(response.text)
        assert payload["terminal"]["webui"] == declaration
        assert payload["host_compatibility"]["status"] == "compatible"
        assert payload["token"] != "upstream-ws-token"
        assert payload["api_token"] != "upstream-api-token"
        assert "private-upstream-secret" not in response.text
    finally:
        await proxy.close()


@pytest.mark.skipif(hasattr(socket, "SO_EXCLUSIVEADDRUSE"), reason="Unix immediate port takeover; Windows keeps exclusive ownership until release")
async def test_shutdown_replay_contains_only_dead_local_capabilities(remote):
    issued = await bootstrap(remote)
    origin, secret = remote.proxy.origin, remote.proxy.secret
    await remote.proxy.close()
    received = []

    async def replacement(reader, writer):
        received.append(await reader.readuntil(b"\r\n\r\n"))
        writer.write(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        await writer.drain()
        writer.close()
        await writer.wait_closed()

    async with await asyncio.start_server(replacement, "127.0.0.1", remote.proxy.port):
        await remote.client.get(origin + "/webui/bootstrap", headers={"X-Nanobot-Auth": secret})
        await remote.client.get(origin + "/api/fixture", headers={"Authorization": "Bearer " + issued["api_token"]})
    wire = b"".join(received).decode()
    assert ROOT not in wire
    assert not any(token in wire for token in remote.services.tokens.api_tokens)
    assert not any(token in wire for token in remote.services.tokens.issued_tokens)
    assert not remote.services.tokens.check_api_token(Request("/api/fixture", Headers({
        "Authorization": "Bearer " + issued["api_token"],
    })))
