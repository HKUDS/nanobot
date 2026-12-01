"""Exercise the preview's explicit proxy on loopback sockets, without internet egress."""

import asyncio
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
from nanobot.webui.link_preview import fetch_link_preview


@pytest.fixture
async def local_network(monkeypatch):
    # Only validation sees synthetic DNS; the network stack is otherwise real.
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
    monkeypatch.setenv("NO_PROXY", "*")  # Environment bypasses cannot override the explicit route.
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
