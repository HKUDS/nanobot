import asyncio
import ipaddress
import socket
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

try:
    from nanobot.channels.qq import runtime as qq
    QQ_AVAILABLE = getattr(qq, "QQ_AVAILABLE", False)
except ImportError:
    QQ_AVAILABLE = False

if not QQ_AVAILABLE:
    pytest.skip("QQ dependencies not installed (qq-botpy)", allow_module_level=True)

import aiohttp
import httpx

from nanobot.bus.events import OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.qq.runtime import QQChannel, QQConfig


class _FakeApi:
    def __init__(self) -> None:
        self.c2c_calls: list[dict] = []
        self.group_calls: list[dict] = []

    async def post_c2c_message(self, **kwargs) -> None:
        self.c2c_calls.append(kwargs)

    async def post_group_message(self, **kwargs) -> None:
        self.group_calls.append(kwargs)


class _FakeClient:
    def __init__(self) -> None:
        self.api = _FakeApi()


def _make_channel_with_local_file(suffix: str = ".png", content: bytes = b"\x89PNG\r\n"):
    """Create a QQChannel with a fake client and a temp file for media."""
    channel = QQChannel(
        QQConfig(app_id="app", secret="secret", allow_from=["*"]),
        MessageBus(),
    )
    channel._client = _FakeClient()
    channel._chat_type_cache["user1"] = "c2c"

    tmp = tempfile.NamedTemporaryFile(suffix=suffix, delete=False)
    tmp.write(content)
    tmp.close()
    return channel, tmp.name


@pytest.mark.asyncio
async def test_inbound_routing_and_is_dm_flags() -> None:
    # Group message routes to group_openid on the bus
    channel = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["user1"]), MessageBus())
    await channel._on_message(
        SimpleNamespace(
            id="msg1", content="hello", group_openid="group123",
            author=SimpleNamespace(member_openid="user1"), attachments=[],
        ),
        is_group=True,
    )
    msg = await channel.bus.consume_inbound()
    assert msg.sender_id == "user1"
    assert msg.chat_id == "group123"

    # C2C passes is_dm=True; group passes is_dm=False
    for is_group, data, expected_chat, expected_dm in (
        (
            False,
            SimpleNamespace(id="msg-c2c", content="hello", author=SimpleNamespace(user_openid="user1"), attachments=[]),
            "user1",
            True,
        ),
        (
            True,
            SimpleNamespace(id="msg-group", content="hello", group_openid="group123",
                            author=SimpleNamespace(member_openid="user1"), attachments=[]),
            "group123",
            False,
        ),
    ):
        ch = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["user1"]), MessageBus())
        ch._handle_message = AsyncMock()
        await ch._on_message(data, is_group=is_group)
        ch._handle_message.assert_awaited_once()
        kwargs = ch._handle_message.await_args.kwargs
        assert kwargs["sender_id"] == "user1"
        assert kwargs["chat_id"] == expected_chat
        assert kwargs["content"] == "hello"
        assert kwargs["is_dm"] is expected_dm


@pytest.mark.asyncio
async def test_outbound_text_and_markdown_routing() -> None:
    # Plain-text group send
    ch_group = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    ch_group._client = _FakeClient()
    ch_group._chat_type_cache["group123"] = "group"
    await ch_group.send(OutboundMessage(channel="qq", chat_id="group123", content="hello", metadata={"message_id": "msg1"}))
    assert ch_group._client.api.group_calls == [{
        "group_openid": "group123", "msg_type": 0, "content": "hello", "msg_id": "msg1", "msg_seq": 2,
    }]
    assert not ch_group._client.api.c2c_calls

    # Plain-text C2C send
    ch_c2c = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    ch_c2c._client = _FakeClient()
    await ch_c2c.send(OutboundMessage(channel="qq", chat_id="user123", content="hello", metadata={"message_id": "msg1"}))
    assert ch_c2c._client.api.c2c_calls == [{
        "openid": "user123", "msg_type": 0, "content": "hello", "msg_id": "msg1", "msg_seq": 2,
    }]
    assert not ch_c2c._client.api.group_calls

    # Markdown group send when msg_format="markdown"
    ch_md = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"], msg_format="markdown"), MessageBus())
    ch_md._client = _FakeClient()
    ch_md._chat_type_cache["group123"] = "group"
    await ch_md.send(OutboundMessage(channel="qq", chat_id="group123", content="**hello**", metadata={"message_id": "msg1"}))
    assert ch_md._client.api.group_calls == [{
        "group_openid": "group123", "msg_type": 2, "markdown": {"content": "**hello**"}, "msg_id": "msg1", "msg_seq": 2,
    }]


