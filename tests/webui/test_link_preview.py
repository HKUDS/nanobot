import base64
import io
import ipaddress
import socket

import httpx
import pytest
from PIL import Image

from nanobot.security import network
from nanobot.webui import link_preview


@pytest.fixture
def site(monkeypatch):
    routes, opened, records = {}, [], {}

    def dns(host, port, *args):
        ips = records.get(host, ["8.8.8.8"])
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port or 0)) for ip in ips]

    async def respond(request):
        opened.append(str(request.url))
        # Simulate a new DNS answer between validation and connection. The
        # production transport must pin the approved IP on every fetch.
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
