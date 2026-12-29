from __future__ import annotations

import asyncio
import contextlib
import json
import math
import re
import secrets
import socket
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, cast

import httpx
from aiohttp import WSMsgType, web
from cryptography.fernet import Fernet, InvalidToken
from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException
from websockets.typing import Origin
from yarl import URL

from nanobot.channels.websocket.attachment_http import UPLOAD_PATH
from nanobot.channels.websocket.attachment_policy import (
    UPLOAD_IDLE_TIMEOUT_SECONDS,
    UPLOAD_REQUEST_TIMEOUT_SECONDS,
)
from nanobot.webui.client_contract import assess_webui_contract, compatibility_error
from nanobot.webui.http_utils import read_bounded_json_body
from nanobot.webui.link_preview import LINK_PREVIEW_PATH, read_preview_request
from nanobot.webui.local_client_assets import LocalClientAssets
from nanobot.webui.remote_ssh import (
    RemoteError,
    Tunnel,
    _listen,  # pyright: ignore[reportPrivateUsage]
)
from nanobot.webui.session_search import SEARCH_BODY_BYTES, SESSION_SEARCH_PATH

_MAX_BYTES = 64 * 1024 * 1024
_MAX_CAPABILITIES = 10000
_MEDIA_PATH = r"/api/media/[A-Za-z0-9_-]{22}/[A-Za-z0-9_-]+"
_MEDIA = re.compile(r"(?:[A-Za-z][A-Za-z0-9+.-]*:)?//[^\s<>\"'`()]+|"
                    rf"(?<![A-Za-z0-9_/%:.~-])(?P<media>{_MEDIA_PATH})")
_REQUEST_HEADERS = {"accept", "accept-language", "content-type", "range", "if-range"}
_RESPONSE_HEADERS = {"content-type", "content-range", "accept-ranges", "content-disposition",
    "content-security-policy", "x-content-type-options", "last-modified"}

@dataclass(frozen=True)
class _Grant:
    remote: str
    expires: float
    path: str = ""

