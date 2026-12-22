from __future__ import annotations

import asyncio
import json
import math
import time
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from aiohttp.test_utils import make_mocked_request

from nanobot.channels.websocket.attachment_http import UPLOAD_PATH
from nanobot.webui.client_contract import webui_contract
from nanobot.webui.remote_proxy import RemoteProxy, _Grant
from nanobot.webui.remote_ssh import Tunnel


@asynccontextmanager
async def _keepalive_upstream():
    stats = SimpleNamespace(accepts=0, requests=0, cookies=[])
    writers: set[asyncio.StreamWriter] = set()

    async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        stats.accepts += 1
        writers.add(writer)
        try:
            while True:
                head = await reader.readuntil(b"\r\n\r\n")
                lines = head.decode("latin1").split("\r\n")
                method, path, _ = lines[0].split(" ", 2)
                content_length = 0
                cookie_header: str | None = None
                for line in lines[1:]:
                    lowered = line.lower()
                    if lowered.startswith("content-length:"):
                        content_length = int(line.split(":", 1)[1].strip())
                    elif lowered.startswith("cookie:"):
                        cookie_header = line.split(":", 1)[1].strip()
                if content_length:
                    await reader.readexactly(content_length)
                stats.requests += 1
                stats.cookies.append(cookie_header)
                if path == "/webui/bootstrap":
                    status = "200 OK"
                    body = json.dumps({
                        "terminal": {
                            "protocolVersion": 1,
                            "gatewayId": "gateway-pool",
                            "webui": webui_contract(),
                        },
                        "token": "upstream-ws-token",
                        "api_token": "upstream-api-token",
                        "expires_in": 300,
                        "ws_path": "/custom/ws",
                    }).encode()
                elif method == "POST" and path == UPLOAD_PATH:
                    status = "201 Created"
                    body = json.dumps({"reference": "att-1"}).encode()
                else:
                    status = "200 OK"
                    body = json.dumps({"ok": True, "path": path}).encode()
                response = (
                    f"HTTP/1.1 {status}\r\n"
                    "Content-Type: application/json\r\n"
                    "Set-Cookie: credential=upstream-secret; Path=/\r\n"
                    f"Content-Length: {len(body)}\r\n"
                    "Connection: keep-alive\r\n\r\n"
                ).encode() + body
                writer.write(response)
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionResetError, BrokenPipeError):
            pass
        finally:
            writers.discard(writer)
            writer.close()
            try:
                await writer.wait_closed()
            except OSError:
                pass

    server = await asyncio.start_server(handle_client, "127.0.0.1", 0)
    port = int(server.sockets[0].getsockname()[1])
    try:
        yield port, stats
    finally:
        for writer in list(writers):
            writer.close()
        server.close()
        await server.wait_closed()


def _make_proxy(port: int) -> RemoteProxy:
    tunnel = MagicMock(spec=Tunnel)
    tunnel.active = True
    tunnel.port = port
    return RemoteProxy(tunnel, "remote-secret", "gateway-pool", "")


class _UploadPayload:
    def __init__(self, data: bytes) -> None:
        self._data = data

    async def iter_chunked(self, _size: int):
        yield self._data


@pytest.mark.asyncio
async def test_remote_proxy_reuses_http_client_and_connection_across_requests() -> None:
    async with _keepalive_upstream() as (port, stats):
        proxy = _make_proxy(port)
        try:
            assert proxy._http_client is None

            bootstrap_req = make_mocked_request("GET", "/webui/bootstrap", headers={
                "Host": "127.0.0.1:0",
                "X-Nanobot-Auth": proxy.secret,
            })
            bootstrap_resp = await proxy._handle(bootstrap_req)
            assert bootstrap_resp.status == 200
            api_token = json.loads(bootstrap_resp.text)["api_token"]

            first_client = proxy._http_client
            assert first_client is not None
            assert not first_client.is_closed

            for index in range(5):
                req = make_mocked_request("GET", f"/api/ping?n={index}", headers={
                    "Host": "127.0.0.1:0",
                    "Authorization": f"Bearer {api_token}",
                })
                resp = await proxy._handle(req)
                assert resp.status == 200
                assert proxy._http_client is first_client

            proxy._uploads["upload-tok"] = _Grant("remote-upload-tok", math.inf)
            payload = b"hello-attachment"
            upload_req = make_mocked_request(
                "POST",
                UPLOAD_PATH,
                headers={
                    "Host": "127.0.0.1:0",
                    "Authorization": "Bearer upload-tok",
                    "Content-Type": "application/octet-stream",
                    "Content-Length": str(len(payload)),
                },
                payload=_UploadPayload(payload),
            )
            upload_resp = await proxy._handle(upload_req)
            assert upload_resp.status == 201
            assert proxy._http_client is first_client

            assert stats.requests == 7
            assert stats.accepts == 1
            assert stats.cookies == [None] * 7
            assert len(first_client.cookies) == 0
        finally:
            await proxy.close()


@pytest.mark.asyncio
async def test_remote_proxy_closes_http_client_on_pause_and_close() -> None:
    async with _keepalive_upstream() as (port, stats):
        proxy = _make_proxy(port)
        try:
            proxy._api["api-tok"] = _Grant("remote-api", time.monotonic() + 300)
            req = make_mocked_request("GET", "/api/one", headers={
                "Host": "127.0.0.1:0",
                "Authorization": "Bearer api-tok",
            })
            assert (await proxy._handle(req)).status == 200

            first_client = proxy._http_client
            assert first_client is not None
            assert not first_client.is_closed

            await proxy.pause()
            assert first_client.is_closed
            assert proxy._http_client is None

            proxy.resume("remote-secret", "gateway-pool")
            proxy._api["api-tok-2"] = _Grant("remote-api-2", time.monotonic() + 300)
            req2 = make_mocked_request("GET", "/api/two", headers={
                "Host": "127.0.0.1:0",
                "Authorization": "Bearer api-tok-2",
            })
            assert (await proxy._handle(req2)).status == 200

            second_client = proxy._http_client
            assert second_client is not None
            assert second_client is not first_client
            assert not second_client.is_closed
            assert stats.accepts == 2
        finally:
            await proxy.close()

        assert second_client.is_closed
        assert proxy._http_client is None


@pytest.mark.asyncio
async def test_remote_proxy_recreates_closed_http_client() -> None:
    proxy = _make_proxy(18791)
    try:
        first_client = proxy._get_http_client()
        assert not first_client.is_closed
        await first_client.aclose()
        assert first_client.is_closed

        second_client = proxy._get_http_client()
        assert second_client is not first_client
        assert not second_client.is_closed
    finally:
        await proxy.close()

    assert second_client.is_closed
    assert proxy._http_client is None
