from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

try:
    from nanobot.channels.qq import runtime as qq

    QQ_AVAILABLE = getattr(qq, "QQ_AVAILABLE", False)
except ImportError:
    QQ_AVAILABLE = False

if not QQ_AVAILABLE:
    pytest.skip("QQ dependencies not installed (qq-botpy)", allow_module_level=True)

from nanobot.bus.events import OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.qq.runtime import (
    QQ_FILE_TYPE_FILE,
    QQ_FILE_TYPE_IMAGE,
    QQChannel,
    QQConfig,
    _guess_send_file_type,
    _is_image_name,
    _sanitize_filename,
)


class _FakeApi:
    def __init__(self) -> None:
        self.c2c_calls: list[dict] = []
        self.group_calls: list[dict] = []

    async def post_c2c_message(self, **kwargs) -> None:
        self.c2c_calls.append(kwargs)

    async def post_group_message(self, **kwargs) -> None:
        self.group_calls.append(kwargs)


class _FakeHttp:
    """Fake _http for _post_base64file tests."""

    def __init__(self, return_value: dict | None = None) -> None:
        self.return_value = return_value or {}
        self.calls: list[tuple] = []

    async def request(self, route, **kwargs):
        self.calls.append((route, kwargs))
        return self.return_value


class _FakeClient:
    def __init__(self, http_return: dict | None = None) -> None:
        self.api = _FakeApi()
        self.api._http = _FakeHttp(http_return)


