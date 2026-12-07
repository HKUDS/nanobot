import itertools
import os
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

try:
    import importlib.util

    WECOM_AVAILABLE = importlib.util.find_spec("wecom_aibot_sdk") is not None
except ImportError:
    WECOM_AVAILABLE = False

if not WECOM_AVAILABLE:
    pytest.skip("WeCom dependencies not installed (wecom_aibot_sdk)", allow_module_level=True)

from wecom_aibot_sdk import UploadResult, WSClient

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import (
    ContextCompactionEvent,
    ProgressEvent,
    outbound_message_for_event,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels.wecom.runtime import (
    WECOM_WEBSOCKET_HOST,
    WecomChannel,
    WecomConfig,
    _bypass_system_proxy,
    _sanitize_filename,
)


class _FakeFrame:
    """Minimal frame object with a body dict."""

    def __init__(self, body: dict | None = None):
        self.body = body or {}


class _FakeWeComClient:
    """Fake WeCom client with mock methods."""

    def __init__(self):
        self.download_file = AsyncMock(return_value=(None, None))
        self.upload_media = AsyncMock(
            return_value=UploadResult(media_id="media_123", media_type="image")
        )
        self.reply = AsyncMock()
        self.reply_stream = AsyncMock()
        self.send_message = AsyncMock()
        self.reply_welcome = AsyncMock()


def _make_channel(
    allow_from: list[str] | None = None,
    *,
    with_req_id: bool = False,
) -> tuple[WecomChannel, _FakeWeComClient]:
    channel = WecomChannel(
        WecomConfig(bot_id="b", secret="s", allow_from=allow_from or ["*"]),
        MessageBus(),
    )
    client = _FakeWeComClient()
    channel._client = client
    if with_req_id:
        channel._generate_req_id = lambda x: f"req_{x}"
    return channel, client


def test_sdk_and_proxy_bypass(monkeypatch: pytest.MonkeyPatch) -> None:
    assert callable(WSClient.upload_media)

    monkeypatch.setenv("NO_PROXY", "localhost,127.0.0.1")
    _bypass_system_proxy(WECOM_WEBSOCKET_HOST)
    _bypass_system_proxy(WECOM_WEBSOCKET_HOST)

    assert os.environ["NO_PROXY"].split(",") == [
        "localhost",
        "127.0.0.1",
        WECOM_WEBSOCKET_HOST,
    ]
    assert os.environ["no_proxy"].split(",").count(WECOM_WEBSOCKET_HOST) == 1


def test_sanitize_filename_rules() -> None:
    assert _sanitize_filename("../../etc/passwd") == "passwd"
    assert _sanitize_filename("文件（1）.jpg") == "文件（1）.jpg"
    assert _sanitize_filename("...") == "unnamed"
    assert _sanitize_filename("..", fallback="fallback.txt") == "fallback.txt"
    assert _sanitize_filename("...", fallback="../../outside.txt") == "outside.txt"
    assert _sanitize_filename("") == "unnamed"


@pytest.mark.asyncio
async def test_download_and_save_media_outcomes(tmp_path: Path) -> None:
    # 1. Successful download preserves requested filename and bytes.
    success_dir = tmp_path / "success"
    success_dir.mkdir()
    channel, client = _make_channel()
    fake_data = b"\x89PNG\r\nfake image"
    client.download_file.return_value = (fake_data, "raw_photo.png")
    with patch("nanobot.channels.wecom.runtime.get_media_dir", return_value=success_dir):
        path = await channel._download_and_save_media(
            "https://example.com/img.png", "aes_key", "image", "photo.png"
        )
    assert path is not None
    assert Path(path) == success_dir / "photo.png"
    assert Path(path).read_bytes() == fake_data

    # 2. SDK fallback filename is sanitized against path traversal.
    fallback_dir = tmp_path / "fallback"
    fallback_dir.mkdir()
    channel, client = _make_channel()
    client.download_file.return_value = (b"payload", "../../outside.txt")
    with patch("nanobot.channels.wecom.runtime.get_media_dir", return_value=fallback_dir):
        path = await channel._download_and_save_media(
            "https://example.com/file", "aes_key", "file", "..."
        )
    assert path is not None
    assert Path(path) == fallback_dir / "outside.txt"
    assert Path(path).read_bytes() == b"payload"

    # 3. Oversized payload (>200 MiB) is rejected.
    oversized_dir = tmp_path / "oversized"
    oversized_dir.mkdir()
    channel, client = _make_channel()
    big_data = b"\x00" * (200 * 1024 * 1024 + 1)
    client.download_file.return_value = (big_data, "big.bin")
    with patch("nanobot.channels.wecom.runtime.get_media_dir", return_value=oversized_dir):
        result = await channel._download_and_save_media(
            "https://example.com/big.bin", "key", "file", "big.bin"
        )
    assert result is None

    # 4. SDK download failure returns None.
    failure_dir = tmp_path / "failure"
    failure_dir.mkdir()
    channel, client = _make_channel()
    client.download_file.return_value = (None, None)
    with patch("nanobot.channels.wecom.runtime.get_media_dir", return_value=failure_dir):
        result = await channel._download_and_save_media(
            "https://example.com/fail.png", "key", "image"
        )
    assert result is None


@pytest.mark.asyncio
async def test_compaction_notice_policy() -> None:
    phases = ("started", "succeeded", "failed", "cancelled")
    for phase, show_notices, notify, has_frame in itertools.product(
        phases, (False, True), (False, True), (False, True)
    ):
        channel, client = _make_channel(with_req_id=True)
        channel.show_compaction_notices = show_notices
        if has_frame:
            channel._chat_frames["chat1"] = _FakeFrame()

        await channel.send(
            outbound_message_for_event(
                channel="wecom",
                chat_id="chat1",
                event=ContextCompactionEvent("compact", phase, notify=notify),
            )
        )

        case = f"phase={phase} show_notices={show_notices} notify={notify} has_frame={has_frame}"
        assert client.reply_stream.await_count == int((notify or show_notices) and has_frame), case
        assert client.send_message.await_count == int((notify or show_notices) and not has_frame), case
        assert ("chat1" in channel._chat_frames) is has_frame, case


@pytest.mark.asyncio
async def test_send_text_progress_proactive_and_error_propagation() -> None:
    # 1. Text reply with active frame streams via reply_stream.
    channel, client = _make_channel(with_req_id=True)
    channel._chat_frames["chat1"] = _FakeFrame()
    await channel.send(OutboundMessage(channel="wecom", chat_id="chat1", content="hello"))
    client.reply_stream.assert_called_once()
    assert client.reply_stream.call_args[0][2] == "hello"

    # 2. Progress event with frame streams with finish=False.
    channel, client = _make_channel(with_req_id=True)
    channel._chat_frames["chat1"] = _FakeFrame()
    await channel.send(
        OutboundMessage(
            channel="wecom",
            chat_id="chat1",
            content="thinking...",
            event=ProgressEvent(content="thinking..."),
        )
    )
    client.reply_stream.assert_called_once()
    assert client.reply_stream.call_args[0][2] == "thinking..."
    assert client.reply_stream.call_args[1]["finish"] is False

    # 3. Proactive send without active frame uses markdown send_message.
    channel, client = _make_channel()
    await channel.send(OutboundMessage(channel="wecom", chat_id="chat1", content="proactive msg"))
    client.send_message.assert_called_once()
    assert client.send_message.call_args[0][0] == "chat1"
    assert client.send_message.call_args[0][1]["msgtype"] == "markdown"

    # 4. Delivery exceptions propagate for ChannelManager retry.
    channel, client = _make_channel(with_req_id=True)
    channel._chat_frames["chat1"] = _FakeFrame()
    client.reply_stream.side_effect = RuntimeError("boom")
    with pytest.raises(RuntimeError, match="boom"):
        await channel.send(OutboundMessage(channel="wecom", chat_id="chat1", content="fail test"))
    client.reply_stream.assert_called_once()


@pytest.mark.asyncio
async def test_send_media_delivery_and_fallback_paths(tmp_path: Path) -> None:
    # 1. Frame reply uploads media, replies with image, then streams text.
    img_path = tmp_path / "reply.png"
    img_path.write_bytes(b"\x89PNG\r\n")
    channel, client = _make_channel(with_req_id=True)
    frame = _FakeFrame()
    channel._chat_frames["chat1"] = frame
    await channel.send(
        OutboundMessage(channel="wecom", chat_id="chat1", content="see image", media=[str(img_path)])
    )
    client.upload_media.assert_awaited_once_with(str(img_path))
    client.reply.assert_awaited_once_with(
        frame,
        {"msgtype": "image", "image": {"media_id": "media_123"}},
    )
    client.reply_stream.assert_called_once()

    # 2. Proactive send without frame uploads media and sends media then markdown.
    pdf_path = tmp_path / "proactive.pdf"
    pdf_path.write_bytes(b"%PDF-1.4")
    channel, client = _make_channel()
    client.upload_media.return_value = UploadResult(media_id="media_file", media_type="file")
    await channel.send(
        OutboundMessage(channel="wecom", chat_id="chat1", content="see file", media=[str(pdf_path)])
    )
    client.upload_media.assert_awaited_once_with(str(pdf_path))
    assert client.send_message.await_args_list[0].args == (
        "chat1",
        {"msgtype": "file", "file": {"media_id": "media_file"}},
    )
    assert client.send_message.await_args_list[1].args == (
        "chat1",
        {"msgtype": "markdown", "markdown": {"content": "see file"}},
    )

    # 3. Upload failure falls back to an error note in streamed text.
    fail_upload_path = tmp_path / "upload_fail.png"
    fail_upload_path.write_bytes(b"")
    channel, client = _make_channel(with_req_id=True)
    client.upload_media.side_effect = RuntimeError("upload failed")
    channel._chat_frames["chat1"] = _FakeFrame()
    await channel.send(
        OutboundMessage(
            channel="wecom", chat_id="chat1", content="see image", media=[str(fail_upload_path)]
        )
    )
    assert "[file upload failed:" in client.reply_stream.await_args.args[2]
    assert "see image" in client.reply_stream.await_args.args[2]

    # 4. Media delivery failure propagates for ChannelManager retry.
    fail_deliver_path = tmp_path / "delivery_fail.png"
    fail_deliver_path.write_bytes(b"")
    channel, client = _make_channel()
    client.reply.side_effect = RuntimeError("media send failed")
    channel._chat_frames["chat1"] = _FakeFrame()
    with pytest.raises(RuntimeError, match="media send failed"):
        await channel.send(
            OutboundMessage(
                channel="wecom", chat_id="chat1", content="", media=[str(fail_deliver_path)]
            )
        )

    # 5. Missing media file skips media send and still streams text.
    channel, client = _make_channel(with_req_id=True)
    channel._chat_frames["chat1"] = _FakeFrame()
    await channel.send(
        OutboundMessage(
            channel="wecom", chat_id="chat1", content="hello", media=["/nonexistent/file.png"]
        )
    )
    client.reply_stream.assert_called_once()
    media_calls = [
        c for c in client.reply.call_args_list if c[0][1].get("msgtype") in ("image", "file", "video")
    ]
    assert len(media_calls) == 0


@pytest.mark.asyncio
async def test_unauthorized_sender_rejected_before_side_effects() -> None:
    # 1. Enter-chat ignores unauthorized user before sending welcome message.
    channel, client = _make_channel(allow_from=["allowed"])
    channel.config.welcome_message = "hello"
    await channel._on_enter_chat(_FakeFrame(body={"chatid": "blocked"}))
    client.reply_welcome.assert_not_awaited()

    # 2. Inbound media from unauthorized sender is dropped before downloading.
    channel, client = _make_channel(allow_from=["allowed"])
    channel._handle_message = AsyncMock()
    frame = _FakeFrame(body={
        "msgid": "msg_blocked",
        "chatid": "chat1",
        "from": {"userid": "blocked"},
        "image": {"url": "https://example.com/img.png", "aeskey": "key123"},
    })
    await channel._process_message(frame, "image")
    client.download_file.assert_not_awaited()
    channel._handle_message.assert_not_awaited()
    assert channel.bus.inbound_size == 0


@pytest.mark.asyncio
async def test_process_inbound_text_voice_dedup_and_empty() -> None:
    # 1. Text message.
    channel, _ = _make_channel(allow_from=["user1"])
    await channel._process_message(
        _FakeFrame(body={
            "msgid": "msg_text_1",
            "chatid": "chat1",
            "chattype": "single",
            "from": {"userid": "user1"},
            "text": {"content": "hello wecom"},
        }),
        "text",
    )
    msg = await channel.bus.consume_inbound()
    assert msg.sender_id == "user1"
    assert msg.chat_id == "chat1"
    assert msg.content == "hello wecom"
    assert msg.metadata["msg_type"] == "text"

    # 2. Voice message with transcript.
    channel, _ = _make_channel(allow_from=["user1"])
    await channel._process_message(
        _FakeFrame(body={
            "msgid": "msg_voice_1",
            "chatid": "chat1",
            "from": {"userid": "user1"},
            "voice": {"content": "transcribed text here"},
        }),
        "voice",
    )
    msg = await channel.bus.consume_inbound()
    assert "transcribed text here" in msg.content
    assert "[voice]" in msg.content

    # 3. Duplicate msgid is processed only once.
    channel, _ = _make_channel(allow_from=["user1"])
    dup_frame = _FakeFrame(body={
        "msgid": "msg_dup_1",
        "chatid": "chat1",
        "from": {"userid": "user1"},
        "text": {"content": "once"},
    })
    await channel._process_message(dup_frame, "text")
    await channel._process_message(dup_frame, "text")
    msg = await channel.bus.consume_inbound()
    assert msg.content == "once"
    assert channel.bus.inbound.empty()

    # 4. Empty text content is skipped.
    channel, _ = _make_channel(allow_from=["user1"])
    await channel._process_message(
        _FakeFrame(body={
            "msgid": "msg_empty_1",
            "chatid": "chat1",
            "from": {"userid": "user1"},
            "text": {"content": ""},
        }),
        "text",
    )
    assert channel.bus.inbound.empty()


@pytest.mark.asyncio
async def test_process_inbound_media_and_mixed_messages(tmp_path: Path) -> None:
    # 1. Image message downloads and attaches saved media path.
    img_dir = tmp_path / "image"
    img_dir.mkdir()
    channel, client = _make_channel(allow_from=["user1"])
    client.download_file.return_value = (b"\x89PNG\r\n", "photo.png")
    with patch("nanobot.channels.wecom.runtime.get_media_dir", return_value=img_dir):
        await channel._process_message(
            _FakeFrame(body={
                "msgid": "msg_img_1",
                "chatid": "chat1",
                "from": {"userid": "user1"},
                "image": {"url": "https://example.com/img.png", "aeskey": "key123"},
            }),
            "image",
        )
    msg = await channel.bus.consume_inbound()
    assert len(msg.media) == 1
    assert msg.media[0].endswith("photo.png")
    assert "[image:" in msg.content

    # 2. File message with explicit name.
    file_dir = tmp_path / "file"
    file_dir.mkdir()
    channel, client = _make_channel(allow_from=["user1"])
    client.download_file.return_value = (b"%PDF-1.4 fake", "report.pdf")
    with patch("nanobot.channels.wecom.runtime.get_media_dir", return_value=file_dir):
        await channel._process_message(
            _FakeFrame(body={
                "msgid": "msg_file_1",
                "chatid": "chat1",
                "from": {"userid": "user1"},
                "file": {
                    "url": "https://example.com/report.pdf",
                    "aeskey": "key456",
                    "name": "report.pdf",
                },
            }),
            "file",
        )
    msg = await channel.bus.consume_inbound()
    assert len(msg.media) == 1
    assert msg.media[0].endswith("report.pdf")
    assert "[file: report.pdf]" in msg.content

    # 3. Without `file.name`, fall back to SDK fname instead of saving as 'unknown' (#3737).
    sdk_dir = tmp_path / "sdk_name"
    sdk_dir.mkdir()
    channel, client = _make_channel(allow_from=["user1"])
    client.download_file.return_value = (b"%PDF-1.4 fake", "real_name.pdf")
    with patch("nanobot.channels.wecom.runtime.get_media_dir", return_value=sdk_dir):
        await channel._process_message(
            _FakeFrame(body={
                "msgid": "msg_file_2",
                "chatid": "chat1",
                "from": {"userid": "user1"},
                "file": {"url": "https://example.com/x", "aeskey": "key456"},
            }),
            "file",
        )
    msg = await channel.bus.consume_inbound()
    assert msg.media == [str(sdk_dir / "real_name.pdf")]
    assert "[file: real_name.pdf]" in msg.content

    # 4. Mixed text + image message preserves both text prefix and image attachment.
    mixed_dir = tmp_path / "mixed"
    mixed_dir.mkdir()
    channel, client = _make_channel(allow_from=["user1"])
    client.download_file.return_value = (b"\x89PNG\r\n", "photo.png")
    with patch("nanobot.channels.wecom.runtime.get_media_dir", return_value=mixed_dir):
        await channel._process_message(
            _FakeFrame(body={
                "msgid": "msg_mixed_1",
                "chatid": "chat1",
                "msgtype": "mixed",
                "from": {"userid": "user1"},
                "mixed": {
                    "msg_item": [
                        {"msgtype": "text", "text": {"content": "hello wecom"}},
                        {
                            "msgtype": "image",
                            "image": {"url": "https://example.com/img.png", "aeskey": "key123"},
                        },
                    ]
                },
            }),
            "mixed",
        )
    msg = await channel.bus.consume_inbound()
    assert msg.sender_id == "user1"
    assert msg.chat_id == "chat1"
    assert msg.content.startswith("hello wecom")
    assert msg.metadata["msg_type"] == "mixed"
    assert len(msg.media) == 1
    assert msg.media[0].endswith("photo.png")
    assert "[image:" in msg.content
