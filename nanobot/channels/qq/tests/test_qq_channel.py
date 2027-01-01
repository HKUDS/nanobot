import asyncio
import ipaddress
import socket
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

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
from nanobot.bus.outbound_events import ContextCompactionEvent, outbound_message_for_event
from nanobot.bus.queue import MessageBus
from nanobot.channels.manager import ChannelManager
from nanobot.channels.qq.runtime import QQChannel, QQConfig
from nanobot.config.schema import Config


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
    ch_group = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    ch_group._client = _FakeClient()
    ch_group._chat_type_cache["group123"] = "group"
    await ch_group.send(OutboundMessage(channel="qq", chat_id="group123", content="hello", metadata={"message_id": "msg1"}))
    assert ch_group._client.api.group_calls == [{
        "group_openid": "group123", "msg_type": 0, "content": "hello", "msg_id": "msg1", "msg_seq": 2,
    }]
    assert not ch_group._client.api.c2c_calls

    ch_c2c = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    ch_c2c._client = _FakeClient()
    await ch_c2c.send(OutboundMessage(channel="qq", chat_id="user123", content="hello", metadata={"message_id": "msg1"}))
    assert ch_c2c._client.api.c2c_calls == [{
        "openid": "user123", "msg_type": 0, "content": "hello", "msg_id": "msg1", "msg_seq": 2,
    }]
    assert not ch_c2c._client.api.group_calls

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
            assert await channel._read_media_bytes(f"http://public.example:{redir_port}/redir.txt") == (None, None)
            assert secret_requests == []

            assert await channel._read_media_bytes(f"http://rebind.example:{secret_port}/secret") == (None, None)
            assert secret_requests == []
            assert ("127.0.0.1", secret_port) not in connections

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

    ip = "192.0.2.1"
    monkeypatch.setattr("nanobot.security.network._allowed_networks", [ipaddress.ip_network(ip)])
    await channel.send(msg)
    assert [c["content"] for c in calls[-2:]] == ["[Attachment send failed: photo.png]", "caption"]
    assert requests == ["/photo.png"]

    ip = "93.184.216.34"
    stalled = True
    monkeypatch.setattr(qq, "QQ_REMOTE_MEDIA_TIMEOUT_S", 0.05)
    async with asyncio.timeout(5):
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

    ch_fb, tmp_path = _make_channel_with_local_file()
    ch_fb._client.api._http = SimpleNamespace(request=AsyncMock(side_effect=ServerError("internal server error")))
    await ch_fb.send(OutboundMessage(channel="qq", chat_id="user1", content="", media=[tmp_path], metadata={"message_id": "msg1"}))
    assert len(ch_fb._client.api.c2c_calls) == 1
    assert "Attachment send failed" in ch_fb._client.api.c2c_calls[0]["content"]

    ch_net, tmp_path2 = _make_channel_with_local_file()
    ch_net._client.api._http = SimpleNamespace(request=AsyncMock(side_effect=aiohttp.ServerDisconnectedError("connection lost")))
    with pytest.raises(aiohttp.ServerDisconnectedError):
        await ch_net.send(OutboundMessage(channel="qq", chat_id="user1", content="hello", media=[tmp_path2], metadata={"message_id": "msg1"}))
    assert len(ch_net._client.api.c2c_calls) == 0


@pytest.mark.asyncio
async def test_ack_sent_on_c2c_message() -> None:
    channel = QQChannel(
        QQConfig(
            app_id="app",
            secret="secret",
            allow_from=["*"],
            ack_message="⏳ Processing...",
        ),
        MessageBus(),
    )
    channel._client = _FakeClient()

    data = SimpleNamespace(
        id="msg1",
        content="hello",
        author=SimpleNamespace(user_openid="user1"),
        attachments=[],
    )
    await channel._on_message(data, is_group=False)

    assert len(channel._client.api.c2c_calls) >= 1
    ack_call = channel._client.api.c2c_calls[0]
    assert ack_call["content"] == "⏳ Processing..."
    assert ack_call["openid"] == "user1"
    assert ack_call["msg_id"] == "msg1"
    assert ack_call["msg_type"] == 0

    msg = await channel.bus.consume_inbound()
    assert msg.content == "hello"
    assert msg.sender_id == "user1"


