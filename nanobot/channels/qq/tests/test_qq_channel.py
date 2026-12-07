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
