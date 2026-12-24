import asyncio
import base64
import io
import ipaddress
import socket
import sys

import httpx
import pytest
from aiohttp import web
from aiohttp.test_utils import RawTestServer
from PIL import Image

from nanobot.security import network
from nanobot.webui import link_preview
from nanobot.webui.link_preview import fetch_link_preview


@pytest.fixture
def site(monkeypatch):
    routes, opened, records = {}, [], {}

    def dns(host, port, *args):
        ips = records.get(host, ["8.8.8.8"])
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port or 0)) for ip in ips]

    async def respond(request):
        opened.append(str(request.url))
        host = request.url.host
        previous = records.get(host, ["8.8.8.8"])
        records[host] = ["127.0.0.1"]
        assert socket.getaddrinfo(host, 443)[0][4][0] == previous[0]
        records[host] = previous
        status, headers, data = routes[str(request.url)]
        return httpx.Response(status, headers=headers, stream=httpx.ByteStream(data) if isinstance(data, bytes) else data)

    monkeypatch.setattr(socket, "getaddrinfo", dns)
    monkeypatch.setattr(network, "_allowed_networks", [ipaddress.ip_network("127.0.0.0/8")])
    monkeypatch.setattr(link_preview, "PinnedDNSAsyncTransport", lambda **kw: network.PinnedDNSAsyncTransport(
        inner=httpx.MockTransport(respond), **kw))
    return routes, opened, records


async def test_preview_uses_final_page_standard_metadata_and_reencoded_image(site):
    routes, opened, _ = site
    routes["https://start.test/"] = 302, {"Location": "https://news.test/page"}, b""
    routes["https://news.test/page"] = 200, {"content-type": "text/html; charset=UTF-8"}, b'''<head>
        <base href="/assets/"><title>Document</title><meta name="twitter:title" content="Card">
        <meta property="og:title" content="News &amp; Views"><meta name="twitter:description" content="Summary">
        <meta name="description" content="Fallback"><meta property="og:image" content="photo"></head>'''
    routes["https://news.test/assets/photo"] = 301, {"Location": "https://cdn.test/image"}, b""
    out = io.BytesIO()
    Image.new("RGB", (1280, 800)).save(out, "PNG")
    routes["https://cdn.test/image"] = 200, {"content-type": "image/png"}, out.getvalue()
    preview = await link_preview.fetch_link_preview("https://start.test/")
    image = preview.pop("image")
    assert preview == {"domain": "news.test", "title": "News & Views", "description": "Summary"}
    assert image.startswith("data:image/jpeg;base64,")
    with Image.open(io.BytesIO(base64.b64decode(image.split(",")[1]))) as thumbnail:
        assert (thumbnail.format, thumbnail.size) == ("JPEG", (640, 400))
    assert opened == list(routes)


@pytest.mark.parametrize("boundary", [b"</head>", b"<body>"])
async def test_preview_ready_before_slow_body(site, boundary):
    class SlowPage(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"<head><title>Caf\xc3"
            yield b"\xa9</title>" + boundary[:3]
            yield boundary[3:]
            raise httpx.ReadTimeout("Body stalled after metadata was available")

    routes, _, _ = site
    routes["https://page.test/"] = 200, {"content-type": "text/html"}, SlowPage()
    preview = await link_preview.fetch_link_preview("https://page.test/")
    assert preview["title"] == "Café"


@pytest.mark.parametrize("entry", ["initial", "redirect", "image", "image-redirect"])
async def test_no_connection_to_allowlisted_private_or_mixed_dns_on_any_hop(site, entry):
    routes, opened, records = site
    records["local.test"] = ["8.8.8.8", "127.0.0.1"]
    target = "http://local.test/private"
    routes["https://page.test/"] = 302, {"location": target}, b""
    if entry.startswith("image"):
        image = target if entry == "image" else "/thumbnail"
        routes["https://page.test/"] = 200, {"content-type": "text/html"}, (
            f'<title>Page</title><meta name="description" content="Page info"><meta name="twitter:image" content="{image}">'.encode()
        )
        routes["https://page.test/thumbnail"] = 302, {"location": target}, b""
        assert await link_preview.fetch_link_preview("https://page.test/") == {
            "domain": "page.test", "title": "Page", "description": "Page info", "image": None}
    else:
        with pytest.raises(network.UnsafeURLRequestError):
            await link_preview.fetch_link_preview(target if entry == "initial" else "https://page.test/")
    assert target not in opened


@pytest.mark.parametrize("mime,data", [("image/svg+xml", b"<svg/>"), ("image/png", b"<svg/>"),
                                       ("image/jpeg", b"x" * (2 * 1024 * 1024 + 1))],
                         ids=["unsupported-mime", "invalid-pixels", "oversized"])
async def test_rejected_thumbnail_preserves_text(site, mime, data):
    routes, _, _ = site
    routes["https://page.test/"] = 200, {"content-type": "text/html"}, b'<title>Page</title><meta property="og:image" content="/photo">'
    routes["https://page.test/photo"] = 200, {"content-type": mime}, data
    assert await link_preview.fetch_link_preview("https://page.test/") == {
        "domain": "page.test", "title": "Page", "description": "", "image": None}


@pytest.fixture
async def local_network(monkeypatch):
    records = {"preview.test": ["8.8.8.8"], "image.test": ["1.1.1.1"], "mixed.test": ["1.1.1.1", "127.0.0.1"]}
    original_resolve = socket.getaddrinfo

    def resolve(host, port, *args, **kwargs):
        if host in records:
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port or 0)) for ip in records[host]]
        if host != "127.0.0.1":
            raise socket.gaierror
        return original_resolve(host, port, *args, **kwargs)

    loop = asyncio.get_running_loop()
    connect = loop.create_connection
    connections = []

    async def local_only(factory, host, port, **kwargs):
        connections.append((host, port))
        assert host == "127.0.0.1", "attempted to bypass the test proxy"
        return await connect(factory, host, port, **kwargs)

    monkeypatch.setattr(loop, "create_connection", local_only)
    monkeypatch.setattr(socket, "getaddrinfo", resolve)
    monkeypatch.setattr(network, "_allowed_networks", [ipaddress.ip_network("127.0.0.0/8")])
    monkeypatch.setenv("NO_PROXY", "*")
    return connections