@pytest.mark.asyncio
async def test_ack_sent_on_group_message() -> None:
    channel = QQChannel(
        QQConfig(
            app_id="app",
            secret="secret",
            allow_from=["*"],
            ack_message="⏳ Processing...",
        ),
        MessageBus(),
    )
    channel._client = _FakeClient()

    data = SimpleNamespace(
        id="msg2",
        content="hello group",
        group_openid="group123",
        author=SimpleNamespace(member_openid="user1"),
        attachments=[],
    )
    await channel._on_message(data, is_group=True)

    assert len(channel._client.api.group_calls) >= 1
    ack_call = channel._client.api.group_calls[0]
    assert ack_call["content"] == "⏳ Processing..."
    assert ack_call["group_openid"] == "group123"
    assert ack_call["msg_id"] == "msg2"
    assert ack_call["msg_type"] == 0

    msg = await channel.bus.consume_inbound()
    assert msg.content == "hello group"
    assert msg.chat_id == "group123"


@pytest.mark.asyncio
async def test_no_ack_when_ack_message_empty() -> None:
    channel = QQChannel(
        QQConfig(
            app_id="app",
            secret="secret",
            allow_from=["*"],
            ack_message="",
        ),
        MessageBus(),
    )
    channel._client = _FakeClient()

    data = SimpleNamespace(
        id="msg3",
        content="hello",
        author=SimpleNamespace(user_openid="user1"),
        attachments=[],
    )
    await channel._on_message(data, is_group=False)

    assert len(channel._client.api.c2c_calls) == 0
    assert len(channel._client.api.group_calls) == 0

    msg = await channel.bus.consume_inbound()
    assert msg.content == "hello"


@pytest.mark.asyncio
async def test_custom_ack_message_text() -> None:
    custom = "正在处理中，请稍候..."
    channel = QQChannel(
        QQConfig(
            app_id="app",
            secret="secret",
            allow_from=["*"],
            ack_message=custom,
        ),
        MessageBus(),
    )
    channel._client = _FakeClient()

    data = SimpleNamespace(
        id="msg4",
        content="test input",
        author=SimpleNamespace(user_openid="user1"),
        attachments=[],
    )
    await channel._on_message(data, is_group=False)

    assert len(channel._client.api.c2c_calls) >= 1
    ack_call = channel._client.api.c2c_calls[0]
    assert ack_call["content"] == custom

    msg = await channel.bus.consume_inbound()
    assert msg.content == "test input"


def _make_compaction_channel(tmp_path, **config_kwargs) -> QQChannel:
    config = QQConfig(
        app_id="test_app", secret="test_secret", media_dir=str(tmp_path), **config_kwargs,
    )
    channel = QQChannel(config, MessageBus())
    channel._client = object()
    return channel


@pytest.mark.asyncio
async def test_compaction_notices_dropped_by_default(monkeypatch, tmp_path) -> None:
    channel = _make_compaction_channel(tmp_path)
    send_text = AsyncMock()
    monkeypatch.setattr(channel, "_send_text_only", send_text)

    for phase in ("started", "succeeded"):
        await channel.send(outbound_message_for_event(
            channel="qq", chat_id="chat",
            event=ContextCompactionEvent(compaction_id="c1", phase=phase),
        ))

    send_text.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("notify", [False, True])
@pytest.mark.parametrize("phase", ["started", "succeeded", "failed", "cancelled"])
async def test_compaction_notices_sent_when_enabled(monkeypatch, tmp_path, notify, phase) -> None:
    channel = _make_compaction_channel(tmp_path, show_compaction_notices=True)
    send_text = AsyncMock()
    monkeypatch.setattr(channel, "_send_text_only", send_text)

    await channel.send(outbound_message_for_event(
        channel="qq", chat_id="chat",
        event=ContextCompactionEvent(compaction_id="c1", phase=phase, notify=notify),
    ))

    send_text.assert_awaited_once()
    assert send_text.await_args.kwargs["content"]


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["started", "succeeded", "failed", "cancelled"])
async def test_manual_compaction_has_feedback_with_default_config(monkeypatch, tmp_path, phase) -> None:
    channel = _make_compaction_channel(tmp_path)
    send_text = AsyncMock()
    monkeypatch.setattr(channel, "_send_text_only", send_text)

    await channel.send(outbound_message_for_event(
        channel="qq", chat_id="chat",
        event=ContextCompactionEvent(compaction_id="manual", phase=phase, notify=True),
    ))

    send_text.assert_awaited_once()


@pytest.mark.asyncio
async def test_ordinary_messages_unaffected(monkeypatch, tmp_path) -> None:
    channel = _make_compaction_channel(tmp_path)
    send_text = AsyncMock()
    monkeypatch.setattr(channel, "_send_text_only", send_text)

    await channel.send(OutboundMessage(channel="qq", chat_id="chat", content="hello"))

    send_text.assert_awaited_once()


def test_config_accepts_camel_case_override() -> None:
    config = QQConfig.model_validate({"appId": "a", "secret": "s", "showCompactionNotices": True})
    assert config.show_compaction_notices is True