@pytest.mark.asyncio
async def test_read_media_bytes_paths_and_missing_file() -> None:
    channel = QQChannel(QQConfig(app_id="app", secret="secret"), MessageBus())

    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as f:
        f.write(b"\x89PNG\r\n")
        png_path = f.name
    data, filename = await channel._read_media_bytes(png_path)
    assert data == b"\x89PNG\r\n"
    assert filename == Path(png_path).name

    with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as f:
        f.write(b"JFIF")
        jpg_path = f.name
    data, filename = await channel._read_media_bytes(f"file://{jpg_path}")
    assert data == b"JFIF"
    assert filename == Path(jpg_path).name

    data, filename = await channel._read_media_bytes("/nonexistent/path/image.png")
    assert data is None
    assert filename is None


@pytest.mark.asyncio
async def test_read_media_bytes_blocks_redirect_ssrf_dns_rebind_and_oversize(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    public_ip = "93.184.216.34"
    secret_requests: list[bytes] = []

    async def serve_secret(reader, writer):
        try:
            req = await reader.readuntil(b"\r\n\r\n")
            secret_requests.append(req.split(b"\r\n", 1)[0])
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 15\r\n"
                b"Connection: close\r\n\r\ninternal secret"
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    secret_server = await asyncio.start_server(serve_secret, "127.0.0.1", 0)
    secret_port = secret_server.sockets[0].getsockname()[1]

    async def serve_redirect(reader, writer):
        try:
            await reader.readuntil(b"\r\n\r\n")
            writer.write(
                f"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{secret_port}/secret\r\n"
                f"Content-Length: 0\r\nConnection: close\r\n\r\n".encode("ascii")
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    chunks_sent = 0

    async def serve_oversized(reader, writer):
        nonlocal chunks_sent
        try:
            await reader.readuntil(b"\r\n\r\n")
            payload = b"x" * 65536
            writer.write(
                f"HTTP/1.1 200 OK\r\nContent-Length: {len(payload)}\r\n"
                f"Connection: close\r\n\r\n".encode("ascii")
            )
            for offset in range(0, len(payload), 1024):
                writer.write(payload[offset : offset + 1024])
                chunks_sent += 1
                await writer.drain()
        except (ConnectionResetError, BrokenPipeError):
            pass
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except OSError:
                pass

    redir_server = await asyncio.start_server(serve_redirect, "127.0.0.1", 0)
    redir_port = redir_server.sockets[0].getsockname()[1]
    big_server = await asyncio.start_server(serve_oversized, "127.0.0.1", 0)
    big_port = big_server.sockets[0].getsockname()[1]

    original_getaddrinfo = socket.getaddrinfo
    rebind_lookups: list[str | bytes] = []

    def fake_getaddrinfo(host, port_arg, family=0, type_=0, proto=0, flags=0):
        if host in ("public.example", b"public.example"):
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (public_ip, port_arg or 0))]
        if host in ("rebind.example", b"rebind.example"):
            rebind_lookups.append(host)
            ip = public_ip if len(rebind_lookups) == 1 else "127.0.0.1"
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (ip, port_arg or 0))]
        return original_getaddrinfo(host, port_arg, family, type_, proto, flags)

    loop = asyncio.get_running_loop()
    original_create_connection = loop.create_connection
    original_sock_connect = loop.sock_connect
    connections: list[tuple[str, int]] = []

    async def routed_connection(protocol_factory, host=None, port_arg=None, **kwargs):
        if host is None:
            return await original_create_connection(protocol_factory, host, port_arg, **kwargs)
        connections.append((host, port_arg))
        if host == public_ip and port_arg in (redir_port, big_port):
            return await original_create_connection(protocol_factory, "127.0.0.1", port_arg, **kwargs)
        if host == public_ip:
            raise OSError("Test stopped connection to validated public IP")
        return await original_create_connection(protocol_factory, host, port_arg, **kwargs)

    async def routed_sock_connect(sock, address):
        host, port_arg = address[0], address[1]
        connections.append((host, port_arg))
        if host == public_ip and port_arg in (redir_port, big_port):
            return await original_sock_connect(sock, ("127.0.0.1", port_arg))
        if host == public_ip:
            raise OSError("Test stopped connection to validated public IP")
        return await original_sock_connect(sock, address)

    monkeypatch.setattr("nanobot.security.network._allowed_networks", [])
    monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
    monkeypatch.setattr(loop, "create_connection", routed_connection)
    monkeypatch.setattr(loop, "sock_connect", routed_sock_connect)
    monkeypatch.setattr(qq, "QQ_MAX_OUTBOUND_REMOTE_MEDIA_BYTES", 1024, raising=False)

    channel = QQChannel(QQConfig(app_id="app", secret="secret"), MessageBus())
    try:
        async with secret_server, redir_server, big_server:
            # 1. Public URL redirecting 302 -> loopback secret server must be blocked
            assert await channel._read_media_bytes(f"http://public.example:{redir_port}/redir.txt") == (None, None)
            assert secret_requests == []

            # 2. DNS-rebinding host must never connect to loopback
            assert await channel._read_media_bytes(f"http://rebind.example:{secret_port}/secret") == (None, None)
            assert secret_requests == []
            assert ("127.0.0.1", secret_port) not in connections

            # 3. Oversized response stream must abort and return (None, None)
            assert await channel._read_media_bytes(f"http://public.example:{big_port}/huge.bin") == (None, None)
            assert chunks_sent >= 1
    finally:
        if channel._http is not None:
            await channel._http.close()