class RemoteProxy:
    def __init__(self, tunnel: Tunnel, secret: str, gateway_id: str, issue_path: str) -> None:
        self.tunnel = tunnel
        self.secret = secrets.token_urlsafe(32)
        self.port = 0
        self._remote_secret = secret
        self._gateway_id = gateway_id
        self._issue_path = issue_path.rstrip("/") or ""
        self._ws_path = "/remote-session/" + secrets.token_urlsafe(18)
        self._api: dict[str, _Grant] = {}
        self._ws: dict[str, _Grant] = {}
        self._uploads: dict[str, _Grant] = {}
        self._media_cipher = Fernet(Fernet.generate_key())
        self._media_cache: OrderedDict[str, str] = OrderedDict()
        self._tasks: set[asyncio.Task[Any]] = set()
        self._bootstrap_lock = asyncio.Lock()
        self._enabled = True
        self._runner: web.AppRunner | None = None
        self.assets = LocalClientAssets()

    @classmethod
    async def open(cls, tunnel: Tunnel, secret: str, gateway_id: str, issue_path: str = "",
        *, local_port: int = 0, excluded_ports: set[int] | None = None) -> RemoteProxy:
        self = cls(tunnel, secret, gateway_id, issue_path)
        if not self.assets.available:
            raise RemoteError("local_webui_unavailable")
        listener = _listen(local_port, excluded_ports or set())
        self.port = int(listener.getsockname()[1])
        app = web.Application(client_max_size=_MAX_BYTES)
        app.router.add_route("*", "/{path:.*}", self._handle)
        self._runner = web.AppRunner(app, access_log=None, handler_cancellation=True, auto_decompress=False)
        try:
            await self._runner.setup()
            await web.SockSite(self._runner, listener).start()
            return self
        except BaseException:
            listener.close()
            await self._runner.cleanup()
            raise

    @property
    def active(self) -> bool: return self._enabled and self.tunnel.active

    @property
    def origin(self) -> str: return f"http://127.0.0.1:{self.port}"

    def resume(self, secret: str, gateway_id: str, issue_path: str = "") -> None:
        if gateway_id != self._gateway_id:
            self._ws_path = "/remote-session/" + secrets.token_urlsafe(18)
            for store in (self._api, self._ws, self._uploads, self._media_cache):
                store.clear()
            self._media_cipher = Fernet(Fernet.generate_key())
        self._remote_secret = secret
        self._gateway_id = gateway_id
        self._issue_path = issue_path.rstrip("/") or ""
        self._enabled = True

    async def pause(self) -> None:
        self._enabled = False
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for store in (self._api, self._ws, self._uploads):
            store.clear()
        await self.tunnel.pause()

    async def close(self) -> None:
        await self.pause()
        if self._runner is not None:
            await self._runner.cleanup()
            self._runner = None
        self._remote_secret = ""
        self._media_cipher = Fernet(Fernet.generate_key())
        self._media_cache.clear()
        await self.tunnel.close()

    def _credential(self, request: web.Request, *, bootstrap: bool = False) -> str:
        auth = request.headers.getall("Authorization", [])
        issue = request.headers.getall("X-Nanobot-Auth", [])
        query = request.rel_url.query.getall("token", [])
        if len(auth) + len(issue) + len(query) > 1:
            raise web.HTTPUnauthorized()
        if auth:
            scheme, _, value = auth[0].partition(" ")
            if scheme.lower() != "bearer" or not value:
                raise web.HTTPUnauthorized()
            return value
        return issue[0] if bootstrap and issue else query[0] if not bootstrap and query else ''

    def _grant(self, token: str, grants: dict[str, _Grant], *, consume: bool = False) -> _Grant:
        grant = grants.pop(token, None) if consume else grants.get(token)
        if grant is None or grant.expires <= time.monotonic():
            raise web.HTTPUnauthorized()
        return grant

    @staticmethod
    async def _read_bounded(upstream: httpx.Response) -> bytearray:
        if upstream.is_redirect:
            raise web.HTTPBadGateway(text="Unexpected remote redirect")
        body = bytearray()
        async for chunk in upstream.aiter_bytes():
            body.extend(chunk)
            if len(body) > _MAX_BYTES:
                raise ValueError("response too large")
        return body

    async def _handle(self, request: web.Request) -> web.StreamResponse:
        if (request.headers.getall("Host", []) != [f"127.0.0.1:{self.port}"]
                or request.headers.getall("Origin", []) not in ([], [self.origin])):
            raise web.HTTPForbidden()
        if not self.active:
            raise web.HTTPServiceUnavailable()
        task = asyncio.current_task()
        assert task is not None
        self._tasks.add(task)
        try:
            if (path := (request.rel_url.raw_path.rstrip("/") or "/")) in {self._issue_path, "/webui/terminal"}:
                raise web.HTTPForbidden()
            if request.headers.get("Upgrade", "").lower() == "websocket":
                if path != self._ws_path:
                    raise web.HTTPNotFound()
                grant = self._grant(self._credential(request), self._ws, consume=True)
                upstream_socket = socket.socket()
                upstream_socket.setblocking(False)
                upstream = None
                try:
                    await asyncio.wait_for(asyncio.get_running_loop().sock_connect(
                        upstream_socket, ("127.0.0.1", self.tunnel.port)), 20)
                    query = [(k, v) for k, v in request.rel_url.query.items() if k != "token"] + [("token", grant.remote)]
                    url = URL(f"ws://127.0.0.1:{self.port}").with_path(grant.path, encoded=True).with_query(query)
                    async with connect(str(url), sock=upstream_socket, proxy=None, origin=Origin(self.origin),
                                       max_size=_MAX_BYTES, open_timeout=20, close_timeout=2) as upstream:
                        browser = web.WebSocketResponse(max_msg_size=_MAX_BYTES, heartbeat=30)
                        await browser.prepare(request)
                        upload_token = ""
                        async def receive() -> None:
                            nonlocal upload_token
                            try:
                                async for message in upstream:
                                    if isinstance(message, bytes):
                                        await browser.send_bytes(message)
                                        continue
                                    payload: object = json.loads(message)
                                    if isinstance(payload, dict) and (data := cast(dict[str, Any], payload)).get("event") == "ready":
                                        self._uploads.pop(upload_token, None)
                                        upload_token = ""
                                        if isinstance(upload := data.pop("upload", None), dict):
                                            up = cast(dict[str, Any], upload)
                                            if up.get("path") == UPLOAD_PATH and isinstance(up.get("token"), str) and up["token"]:
                                                if len(self._uploads) >= _MAX_CAPABILITIES:
                                                    raise ValueError("too many upload capabilities")
                                                upload_token = secrets.token_urlsafe(32)
                                                self._uploads[upload_token] = _Grant(up["token"], math.inf)
                                                data["upload"] = {"path": UPLOAD_PATH, "token": upload_token}
                                    await browser.send_str(json.dumps(self._rewrite(payload)))
                            finally:
                                self._uploads.pop(upload_token, None)
                                await browser.close()
                        reader = asyncio.create_task(receive())
                        try:
                            async for message in browser:
                                if message.type in {WSMsgType.TEXT, WSMsgType.BINARY}:
                                    await upstream.send(message.data)
                        finally:
                            reader.cancel()
                            await asyncio.gather(reader, return_exceptions=True)
                            await browser.close()
                        return browser
                finally:
                    if upstream is None:
                        with contextlib.suppress(OSError):
                            upstream_socket.close()
                    elif not upstream.transport.is_closing():
                        upstream.transport.abort()
            if path == "/webui/bootstrap":
                if request.method != "GET":
                    raise web.HTTPMethodNotAllowed(request.method, ["GET"])
                if not secrets.compare_digest(self._credential(request, bootstrap=True).encode(), self.secret.encode()):
                    raise web.HTTPUnauthorized()
                async with self._bootstrap_lock:
                    now = time.monotonic()
                    for grants in (self._api, self._ws):
                        for k in [k for k, v in grants.items() if v.expires <= now]:
                            del grants[k]
                        if len(grants) >= _MAX_CAPABILITIES:
                            raise web.HTTPTooManyRequests()
                    async with httpx.AsyncClient(trust_env=False, timeout=20) as client:
                        response = await client.get(self._upstream("/webui/bootstrap"), headers={
                            "X-Nanobot-Auth": self._remote_secret, "Host": f"127.0.0.1:{self.port}"})
                    if response.status_code != 200:
                        raise web.HTTPBadGateway(text="Remote authentication unavailable")
                    if not isinstance(payload := cast(object, response.json()), dict):
                        raise ValueError("invalid bootstrap")
                    data = cast(dict[str, Any], payload)
                    if not isinstance(raw_term := data.get("terminal"), dict):
                        raise ValueError("invalid terminal")
                    terminal = cast(dict[str, Any], raw_term)
                    report = assess_webui_contract(terminal.get("webui"))
                    if error := compatibility_error(report):
                        return web.json_response({"error": error, "compatibility": report}, status=409,
                            headers={"Cache-Control": "no-store"})
                    ttl, ws_path = data.get("expires_in"), data.get("ws_path")
                    if (terminal.get("gatewayId") != self._gateway_id or terminal.get("protocolVersion") != 1 or not isinstance(ttl,
                        (float, int)) or not math.isfinite(ttl) or not 0 < ttl <= 86400 or not isinstance(ws_path,
                        str) or not ws_path.startswith("/") or ws_path.startswith("//") or "?" in ws_path or "#" in ws_path or any(ord(c) < 33 for c in ws_path) or not isinstance(data.get("token"),
                        str) or not data["token"] or not isinstance(data.get("api_token"),
                        str) or not data["api_token"]):
                        raise ValueError("incompatible bootstrap")
                    token, api_token = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
                    self._ws[token] = _Grant(data["token"], now + ttl, ws_path)
                    self._api[api_token] = _Grant(data["api_token"], now + ttl)
                    result = {k: data[k] for k in ("limits", "model_name", "runtime_surface", "runtime_capabilities") if k in data}
                    result.update(token=token, api_token=api_token, expires_in=ttl, host_compatibility=report,
                        terminal={"protocolVersion": 1, "gatewayId": self._gateway_id, "webui": terminal["webui"]},
                        ws_path=self._ws_path, ws_url=f"ws://127.0.0.1:{self.port}{self._ws_path}")
                    return web.json_response(result, headers={"Cache-Control": "no-store"})
            if path == UPLOAD_PATH:
                if request.method != "POST":
                    raise web.HTTPMethodNotAllowed(request.method, ["POST"])
                if not request.headers.getall("Authorization", []):
                    raise web.HTTPUnauthorized()
                grant = self._grant(self._credential(request), self._uploads)
                if request.headers.get("Content-Encoding") or request.headers.get("Transfer-Encoding"):
                    raise web.HTTPBadRequest(text="Unsupported attachment framing")
                if (size := request.content_length) is None or not 0 < size <= _MAX_BYTES:
                    raise web.HTTPBadRequest(text="Invalid attachment size")
                headers = {**self._headers(request), "Authorization": "Bearer " + grant.remote, "Content-Length": str(size)}
                if "X-Attachment-Name" in request.headers:
                    headers["X-Attachment-Name"] = request.headers["X-Attachment-Name"]
                async def upload_body():
                    iterator = aiter(request.content.iter_chunked(64 * 1024))
                    while True:
                        async with asyncio.timeout(UPLOAD_IDLE_TIMEOUT_SECONDS):
                            try:
                                chunk = await anext(iterator)
                            except StopAsyncIteration:
                                return
                        yield chunk
                async with asyncio.timeout(UPLOAD_REQUEST_TIMEOUT_SECONDS), httpx.AsyncClient(
                    trust_env=False, timeout=httpx.Timeout(UPLOAD_IDLE_TIMEOUT_SECONDS, connect=20)) as client:
                    async with client.stream("POST", self._upstream(UPLOAD_PATH), headers=headers,
                                             content=upload_body()) as upstream:
                        body = await self._read_bounded(upstream)
                        return web.Response(body=bytes(body), status=upstream.status_code, headers={
                            "Content-Type": upstream.headers.get("Content-Type", "application/json"),
                            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})
            if not path.startswith("/api/"):
                return self.assets.response(request)
            return await self._http(request, path)
        except (httpx.HTTPError, WebSocketException, OSError, ValueError):
            raise web.HTTPBadGateway(text="Remote connection unavailable") from None
        finally:
            self._tasks.discard(task)

    def _headers(self, request: web.Request) -> dict[str, str]:
        return {**{k: v for k, v in request.headers.items() if k.lower() in _REQUEST_HEADERS},
            "Host": f"127.0.0.1:{self.port}", "Origin": self.origin}

    def _upstream(self, path: str) -> str: return f"http://127.0.0.1:{self.tunnel.port}{path}"

    def _rewrite(self, value: Any) -> Any:
        if isinstance(value, str):
            def replace(match: re.Match[str]) -> str:
                if (remote := match.group("media")) is None:
                    return match.group()
                if existing := self._media_cache.get(remote):
                    self._media_cache.move_to_end(remote)
                    return existing
                local = "/api/media/local/" + self._media_cipher.encrypt(remote.encode()).decode()
                if len(self._media_cache) >= _MAX_CAPABILITIES:
                    self._media_cache.popitem(last=False)
                self._media_cache[remote] = local
                return local
            return _MEDIA.sub(replace, value)
        if isinstance(value, list):
            return [self._rewrite(item) for item in cast(list[Any], value)]
        if isinstance(value, dict):
            return {k: self._rewrite(v) for k, v in cast(dict[str, Any], value).items()}
        return value

    async def _http(self, request: web.Request, path: str) -> web.StreamResponse:
        url = request.rel_url.with_query([(k, v) for k, v in request.rel_url.query.items() if k != "token"])
        headers = self._headers(request)
        if path.startswith("/api/media/"):
            prefix = "/api/media/local/"
            if not path.startswith(prefix):
                raise web.HTTPUnauthorized()
            try:
                remote = self._media_cipher.decrypt(path[len(prefix):].encode()).decode()
            except (InvalidToken, UnicodeError, ValueError):
                raise web.HTTPUnauthorized() from None
            if not re.fullmatch(_MEDIA_PATH, remote):
                raise web.HTTPUnauthorized()
            url = URL(remote).with_query(url.query)
        elif path.startswith("/api/"):
            headers["Authorization"] = "Bearer " + self._grant(self._credential(request), self._api).remote
        content = None
        if request.method == "POST" and request.raw_path == LINK_PREVIEW_PATH:
            content = await read_preview_request(request)
        elif request.method == "POST" and request.raw_path == SESSION_SEARCH_PATH:
            content = await read_bounded_json_body(request, SEARCH_BODY_BYTES)
        elif request.method not in {"GET", "HEAD"}:
            raise web.HTTPMethodNotAllowed(request.method, ["GET", "HEAD"])
        async with httpx.AsyncClient(trust_env=False, timeout=30) as client:
            async with client.stream(request.method, self._upstream(str(url)), headers=headers, content=content) as upstream:
                if upstream.is_redirect:
                    raise web.HTTPBadGateway(text="Unexpected remote redirect")
                outgoing = {**{k: v for k, v in upstream.headers.items() if k.lower() in _RESPONSE_HEADERS},
                    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
                    "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:"}
                if "application/json" in upstream.headers.get("content-type", ""):
                    body = await self._read_bounded(upstream)
                    return (web.Response(status=upstream.status_code, headers=outgoing) if request.method == "HEAD"
                        else web.Response(body=json.dumps(self._rewrite(json.loads(body))).encode(),
                            status=upstream.status_code, headers=outgoing))
                result = web.StreamResponse(status=upstream.status_code, headers=outgoing)
                await result.prepare(request)
                async for chunk in upstream.aiter_bytes():
                    await result.write(chunk)
                await result.write_eof()
                return result