def test_sanitize_filename_and_media_type_helpers() -> None:
    assert _sanitize_filename("../../etc/passwd") == "passwd"
    assert _sanitize_filename("文件（1）.jpg") == "文件（1）.jpg"
    assert _sanitize_filename("") == ""

    sanitized = _sanitize_filename('file<>:"|?*.txt')
    assert sanitized.startswith("file")
    assert sanitized.endswith(".txt")
    for forbidden in ("<", ">", '"', "|", "?"):
        assert forbidden not in sanitized

    for ext in (".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".tif", ".tiff", ".ico", ".svg"):
        assert _is_image_name(f"photo{ext}") is True
    for ext in (".pdf", ".txt", ".mp3", ".mp4"):
        assert _is_image_name(f"doc{ext}") is False

    assert _guess_send_file_type("photo.png") == QQ_FILE_TYPE_IMAGE
    assert _guess_send_file_type("pic.jpg") == QQ_FILE_TYPE_IMAGE
    assert _guess_send_file_type("doc.pdf") == QQ_FILE_TYPE_FILE

    filename = "photo.xyz_image_test"
    assert not _is_image_name(filename)
    with patch.object(qq.mimetypes, "guess_type", return_value=("image/png", None)) as guess_type:
        assert _guess_send_file_type(filename) == QQ_FILE_TYPE_IMAGE
    guess_type.assert_called_once_with(filename)


@pytest.mark.asyncio
async def test_qq_upload_client_allows_slow_requests() -> None:
    channel = QQChannel(QQConfig(), MessageBus())
    client = qq._make_bot_class(channel)()
    assert client.api._http.timeout == 120


@pytest.mark.asyncio
async def test_send_outbound_media_text_fallback_and_retry_propagation(tmp_path) -> None:
    # Exception propagates for manager retry.
    retry_channel = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    retry_channel._client = _FakeClient()
    with patch.object(
        retry_channel, "_send_text_only", new_callable=AsyncMock, side_effect=RuntimeError("boom")
    ) as send_text:
        with pytest.raises(RuntimeError, match="boom"):
            await retry_channel.send(OutboundMessage(channel="qq", chat_id="user1", content="hello"))
    send_text.assert_awaited_once()

    # Media upload succeeds, followed by text message.
    media_channel = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    media_channel._client = _FakeClient()
    sample = tmp_path / "sample.png"
    sample.write_bytes(b"\x89PNG\r\n")
    with patch.object(
        media_channel, "_post_base64file", new_callable=AsyncMock, return_value={"file_info": "1"}
    ) as mock_upload:
        await media_channel.send(
            OutboundMessage(
                channel="qq",
                chat_id="user1",
                content="text after image",
                media=[str(sample)],
                metadata={"message_id": "m1"},
            )
        )
        assert mock_upload.called
    text_calls = [c for c in media_channel._client.api.c2c_calls if c.get("msg_type") == 0]
    assert len(text_calls) >= 1
    assert text_calls[-1]["content"] == "text after image"

    # Media failure falls back to an error text notice.
    fallback_channel = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    fallback_channel._client = _FakeClient()
    with patch.object(fallback_channel, "_send_media", new_callable=AsyncMock, return_value=False):
        await fallback_channel.send(
            OutboundMessage(
                channel="qq",
                chat_id="user1",
                content="hello",
                media=["https://example.com/bad.png"],
                metadata={"message_id": "m1"},
            )
        )
    failure_calls = [
        c for c in fallback_channel._client.api.c2c_calls if "Attachment send failed" in c.get("content", "")
    ]
    assert len(failure_calls) == 1
    assert "bad.png" in failure_calls[0]["content"]


@pytest.mark.asyncio
async def test_on_message_authorization_gates_c2c_and_group_before_attachments() -> None:
    # Unauthorized C2C routes through pairing before downloading attachments or sending ack.
    c2c_channel = QQChannel(
        QQConfig(
            app_id="app",
            secret="secret",
            allow_from=["allowed-user"],
            ack_message="Processing...",
        ),
        MessageBus(),
    )
    c2c_channel._client = _FakeClient()
    c2c_channel._handle_attachments = AsyncMock(return_value=(["/tmp/a.png"], ["file"], []))
    c2c_channel._handle_message = AsyncMock()
    c2c_data = SimpleNamespace(
        id="msg-blocked",
        content="hello",
        author=SimpleNamespace(user_openid="blocked-user"),
        attachments=[SimpleNamespace(filename="a.png")],
    )
    await c2c_channel._on_message(c2c_data, is_group=False)
    c2c_channel._handle_attachments.assert_not_awaited()
    c2c_channel._handle_message.assert_awaited_once_with(
        sender_id="blocked-user",
        chat_id="blocked-user",
        content="",
        is_dm=True,
    )
    assert c2c_channel._client.api.c2c_calls == []

    # Unauthorized group message is ignored before downloading attachments or sending ack.
    group_channel = QQChannel(
        QQConfig(
            app_id="app",
            secret="secret",
            allow_from=["allowed-user"],
            ack_message="Processing...",
        ),
        MessageBus(),
    )
    group_channel._client = _FakeClient()
    group_channel._handle_attachments = AsyncMock(return_value=(["/tmp/a.png"], ["file"], []))
    group_channel._handle_message = AsyncMock()
    group_data = SimpleNamespace(
        id="msg-blocked-group",
        content="hello",
        group_openid="group123",
        author=SimpleNamespace(member_openid="blocked-user"),
        attachments=[SimpleNamespace(filename="a.png")],
    )
    await group_channel._on_message(group_data, is_group=True)
    group_channel._handle_attachments.assert_not_awaited()
    group_channel._handle_message.assert_not_awaited()
    assert group_channel._client.api.c2c_calls == []
    assert group_channel._client.api.group_calls == []


@pytest.mark.asyncio
async def test_on_message_handles_errors_and_downloads_attachments(tmp_path) -> None:
    # Malformed inbound payload is caught and not raised.
    error_channel = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    error_channel._client = _FakeClient()
    await error_channel._on_message(SimpleNamespace(id="x1", content="hi"), is_group=False)
    assert error_channel._client.api.c2c_calls == []
    assert error_channel._client.api.group_calls == []

    # Inbound message with attachments downloads and publishes them to the bus.
    att_channel = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    att_channel._client = _FakeClient()
    saved_file = tmp_path / "screenshot.png"
    saved_file.write_bytes(b"\x89PNG\r\n")
    saved_path = str(saved_file)
    att = SimpleNamespace(url="", filename="screenshot.png", content_type="image/png")

    async def fake_download(url, filename_hint=""):
        return saved_path

    with patch.object(att_channel, "_download_to_media_dir_chunked", side_effect=fake_download):
        data = SimpleNamespace(
            id="att1",
            content="look at this",
            author=SimpleNamespace(user_openid="u1"),
            attachments=[att],
        )
        await att_channel._on_message(data, is_group=False)

    msg = await att_channel.bus.consume_inbound()
    assert "look at this" in msg.content
    assert "screenshot.png" in msg.content
    assert "Received files:" in msg.content
    assert len(msg.media) == 1
    assert msg.media[0] == saved_path


@pytest.mark.asyncio
async def test_post_base64file_payload_and_response_filtering() -> None:
    # file_type=1 (image) omits file_name.
    img_channel = QQChannel(QQConfig(app_id="app", secret="secret"), MessageBus())
    img_channel._client = _FakeClient(http_return={"file_info": "img_abc"})
    await img_channel._post_base64file(
        chat_id="user1",
        is_group=False,
        file_type=QQ_FILE_TYPE_IMAGE,
        file_data="ZmFrZQ==",
        file_name="photo.png",
    )
    img_http = img_channel._client.api._http
    assert len(img_http.calls) == 1
    img_payload = img_http.calls[0][1]["json"]
    assert "file_name" not in img_payload
    assert img_payload["file_type"] == QQ_FILE_TYPE_IMAGE

    # file_type=4 (file) includes file_name.
    file_channel = QQChannel(QQConfig(app_id="app", secret="secret"), MessageBus())
    file_channel._client = _FakeClient(http_return={"file_info": "file_abc"})
    await file_channel._post_base64file(
        chat_id="user1",
        is_group=False,
        file_type=QQ_FILE_TYPE_FILE,
        file_data="ZmFrZQ==",
        file_name="report.pdf",
    )
    file_http = file_channel._client.api._http
    assert len(file_http.calls) == 1
    file_payload = file_http.calls[0][1]["json"]
    assert file_payload["file_name"] == "report.pdf"
    assert file_payload["file_type"] == QQ_FILE_TYPE_FILE

    # Response is filtered to only file_info.
    filter_channel = QQChannel(QQConfig(app_id="app", secret="secret"), MessageBus())
    filter_channel._client = _FakeClient(http_return={
        "file_info": "fi_123",
        "file_uuid": "uuid_xxx",
        "ttl": 3600,
    })
    result = await filter_channel._post_base64file(
        chat_id="user1",
        is_group=False,
        file_type=QQ_FILE_TYPE_FILE,
        file_data="ZmFrZQ==",
        file_name="doc.pdf",
    )
    assert result == {"file_info": "fi_123"}
    assert "file_uuid" not in result
    assert "ttl" not in result
