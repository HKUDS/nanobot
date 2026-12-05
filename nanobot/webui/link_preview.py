"""Read-only WebUI previews. Only bounded text and re-encoded pixels leave the gateway."""

from __future__ import annotations

import asyncio
import base64
import codecs
import io
import json
from contextlib import asynccontextmanager
from html.parser import HTMLParser
from typing import TYPE_CHECKING, cast
from urllib.parse import urljoin

import httpx
from aiohttp import web
from PIL import Image

from nanobot.execution.http import open_redirected_get
from nanobot.security.network import PinnedDNSAsyncTransport, PublicProxyTransport
from nanobot.webui.gateway_tokens import GatewayTokenStore
from nanobot.webui.http_utils import bearer_token, trusted_proxy_peer

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Callable, Collection

    from nanobot.channels.websocket.runtime import WebSocketConfig

LINK_PREVIEW_PATH = "/api/link-preview"
_MAX_REQUEST_BYTES = 16 * 1024
_MAX_HTML_BYTES = 256 * 1024
_MAX_IMAGE_BYTES = 2 * 1024 * 1024
_IMAGE_FORMATS = {"image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WEBP", "image/gif": "GIF"}


class _Metadata(HTMLParser):
    keys = {"og:title", "twitter:title", "og:description", "twitter:description", "description",
            "og:image", "og:image:url", "twitter:image", "twitter:image:src"}

    def __init__(self) -> None:
        super().__init__()
        self.meta: dict[str, str] = {}
        self.title: list[str] = []
        self.base = ""
        self.in_title = False
        self.finished = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "body":
            self.finished = True
        if self.finished:
            return
        if tag == "title":
            self.in_title = True
        elif tag in {"meta", "base"}:
            values = dict(attrs)
            if tag == "base" and not self.base:
                self.base = values.get("href") or ""
            key = (values.get("property") or values.get("name") or "").lower()
            value = (values.get("content") or "").strip()
            if tag == "meta" and key in self.keys and value:
                self.meta.setdefault(key, value)

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            self.in_title = False
        if tag == "head":
            self.finished = True

    def handle_data(self, data: str) -> None:
        if self.in_title and not self.finished:
            self.title.append(data)

    def first(self, *keys: str) -> str:
        return next((self.meta[key] for key in keys if key in self.meta), "")


def _check_url(value: str) -> tuple[bool, str]:
    if len(value) <= 8192 and not any(ord(c) < 32 or ord(c) == 127 or c == "\\" for c in value):
        url = httpx.URL(value)
        if url.scheme in {"http", "https"} and url.host and not url.userinfo:
            return True, ""
    return False, "Expected a public HTTP(S) URL"


@asynccontextmanager
async def _open_preview(client: httpx.AsyncClient, url: str, types: Collection[str]) -> AsyncGenerator[tuple[httpx.Response, str], None]:
    async with open_redirected_get(client, url, check_target=_check_url) as (response, _):
        response.raise_for_status()
        mime = response.headers.get("content-type", "").partition(";")[0].strip().lower()
        if mime not in types:
            raise ValueError("Unsupported preview media type")
        if response.headers.get("content-encoding", "identity").lower() != "identity":
            raise ValueError("Compressed preview not supported")
        yield response, mime


async def _read_metadata(client: httpx.AsyncClient, url: str) -> tuple[httpx.URL, _Metadata]:
    async with _open_preview(client, url, {"text/html", "application/xhtml+xml"}) as (response, _):
        parser = _Metadata()
        encoding = response.encoding or "utf-8"
        try:
            b" ".decode(encoding, errors="replace")  # Reject non-text codecs before creating a stream decoder.
        except (LookupError, UnicodeError):
            encoding = "utf-8"
        decoder = codecs.getincrementaldecoder(encoding)(errors="replace")
        remaining = _MAX_HTML_BYTES
        async for chunk in response.aiter_raw():
            part = chunk[:remaining]
            parser.feed(decoder.decode(part))
            remaining -= len(part)
            if parser.finished or not remaining:
                break
        parser.feed(decoder.decode(b"", final=True))
        parser.close()
        return response.url, parser


async def _read_thumbnail(client: httpx.AsyncClient, url: str) -> str:
    async with _open_preview(client, url, _IMAGE_FORMATS) as (response, mime):
        body = bytearray()
        async for chunk in response.aiter_raw():
            if len(body) + len(chunk) > _MAX_IMAGE_BYTES:
                raise ValueError("Image too large")
            body.extend(chunk)
    return await asyncio.to_thread(_thumbnail, bytes(body), mime)