@pytest.mark.parametrize("global_value", [False, True])
@pytest.mark.parametrize("override", [None, False, True])
@pytest.mark.parametrize("typed", [False, True])
@pytest.mark.parametrize("legacy_string", [False, True])
def test_qq_inherits_global_unless_legacy_override_is_explicit(
    tmp_path, global_value, override, typed, legacy_string,
):
    config = Config.model_validate({"channels": {"websocket": {"enabled": False}, "showCompactionNotices": global_value}})
    manager = ChannelManager(config, MessageBus(), config_path=tmp_path / "config.json")
    section = {"appId": "a", "secret": "s", "mediaDir": str(tmp_path)}
    if override is not None:
        section["showCompactionNotices"] = str(override).lower() if legacy_string else override
    if typed:
        section = QQConfig.model_validate(section)
    channel = manager._build_channel(QQChannel, section)
    assert channel.show_compaction_notices is (global_value if override is None else override)


def _make_reconnect_channel():
    bus = MessageBus()
    config = QQConfig(app_id="test_app", secret="test_secret")
    return QQChannel(config, bus)


def _make_reconnect_bot(channel):
    bot_cls = qq._make_bot_class(channel)
    bot = bot_cls.__new__(bot_cls)
    bot._connection = MagicMock()
    bot._connection.add = MagicMock()
    bot._ws_backoff = {}
    bot._ws_retry_at = {}
    return bot


@pytest.mark.asyncio
async def test_bot_connect_dns_error_accounts_for_sdk_pacing():
    from botpy.connection import ConnectionSession

    channel = _make_reconnect_channel()
    bot = _make_reconnect_bot(channel)

    dns_error = aiohttp.ClientConnectorError(
        connection_key=MagicMock(),
        os_error=OSError("No address associated with hostname"),
    )

    clock = 0.0
    attempt_times = []

    async def fail_connect():
        attempt_times.append(clock)
        raise dns_error

    async def advance_clock(delay):
        nonlocal clock
        clock += delay

    connection = ConnectionSession(
        max_async=1,
        connect=bot.bot_connect,
        dispatch=MagicMock(),
        loop=asyncio.get_running_loop(),
    )
    bot._connection = connection
    session = {"session_id": "", "url": "wss://example.com/ws"}
    connection.add(session)

    with (
        patch("nanobot.channels.qq.runtime.BotWebSocket") as mock_ws_cls,
        patch("nanobot.channels.qq.runtime.time.monotonic", side_effect=lambda: clock),
        patch("asyncio.sleep", side_effect=advance_clock),
    ):
        mock_client = MagicMock()
        mock_client.ws_connect = AsyncMock(side_effect=fail_connect)
        mock_ws_cls.return_value = mock_client

        for _ in range(3):
            await connection.multi_run(session_interval=5)

        assert attempt_times == [0, 5, 15]
        assert bot._ws_backoff[id(session)] == 40
        assert connection._session_list == [session]


@pytest.mark.asyncio
async def test_bot_connect_dns_error_no_traceback(capsys):
    channel = _make_reconnect_channel()
    bot = _make_reconnect_bot(channel)

    dns_error = aiohttp.ClientConnectorError(
        connection_key=MagicMock(),
        os_error=OSError("No address associated with hostname"),
    )

    with (
        patch("nanobot.channels.qq.runtime.BotWebSocket") as mock_ws_cls,
        patch("asyncio.sleep", new=AsyncMock()),
    ):
        mock_client = MagicMock()
        mock_client.ws_connect = AsyncMock(side_effect=dns_error)
        mock_ws_cls.return_value = mock_client

        session = {"session_id": "", "url": "wss://example.com/ws"}
        await bot.bot_connect(session)

    captured = capsys.readouterr()
    assert "Traceback" not in captured.out
    assert "Traceback" not in captured.err


@pytest.mark.asyncio
async def test_bot_connect_connector_error_applies_backoff():
    channel = _make_reconnect_channel()
    bot = _make_reconnect_bot(channel)

    connector_error = aiohttp.ClientConnectorError(
        connection_key=MagicMock(),
        os_error=ConnectionRefusedError("Connection refused"),
    )

    with (
        patch("nanobot.channels.qq.runtime.BotWebSocket") as mock_ws_cls,
        patch("asyncio.sleep", new=AsyncMock()) as mock_sleep,
    ):
        mock_client = MagicMock()
        mock_client.ws_connect = AsyncMock(side_effect=connector_error)
        mock_ws_cls.return_value = mock_client

        session = {"session_id": "", "url": "wss://example.com/ws"}
        await bot.bot_connect(session)

        mock_sleep.assert_not_awaited()
        assert bot._ws_backoff[id(session)] == 10