@pytest.mark.asyncio
async def test_send_remote_attachment_preserves_caption(tmp_path, monkeypatch) -> None:
    from nanobot.security.network import PinnedDNSAsyncTransport

    channel = QQChannel(QQConfig(media_dir=str(tmp_path)), MessageBus())
    channel._client = _FakeClient()
    channel._post_base64file = AsyncMock(return_value={"file_info": "image"})
    ip = "93.184.216.34"
    requests = []

    def resolve(host, port, *args):
        assert host == "media.example"
        return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", (ip, 0))]

    stalled = False

    async def respond(request):
        requests.append(request.url.path)
        if stalled:
            await asyncio.Event().wait()
        return httpx.Response(200, content=b"image")

    monkeypatch.setattr(socket, "getaddrinfo", resolve)
    monkeypatch.setattr(qq, "PinnedDNSAsyncTransport", lambda **kw: PinnedDNSAsyncTransport(
        inner=httpx.MockTransport(respond), **kw,
    ))
    msg = OutboundMessage(channel="qq", chat_id="user1", content="caption", media=["https://media.example/photo.png"])
    calls = channel._client.api.c2c_calls
    await channel.send(msg)
    assert [c["msg_type"] for c in calls] == [7, 0]
    assert calls[-1]["content"] == "caption"
    assert requests == ["/photo.png"]

    # A tool-only exception does not grant the channel access to a non-public CDN.
    ip = "192.0.2.1"
    monkeypatch.setattr("nanobot.security.network._allowed_networks", [ipaddress.ip_network(ip)])
    await channel.send(msg)
    assert [c["content"] for c in calls[-2:]] == ["[Attachment send failed: photo.png]", "caption"]
    assert requests == ["/photo.png"]

    # A stalled CDN must release the send slot without dropping the caption.
    ip = "93.184.216.34"
    stalled = True
    monkeypatch.setattr(qq, "QQ_REMOTE_MEDIA_TIMEOUT_S", 0.05)
    async with asyncio.timeout(5):  # Bound the test if the production deadline regresses.
        await channel.send(msg)
    assert [c["content"] for c in calls[-2:]] == ["[Attachment send failed: photo.png]", "caption"]
    assert len(calls) == 6
    channel._post_base64file.assert_awaited_once()


@pytest.mark.asyncio
async def test_send_media_error_propagation_and_fallback() -> None:
    from aiohttp.client_reqrep import ConnectionKey
    from botpy.errors import ServerError

    conn_key = ConnectionKey("api.qq.com", 443, True, None, None, None, None)
    propagating_errors = [
        aiohttp.ServerDisconnectedError("connection lost"),
        aiohttp.ClientConnectorError(connection_key=conn_key, os_error=OSError("Connection refused")),
        OSError("Network is unreachable"),
        aiohttp.ServerTimeoutError("request timed out"),
    ]
    for exc in propagating_errors:
        channel, tmp_path = _make_channel_with_local_file()
        channel._client.api._http = SimpleNamespace(request=AsyncMock(side_effect=exc))
        with pytest.raises(type(exc)):
            await channel._send_media(chat_id="user1", media_ref=tmp_path, msg_id="msg1", is_group=False)

    non_propagating_errors = [
        ServerError("internal server error"),
        RuntimeError("some API error"),
        ValueError("bad response data"),
    ]
    for exc in non_propagating_errors:
        channel, tmp_path = _make_channel_with_local_file()
        channel._client.api._http = SimpleNamespace(request=AsyncMock(side_effect=exc))
        result = await channel._send_media(chat_id="user1", media_ref=tmp_path, msg_id="msg1", is_group=False)
        assert result is False, type(exc)

    # send() sends fallback text on API ServerError
    ch_fb, tmp_path = _make_channel_with_local_file()
    ch_fb._client.api._http = SimpleNamespace(request=AsyncMock(side_effect=ServerError("internal server error")))
    await ch_fb.send(OutboundMessage(channel="qq", chat_id="user1", content="", media=[tmp_path], metadata={"message_id": "msg1"}))
    assert len(ch_fb._client.api.c2c_calls) == 1
    assert "Attachment send failed" in ch_fb._client.api.c2c_calls[0]["content"]

    # send() propagates network error without fallback
    ch_net, tmp_path2 = _make_channel_with_local_file()
    ch_net._client.api._http = SimpleNamespace(request=AsyncMock(side_effect=aiohttp.ServerDisconnectedError("connection lost")))
    with pytest.raises(aiohttp.ServerDisconnectedError):
        await ch_net.send(OutboundMessage(channel="qq", chat_id="user1", content="hello", media=[tmp_path2], metadata={"message_id": "msg1"}))
    assert len(ch_net._client.api.c2c_calls) == 0