def _thumbnail(data: bytes, mime: str) -> str:
    with Image.open(io.BytesIO(data), formats=[_IMAGE_FORMATS[mime]]) as source:
        if source.width * source.height > 8_000_000:
            raise ValueError("Too many pixels")
        source.thumbnail((640, 400))
        frame = source.convert("RGB")
    frame.info.clear()  # Discard EXIF/ICC/animation and all original payload bytes.
    output = io.BytesIO()
    frame.save(output, format="JPEG", quality=82)
    if output.tell() > 192 * 1024:  # At most 256 KiB after base64 encoding.
        raise ValueError("Thumbnail exceeds output budget")
    return "data:image/jpeg;base64," + base64.b64encode(output.getvalue()).decode("ascii")


async def fetch_link_preview(url: str, *, proxy: str | None = None) -> dict[str, str | None]:
    transport = PinnedDNSAsyncTransport(public_only=True) if proxy is None else PublicProxyTransport(proxy)
    async with httpx.AsyncClient(transport=transport, trust_env=False, timeout=4,
                                 headers={"Accept-Encoding": "identity"}) as client:
        async with asyncio.timeout(8):
            page, metadata = await _read_metadata(client, url)
        title = metadata.first("og:title", "twitter:title") or "".join(metadata.title)
        description = metadata.first("og:description", "twitter:description", "description")
        if not (title.strip() or description):
            raise ValueError("No preview metadata")
        preview: dict[str, str | None] = {"title": " ".join(title.split())[:240],
                                         "description": " ".join(description.split())[:600],
                                         "domain": page.host, "image": None}
        image = metadata.first("og:image", "og:image:url", "twitter:image", "twitter:image:src")
        if image:
            try:
                async with asyncio.timeout(5):
                    image = urljoin(urljoin(str(page), metadata.base), image)
                    preview["image"] = await _read_thumbnail(client, image)
            except (ValueError, httpx.HTTPError, httpx.InvalidURL, TimeoutError, OSError, Image.DecompressionBombError):
                pass  # An unavailable or unsafe thumbnail does not invalidate text metadata.
        return preview


async def read_preview_request(request: web.BaseRequest) -> bytes:
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType()
    size = request.content_length
    if (size is None or not 0 < size <= _MAX_REQUEST_BYTES or request.headers.get("Content-Encoding")
            or request.headers.get("Transfer-Encoding") or request.headers.get("Expect")):
        raise web.HTTPBadRequest(text="Invalid preview request framing")
    async with asyncio.timeout(4):
        return await request.content.readexactly(size)


class LinkPreviewHTTP:
    def __init__(self, tokens: GatewayTokenStore, config: WebSocketConfig, resolve_proxy: Callable[[], str | None]) -> None:
        self.resolve_proxy = resolve_proxy
        self.tokens = tokens
        self.config = config
        self.slots = asyncio.Semaphore(4)

    async def handle(self, request: web.BaseRequest) -> web.Response:
        try:
            if request.method != "POST":
                raise web.HTTPMethodNotAllowed(request.method, ["POST"])
            if not (self.tokens.valid_api_token(bearer_token(request.headers))
                    or trusted_proxy_peer(request.remote, request.headers, self.config)):
                raise web.HTTPUnauthorized()
            if self.slots.locked():
                raise web.HTTPTooManyRequests()
            async with self.slots:
                payload: object = json.loads(await read_preview_request(request))
                url = cast(dict[str, object], payload).get("url") if isinstance(payload, dict) else None
                if not isinstance(url, str) or not _check_url(url)[0]:
                    raise web.HTTPBadRequest()
                proxy = await asyncio.to_thread(self.resolve_proxy)
                response = web.json_response(await fetch_link_preview(url, proxy=proxy))
        except web.HTTPException as exc:
            response = web.json_response({"error": exc.reason}, status=exc.status)
        except (json.JSONDecodeError, UnicodeError, RecursionError, httpx.InvalidURL, asyncio.IncompleteReadError):
            response = web.json_response({"error": "Invalid preview request"}, status=400)
        except (ValueError, httpx.HTTPError, OSError, TimeoutError):
            response = web.json_response({"error": "Preview unavailable"}, status=422)
        response.headers["Cache-Control"] = "no-store"
        response.force_close()
        return response