@pytest.mark.asyncio
async def test_bot_connect_backoff_doubles_and_caps():
    from nanobot.channels.qq.runtime import _RECONNECT_BACKOFF_MAX

    channel = _make_reconnect_channel()
    bot = _make_reconnect_bot(channel)

    dns_error = aiohttp.ClientConnectorError(
        connection_key=MagicMock(),
        os_error=OSError("DNS failure"),
    )

    with (
        patch("nanobot.channels.qq.runtime.BotWebSocket") as mock_ws_cls,
        patch("asyncio.sleep", new=AsyncMock()),
    ):
        mock_client = MagicMock()
        mock_client.ws_connect = AsyncMock(side_effect=dns_error)
        mock_ws_cls.return_value = mock_client

        session = {"session_id": "", "url": "wss://example.com/ws"}

        for expected_backoff in [5, 10, 20, 40, 80, 160, 300, 300]:
            bot._ws_backoff[id(session)] = expected_backoff
            bot._ws_retry_at.pop(id(session), None)
            await bot.bot_connect(session)
            expected_next = min(expected_backoff * 2, _RECONNECT_BACKOFF_MAX)
            assert bot._ws_backoff[id(session)] == expected_next


@pytest.mark.asyncio
async def test_bot_connect_success_resets_backoff():
    channel = _make_reconnect_channel()
    bot = _make_reconnect_bot(channel)
    session = {"session_id": "", "url": "wss://example.com/ws"}
    bot._ws_backoff[id(session)] = 80
    bot._ws_retry_at[id(session)] = 0.0

    with patch("nanobot.channels.qq.runtime.BotWebSocket") as mock_ws_cls:
        mock_client = MagicMock()
        mock_client.ws_connect = AsyncMock()
        mock_ws_cls.return_value = mock_client

        await bot.bot_connect(session)

        assert id(session) not in bot._ws_backoff
        assert id(session) not in bot._ws_retry_at
        bot._connection.add.assert_not_called()


@pytest.mark.asyncio
async def test_bot_connect_non_network_error_still_requeues():
    channel = _make_reconnect_channel()
    channel.logger = MagicMock()
    bot = _make_reconnect_bot(channel)

    runtime_error = RuntimeError("Unexpected error")

    with (
        patch("nanobot.channels.qq.runtime.BotWebSocket") as mock_ws_cls,
        patch("asyncio.sleep", new=AsyncMock()) as mock_sleep,
    ):
        mock_client = MagicMock()
        mock_client.ws_connect = AsyncMock(side_effect=runtime_error)
        mock_ws_cls.return_value = mock_client

        session = {"session_id": "", "url": "wss://example.com/ws"}
        await bot.bot_connect(session)

        mock_sleep.assert_not_awaited()
        bot._connection.add.assert_called_once_with(session)
        channel.logger.exception.assert_called_once_with(
            "QQ bot WebSocket error: {}", runtime_error
        )


@pytest.mark.asyncio
async def test_bot_connect_per_session_backoff_isolated():
    channel = _make_reconnect_channel()
    bot = _make_reconnect_bot(channel)

    connector_error = aiohttp.ClientConnectorError(
        connection_key=MagicMock(),
        os_error=ConnectionRefusedError("Connection refused"),
    )

    with (
        patch("nanobot.channels.qq.runtime.BotWebSocket") as mock_ws_cls,
        patch("asyncio.sleep", new=AsyncMock()),
    ):
        mock_client = MagicMock()
        mock_client.ws_connect = AsyncMock(side_effect=connector_error)
        mock_ws_cls.return_value = mock_client

        session_a = {"session_id": "a", "url": "wss://example.com/ws"}
        session_b = {"session_id": "b", "url": "wss://example.com/ws"}

        await bot.bot_connect(session_a)
        assert bot._ws_backoff[id(session_a)] == 10

        await bot.bot_connect(session_b)
        assert bot._ws_backoff[id(session_b)] == 10

        await bot.bot_connect(session_a)
        assert bot._ws_backoff[id(session_a)] == 20

        assert bot._ws_backoff[id(session_b)] == 10


def test_is_network_error_classification():
    from nanobot.channels.qq.runtime import _is_network_error

    assert _is_network_error(
        aiohttp.ClientConnectorError(
            connection_key=MagicMock(),
            os_error=ConnectionRefusedError(),
        )
    )
    assert _is_network_error(OSError("generic"))
    assert _is_network_error(ConnectionRefusedError())

    assert not _is_network_error(RuntimeError("not network"))
    assert not _is_network_error(ValueError("not network"))
    assert not _is_network_error(Exception("generic"))