async def test_http_proxy_forwards_page_redirect_and_image(local_network):
    image = io.BytesIO()
    Image.new("RGB", (8, 8)).save(image, "PNG")
    forwarded, received = [], []

    async def origin(request):
        received.append((request.host, request.path_qs))
        if request.path == "/start":
            return web.Response(status=302, headers={"Location": "/page?id=1"})
        if request.path == "/page":
            return web.Response(content_type="text/html", text=(
                '<title>Proxied</title><meta property="og:image" content="http://image.test/photo">'
            ))
        return web.Response(content_type="image/png", body=image.getvalue())

    async with RawTestServer(origin) as site, httpx.AsyncClient(trust_env=False) as upstream:
        async def forward(request):
            forwarded.append(request.raw_path)
            response = await upstream.get(str(site.make_url(request.path_qs)), headers={"Host": request.headers["Host"]})
            return web.Response(status=response.status_code, headers=response.headers, body=response.content)

        async with RawTestServer(forward) as proxy:
            result = await fetch_link_preview("http://preview.test:8080/start", proxy=str(proxy.make_url("/")))

    assert result["title"] == "Proxied" and result["image"].startswith("data:image/jpeg;base64,")
    assert forwarded == ["http://preview.test:8080/start", "http://preview.test:8080/page?id=1", "http://image.test/photo"]
    assert received == [("preview.test:8080", "/start"), ("preview.test:8080", "/page?id=1"), ("image.test", "/photo")]


async def test_failed_https_connect_never_retries_direct(local_network):
    requests = []

    async def deny(request):
        requests.append((request.method, request.raw_path))
        return web.Response(status=407)

    async with RawTestServer(deny) as proxy:
        with pytest.raises(httpx.ProxyError, match="407"):
            await fetch_link_preview("https://preview.test:8443/path", proxy=str(proxy.make_url("/")))
        assert local_network == [("127.0.0.1", proxy.port)]
    assert requests == [("CONNECT", "preview.test:8443")]


async def test_socks_dependency_failure_is_closed(local_network, monkeypatch):
    monkeypatch.setitem(sys.modules, "socksio", None)
    with pytest.raises(ValueError, match="Configured proxy transport is unavailable"):
        await fetch_link_preview("https://preview.test/", proxy="socks5h://127.0.0.1:1080")
    assert not local_network


@pytest.mark.parametrize("entry", ["initial", "redirect", "image", "image-redirect"])
async def test_proxy_refuses_mixed_dns_even_with_loopback_whitelist(local_network, entry):
    requests = []
    blocked = "http://mixed.test/blocked"

    async def respond(request):
        requests.append(request.raw_path)
        if entry.startswith("image") and request.path == "/page":
            source = blocked if entry == "image" else "/thumbnail"
            return web.Response(content_type="text/html", text=f'<title>Page</title><meta property="og:image" content="{source}">')
        return web.Response(status=302, headers={"Location": blocked})

    async with RawTestServer(respond) as proxy:
        url = blocked if entry == "initial" else "http://preview.test/page"
        if entry.startswith("image"):
            result = await fetch_link_preview(url, proxy=str(proxy.make_url("/")))
            assert (result["title"], result["image"]) == ("Page", None)
        else:
            with pytest.raises(network.UnsafeURLRequestError):
                await fetch_link_preview(url, proxy=str(proxy.make_url("/")))
    expected = [] if entry == "initial" else [url]
    if entry == "image-redirect":
        expected.append("http://preview.test/thumbnail")
    assert requests == expected
