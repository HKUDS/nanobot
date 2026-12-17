import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

try:
    from nanobot.channels.feishu import runtime as feishu
    FEISHU_AVAILABLE = getattr(feishu, "FEISHU_AVAILABLE", False)
except ImportError:
    FEISHU_AVAILABLE = False

if not FEISHU_AVAILABLE:
    pytest.skip("Feishu dependencies not installed (lark-oapi)", allow_module_level=True)

from nanobot.bus.delivery import DeliveryRejectedError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.feishu.runtime import FeishuChannel, FeishuConfig
from nanobot.channels.input_buffer import InputBuffer
from nanobot.command.results import command_result, line


def _make_feishu_channel(
    reply_to_message: bool = False,
    group_policy: str = "mention",
    topic_isolation: bool = True,
) -> FeishuChannel:
    config = FeishuConfig(
        enabled=True,
        app_id="cli_test",
        app_secret="secret",
        allow_from=["*"],
        reply_to_message=reply_to_message,
        group_policy=group_policy,
        topic_isolation=topic_isolation,
    )
    channel = FeishuChannel(config, MessageBus())
    channel._client = MagicMock()
    channel._loop = None
    channel._running = True
    return channel


def _make_feishu_event(
    *,
    message_id: str = "om_001",
    chat_id: str = "oc_abc",
    chat_type: str = "p2p",
    msg_type: str = "text",
    content: str = '{"text": "hello"}',
    sender_open_id: str = "ou_alice",
    parent_id: str | None = None,
    root_id: str | None = None,
    mentions=None,
):
    message = SimpleNamespace(
        message_id=message_id,
        chat_id=chat_id,
        chat_type=chat_type,
        message_type=msg_type,
        content=content,
        parent_id=parent_id,
        root_id=root_id,
        mentions=mentions or [],
    )
    sender = SimpleNamespace(
        sender_type="user",
        sender_id=SimpleNamespace(open_id=sender_open_id),
    )
    return SimpleNamespace(event=SimpleNamespace(message=message, sender=sender))


def _make_get_message_response(text: str, msg_type: str = "text", success: bool = True):
    """Build a fake im.v1.message.get response object."""
    body = SimpleNamespace(content=json.dumps({"text": text}))
    item = SimpleNamespace(msg_type=msg_type, body=body)
    data = SimpleNamespace(items=[item])
    resp = MagicMock()
    resp.success.return_value = success
    resp.data = data
    resp.code = 0
    resp.msg = "ok"
    return resp


def test_feishu_config_defaults_and_aliases() -> None:
    default = FeishuConfig()
    assert default.reply_to_message is False
    assert default.topic_isolation is True
    assert FeishuConfig(reply_to_message=True).reply_to_message is True
    assert FeishuConfig(topic_isolation=False).topic_isolation is False
    assert FeishuConfig.model_validate({"topicIsolation": False}).topic_isolation is False


@pytest.mark.asyncio
async def test_pairing_failed_delivery_retries_plain_text_without_approving():
    from nanobot.pairing import store

    for channel_name in ("feishu", "feishu.assistant-test"):
        channel = _make_feishu_channel()
        channel.name = channel_name
        channel.config.allow_from = []
        with patch.object(channel, "_send_message_sync", return_value=None) as send:
            await channel._on_message(_make_feishu_event(message_id=f"om_first_{channel_name}"))
            [pending] = store.list_pending()
            assert pending["delivery_status"] == "failed"
            assert pending["channel"] == channel_name
            assert send.call_args.args[:3] == ("open_id", "ou_alice", "text")

            send.return_value = "om_pairing_reply"
            await channel._on_message(_make_feishu_event(message_id=f"om_retry_{channel_name}"))
            [retried] = store.list_pending()
            assert retried["code"] == pending["code"]
            assert retried["delivery_status"] == "sent"
            assert pending["code"] in json.loads(send.call_args.args[3])["text"]
            assert not channel.is_allowed("ou_alice")
            assert channel.bus.inbound_size == 0

            assert store.approve_code(pending["code"]) == (channel_name, "ou_alice")
            assert channel.is_allowed("ou_alice")
            assert not store.is_approved("feishu.other-assistant", "ou_alice")


@pytest.mark.asyncio
async def test_pairing_without_client_is_reported_as_failed():
    from nanobot.pairing import store

    channel = _make_feishu_channel()
    channel.config.allow_from = []
    channel._client = None
    await channel._on_message(_make_feishu_event())
    assert store.list_pending()[0]["delivery_status"] == "failed"


def test_get_message_content_sync_behaviors() -> None:
    channel = _make_feishu_channel()

    # Normal text reply prefix
    channel._client.im.v1.message.get.return_value = _make_get_message_response("what time is it?")
    assert channel._get_message_content_sync("om_parent") == "[Reply to: what time is it?]"

    # Truncates long text
    long_text = "x" * (FeishuChannel._REPLY_CONTEXT_MAX_LEN + 50)
    channel._client.im.v1.message.get.return_value = _make_get_message_response(long_text)
    truncated = channel._get_message_content_sync("om_parent")
    assert truncated is not None and truncated.endswith("...]")
    inner = truncated[len("[Reply to: ") : -1]
    assert len(inner) == FeishuChannel._REPLY_CONTEXT_MAX_LEN + len("...")

    # Returns None on API failure
    fail_resp = MagicMock()
    fail_resp.success.return_value = False
    fail_resp.code = 230002
    fail_resp.msg = "bot not in group"
    channel._client.im.v1.message.get.return_value = fail_resp
    assert channel._get_message_content_sync("om_parent") is None

    # Returns None for non-text type
    img_resp = MagicMock()
    img_resp.success.return_value = True
    img_resp.data = SimpleNamespace(items=[
        SimpleNamespace(msg_type="image", body=SimpleNamespace(content=json.dumps({"image_key": "img_1"}))),
    ])
    channel._client.im.v1.message.get.return_value = img_resp
    assert channel._get_message_content_sync("om_parent") is None

    # Returns None when empty whitespace text
    channel._client.im.v1.message.get.return_value = _make_get_message_response("   ")
    assert channel._get_message_content_sync("om_parent") is None


def test_sync_reply_and_send_fallbacks() -> None:
    # _reply_message_sync success
    ok_ch = _make_feishu_channel()
    ok_resp = MagicMock()
    ok_resp.success.return_value = True
    ok_ch._client.im.v1.message.reply.return_value = ok_resp
    assert ok_ch._reply_message_sync("om_parent", "text", '{"text":"hi"}') is True
    ok_ch._client.im.v1.message.reply.assert_called_once()

    # _reply_message_sync API error
    err_ch = _make_feishu_channel()
    err_resp = MagicMock(code=400, msg="bad request")
    err_resp.success.return_value = False
    err_resp.get_log_id.return_value = "log_x"
    err_ch._client.im.v1.message.reply.return_value = err_resp
    assert err_ch._reply_message_sync("om_parent", "text", '{"text":"hi"}') is False

    # _reply_message_sync falls back to text on interactive error
    card_payload = json.dumps(
        {
            "config": {"wide_screen_mode": True},
            "elements": [{"tag": "markdown", "content": "fallback body"}],
        },
        ensure_ascii=False,
    )
    interactive_err = MagicMock(code=230099, msg="cardid is invalid")
    interactive_err.success.return_value = False
    interactive_err.get_log_id.return_value = "log_x"

    fb_reply_ch = _make_feishu_channel()
    text_reply_ok = MagicMock()
    text_reply_ok.success.return_value = True
    fb_reply_ch._client.im.v1.message.reply.side_effect = [interactive_err, text_reply_ok]
    assert fb_reply_ch._reply_message_sync("om_parent", "interactive", card_payload) is True
    assert fb_reply_ch._client.im.v1.message.reply.call_count == 2

    # _reply_message_sync exception
    exc_ch = _make_feishu_channel()
    exc_ch._client.im.v1.message.reply.side_effect = RuntimeError("network error")
    assert exc_ch._reply_message_sync("om_parent", "text", '{"text":"hi"}') is False

    # _send_message_sync falls back to text on interactive error
    fb_send_ch = _make_feishu_channel()
    text_create_ok = MagicMock(data=SimpleNamespace(message_id="om_fallback"))
    text_create_ok.success.return_value = True
    fb_send_ch._client.im.v1.message.create.side_effect = [interactive_err, text_create_ok]
    assert fb_send_ch._send_message_sync("chat_id", "oc_abc", "interactive", card_payload) == "om_fallback"
    assert fb_send_ch._client.im.v1.message.create.call_count == 2


@pytest.mark.asyncio
async def test_send_uploaded_file_msg_types_and_delivery_error(tmp_path: Path) -> None:
    for i, (filename, expected_msg_type) in enumerate((
        ("voice.opus", "audio"),
        ("clip.mp4", "media"),
        ("report.pdf", "file"),
    )):
        case_dir = tmp_path / f"case_{i}"
        case_dir.mkdir()
        file_path = case_dir / filename
        file_path.write_bytes(b"demo")
        channel = _make_feishu_channel()
        send_calls: list[tuple[str, str, str, str]] = []

        def _record_send(
            receive_id_type: str,
            receive_id: str,
            msg_type: str,
            content: str,
            calls: list[tuple[str, str, str, str]] = send_calls,
        ) -> str:
            calls.append((receive_id_type, receive_id, msg_type, content))
            return "om_test"

        with (
            patch.object(channel, "_upload_file_sync", return_value="file-key"),
            patch.object(channel, "_send_message_sync", side_effect=_record_send),
        ):
            await channel.send(
                OutboundMessage(
                    channel="feishu",
                    chat_id="oc_test",
                    content="",
                    media=[str(file_path)],
                    metadata={},
                )
            )

        assert len(send_calls) == 1, filename
        receive_id_type, receive_id, msg_type, content = send_calls[0]
        assert receive_id_type == "chat_id"
        assert receive_id == "oc_test"
        assert msg_type == expected_msg_type
        assert json.loads(content) == {"file_key": "file-key"}

    report, chart = tmp_path / "report.csv", tmp_path / "chart.png"
    report.write_bytes(b"demo")
    chart.write_bytes(b"demo")
    channel = _make_feishu_channel()
    with (
        patch.object(channel, "_upload_file_sync", return_value=None) as upload_file,
        patch.object(channel, "_upload_image_sync", return_value=None) as upload_image,
        patch.object(channel, "_send_message_sync", return_value="om_test") as send,
    ):
        for path in (report, chart):
            with pytest.raises(DeliveryRejectedError, match="upload"):
                await channel.send(OutboundMessage("feishu", "oc_test", "", media=[str(path)]))
        upload_file.assert_called_once_with(str(report))
        upload_image.assert_called_once_with(str(chart))
        send.assert_not_called()

        # Do not trigger a whole-message retry after delivering text or another attachment.
        await channel.send(OutboundMessage("feishu", "oc_test", "caption", media=[str(report)]))
        upload_image.return_value = "image-key"
        await channel.send(OutboundMessage("feishu", "oc_test", "", media=[str(chart), str(report)]))
        assert [call.args[2] for call in send.call_args_list] == ["text", "image"]

    # Raises when create API does not deliver
    undelivered = _make_feishu_channel()
    with patch.object(undelivered, "_send_message_sync", return_value=None):
        with pytest.raises(RuntimeError, match="message was not delivered"):
            await undelivered.send(OutboundMessage(channel="feishu", chat_id="oc_abc", content="hello", metadata={}))


@pytest.mark.asyncio
async def test_send_reply_vs_create_api_selection_and_fallback() -> None:
    # Uses reply API when configured
    ch1 = _make_feishu_channel(reply_to_message=True)
    ch1._client.im.v1.message.reply.return_value = MagicMock(success=MagicMock(return_value=True))
    await ch1.send(OutboundMessage(channel="feishu", chat_id="oc_abc", content="hello", metadata={"message_id": "om_001"}))
    ch1._client.im.v1.message.reply.assert_called_once()
    ch1._client.im.v1.message.create.assert_not_called()

    # Uses create API when reply disabled, no message_id, or progress event
    create_cases = [
        (False, OutboundMessage(channel="feishu", chat_id="oc_abc", content="hello", metadata={"message_id": "om_001"})),
        (True, OutboundMessage(channel="feishu", chat_id="oc_abc", content="hello", metadata={})),
        (
            True,
            OutboundMessage(
                channel="feishu",
                chat_id="oc_abc",
                content="thinking...",
                event=ProgressEvent(content="thinking..."),
                metadata={"message_id": "om_001"},
            ),
        ),
    ]
    for reply_enabled, msg in create_cases:
        ch = _make_feishu_channel(reply_to_message=reply_enabled)
        ch._client.im.v1.message.create.return_value = MagicMock(success=MagicMock(return_value=True))
        await ch.send(msg)
        ch._client.im.v1.message.create.assert_called_once()
        ch._client.im.v1.message.reply.assert_not_called()

    # Falls back to create when reply fails (400 or rate limit 99991400)
    for code, err_msg in ((400, "error"), (99991400, "rate limited")):
        ch = _make_feishu_channel(reply_to_message=True)
        reply_resp = MagicMock(code=code, msg=err_msg)
        reply_resp.success.return_value = False
        reply_resp.get_log_id.return_value = "log_x"
        ch._client.im.v1.message.reply.return_value = reply_resp
        ch._client.im.v1.message.create.return_value = MagicMock(success=MagicMock(return_value=True))
        await ch.send(OutboundMessage(channel="feishu", chat_id="oc_abc", content="hello", metadata={"message_id": "om_001"}))
        ch._client.im.v1.message.reply.assert_called_once()
        ch._client.im.v1.message.create.assert_called_once()


@pytest.mark.asyncio
async def test_send_multiple_messages_reply_behavior_in_topic_vs_reply_mode(tmp_path: Path) -> None:
    file1 = tmp_path / "file1.png"
    file2 = tmp_path / "file2.png"
    file1.write_bytes(b"demo1")
    file2.write_bytes(b"demo2")

    cases = [
        (False, {"message_id": "om_001", "thread_id": "om_thread", "chat_type": "group"}, 3, 0),
        (True, {"message_id": "om_001", "chat_type": "group"}, 1, 2),
    ]
    for reply_to_message, metadata, expected_replies, expected_creates in cases:
        channel = _make_feishu_channel(reply_to_message=reply_to_message)
        reply_calls: list[tuple] = []
        create_calls: list[tuple] = []

        with (
            patch.object(channel, "_upload_file_sync", return_value="file-key"),
            patch.object(channel, "_upload_image_sync", return_value="image-key"),
            patch.object(channel, "_reply_message_sync", side_effect=lambda *a, **k: (reply_calls.append((a, k)) or True)),
            patch.object(channel, "_send_message_sync", side_effect=lambda *a, **k: (create_calls.append((a, k)) or "msg_id")),
        ):
            await channel.send(OutboundMessage(
                channel="feishu",
                chat_id="oc_abc",
                content="hello",
                media=[str(file1), str(file2)],
                metadata=metadata,
            ))

        assert len(reply_calls) == expected_replies
        assert len(create_calls) == expected_creates


@pytest.mark.asyncio
async def test_send_reply_in_thread_and_topic_targeting() -> None:
    # reply_to_message=True sets reply_in_thread=True for default/group, not for p2p
    for metadata, expected_in_thread, expected_target in (
        ({"message_id": "om_001"}, True, "om_001"),
        ({"message_id": "om_001", "chat_type": "group"}, True, "om_001"),
        ({"message_id": "om_001", "chat_type": "p2p"}, False, "om_001"),
        ({"message_id": "om_child456", "chat_type": "group", "root_id": "om_root123"}, True, "om_child456"),
    ):
        channel = _make_feishu_channel(reply_to_message=True)
        channel._client.im.v1.message.reply.return_value = MagicMock(success=MagicMock(return_value=True))
        await channel.send(OutboundMessage(channel="feishu", chat_id="oc_abc", content="hello", metadata=metadata))
        channel._client.im.v1.message.reply.assert_called_once()
        request = channel._client.im.v1.message.reply.call_args[0][0]
        assert request.message_id == expected_target
        if expected_in_thread:
            assert request.request_body.reply_in_thread is True
        else:
            assert request.request_body.reply_in_thread is not True

    # Disabled reply_to_message without metadata uses create; in topic uses reply without reply_in_thread
    ch_plain = _make_feishu_channel(reply_to_message=False)
    ch_plain._client.im.v1.message.create.return_value = MagicMock(success=MagicMock(return_value=True))
    await ch_plain.send(OutboundMessage(channel="feishu", chat_id="oc_abc", content="hello"))
    ch_plain._client.im.v1.message.create.assert_called_once()

    ch_topic = _make_feishu_channel(reply_to_message=False)
    ch_topic._client.im.v1.message.reply.return_value = MagicMock(success=MagicMock(return_value=True))
    await ch_topic.send(OutboundMessage(
        channel="feishu",
        chat_id="oc_abc",
        content="hello",
        metadata={"message_id": "om_child456", "chat_type": "group", "thread_id": "om_root123"},
    ))
    ch_topic._client.im.v1.message.reply.assert_called_once()
    assert ch_topic._client.im.v1.message.reply.call_args[0][0].request_body.reply_in_thread is not True


@pytest.mark.asyncio
async def test_on_message_parent_metadata_and_reply_context() -> None:
    # Captures parent_id, root_id, and prepends reply context when parent_id present
    ch_reply = _make_feishu_channel()
    ch_reply._processed_message_ids.clear()
    ch_reply._client.im.v1.message.react.return_value = MagicMock(success=lambda: True)
    ch_reply._client.im.v1.message.get.return_value = _make_get_message_response("original question")
    captured: list[dict] = []

    async def _capture(**kwargs):
        captured.append(kwargs)

    ch_reply._handle_message = _capture
    with patch.object(ch_reply, "_add_reaction", return_value=None):
        await ch_reply._on_message(
            _make_feishu_event(content='{"text": "my answer"}', parent_id="om_parent", root_id="om_root")
        )
    assert len(captured) == 1
    meta = captured[0]["metadata"]
    assert meta["parent_id"] == "om_parent"
    assert meta["root_id"] == "om_root"
    assert meta["message_id"] == "om_001"
    assert captured[0]["content"].startswith("[Reply to: original question]")
    assert "my answer" in captured[0]["content"]

    # Absent parent_id/root_id leaves metadata None and avoids extra API call
    ch_plain = _make_feishu_channel()
    ch_plain._processed_message_ids.clear()
    plain_captured: list[dict] = []

    async def _capture_plain(**kwargs):
        plain_captured.append(kwargs)

    ch_plain._handle_message = _capture_plain
    with patch.object(ch_plain, "_add_reaction", return_value=None):
        await ch_plain._on_message(_make_feishu_event())
    ch_plain._client.im.v1.message.get.assert_not_called()
    assert len(plain_captured) == 1
    assert plain_captured[0]["metadata"]["parent_id"] is None
    assert plain_captured[0]["metadata"]["root_id"] is None


@pytest.mark.asyncio
async def test_debounce_keeps_feishu_reply_targets_separate() -> None:
    channel = _make_feishu_channel()
    channel.input_buffer = InputBuffer(channel.bus)
    channel.input_policy.debounce_ms = 5000
    channel._add_reaction = AsyncMock(return_value=None)
    channel._get_message_content_sync = MagicMock(return_value=None)
    for i, (parent, text) in enumerate((("a", "keep"), ("b", "delete"), ("b", "this one"))):
        await channel._on_message(_make_feishu_event(
            message_id=f"om_{i}", parent_id=parent, root_id="root", content=json.dumps({"text": text}),
        ))
    await channel._on_message(_make_feishu_event(message_id="om_status", content='{"text": "/status"}'))
    messages = [channel.bus.inbound.get_nowait() for _ in range(channel.bus.inbound_size)]
    assert [(m.metadata["parent_id"], m.content) for m in messages] == [
        ("a", "keep"), ("b", "delete\nthis one"), (None, "/status"),
    ]


@pytest.mark.asyncio
async def test_on_message_new_command_divider_and_bot_mentions() -> None:
    # /new divider sent only in p2p
    for chat_type, group_policy, should_send in (("p2p", "mention", True), ("group", "open", False)):
        channel = _make_feishu_channel(group_policy=group_policy)
        channel._processed_message_ids.clear()
        channel._send_message_sync = MagicMock(return_value="om_system")
        channel._handle_message = AsyncMock()
        with patch.object(channel, "_add_reaction", return_value=None):
            await channel._on_message(_make_feishu_event(chat_type=chat_type, content='{"text": "/new"}'))
        channel._handle_message.assert_awaited_once()
        assert channel._handle_message.call_args.kwargs["content"] == "/new"
        if not should_send:
            channel._send_message_sync.assert_not_called()
        else:
            _, receive_id, msg_type, content = channel._send_message_sync.call_args.args
            assert receive_id == "ou_alice"
            assert msg_type == "system"
            assert json.loads(content)["type"] == "divider"

    # /new text response suppressed in p2p only
    p2p = _make_feishu_channel()
    p2p._send_message_sync = MagicMock()
    await p2p.send_command_result(command_result(
        "feishu", "ou_alice", "/new", line("new.done"),
        metadata={"chat_type": "p2p", "locale": "zh-CN"}, outcome="session_reset",
    ))
    group = _make_feishu_channel()
    group._send_message_sync = MagicMock(return_value="om_text")
    await group.send_command_result(command_result(
        "feishu", "oc_group", "/new", line("new.done"),
        metadata={"chat_type": "group", "locale": "zh-CN"}, outcome="session_reset",
    ))
    p2p._send_message_sync.assert_not_called()
    assert group._send_message_sync.call_args.args[2] == "text"

    # Strips leading bot mention for commands, but preserves longer mention key sharing bot prefix
    bot_mention = SimpleNamespace(key="@_user_1", name="nanobot", id=SimpleNamespace(open_id="ou_bot", user_id=None))
    user_mention = SimpleNamespace(key="@_user_10", name="Alice", id=SimpleNamespace(open_id="ou_alice", user_id=None))
    for text, mentions, expected in (
        ("@_user_1 /new", [bot_mention], "/new"),
        ("@_user_10 /new @_user_1", [bot_mention, user_mention], "@Alice (ou_alice) /new @nanobot (ou_bot)"),
    ):
        ch = _make_feishu_channel(group_policy="mention")
        ch._processed_message_ids.clear()
        ch._bot_open_id = "ou_bot"
        captured: list[dict] = []

        async def _capture(**kwargs):
            captured.append(kwargs)

        ch._handle_message = _capture
        with patch.object(ch, "_add_reaction", return_value=None):
            await ch._on_message(
                _make_feishu_event(chat_type="group", content=json.dumps({"text": text}), mentions=mentions)
            )
        assert len(captured) == 1
        assert captured[0]["content"] == expected


@pytest.mark.asyncio
async def test_inbound_post_files_and_audio_media_handling(monkeypatch, tmp_path: Path) -> None:
    # Post file download succeeds
    post_dir = tmp_path / "post"
    post_dir.mkdir()
    with monkeypatch.context() as mp:
        ch = _make_feishu_channel()
        ch._processed_message_ids.clear()
        ch._add_reaction = AsyncMock(return_value=None)
        mp.setattr(feishu, "get_media_dir", lambda _channel: post_dir)
        ch._download_file_sync = MagicMock(return_value=(b"pdf content", None))
        payload = {
            "content": [[{"tag": "text", "text": "Please read"}]],
            "files": [{"file_key": "file_test", "file_name": "notice.pdf", "is_folder": False}],
        }
        await ch._on_message(_make_feishu_event(
            message_id="om_post_file", msg_type="post", content=json.dumps(payload),
        ))
        inbound = await asyncio.wait_for(ch.bus.consume_inbound(), timeout=1)
        saved = post_dir / "notice.pdf"
        ch._download_file_sync.assert_called_once_with("om_post_file", "file_test", "file")
        assert saved.read_bytes() == b"pdf content"
        assert inbound.media == [str(saved)]
        assert "Please read" in inbound.content
        assert str(saved) in inbound.content

    # Post folder and failed file reported without media
    ch_fail = _make_feishu_channel()
    ch_fail.input_buffer = InputBuffer(ch_fail.bus)
    ch_fail.input_policy.debounce_ms = 5000
    ch_fail._add_reaction = AsyncMock(return_value=None)
    ch_fail._download_file_sync = MagicMock(return_value=(None, None))
    fail_payload = {
        "content": [[{"tag": "text", "text": "Please read"}]],
        "files": [
            {"file_name": "project", "is_folder": True},
            {"file_key": "file_bad", "file_name": "broken.pdf", "is_folder": False},
        ],
    }
    await ch_fail._on_message(_make_feishu_event(
        message_id="om_post_failure", msg_type="post", content=json.dumps(fail_payload),
    ))
    fail_inbound = ch_fail.bus.inbound.get_nowait()
    ch_fail._download_file_sync.assert_called_once_with("om_post_failure", "file_bad", "file")
    assert fail_inbound.media == []
    assert "project" in fail_inbound.content
    assert "zip" in fail_inbound.content
    assert "download failed" in fail_inbound.content

    # Audio publishes downloaded path and transcription
    ch_audio = _make_feishu_channel()
    ch_audio._processed_message_ids.clear()
    captured = []

    async def capture(msg):
        captured.append(msg)

    ch_audio.bus.publish_inbound = capture
    ch_audio._download_and_save_media = AsyncMock(
        return_value=(r"C:\\Users\\dodre\\.nanobot\\media\\feishu\\voice.ogg", "[audio: voice.ogg]")
    )
    ch_audio.transcribe_audio = AsyncMock(return_value="hello from voice")
    ch_audio._add_reaction = AsyncMock(return_value=None)
    await ch_audio._on_message(_make_feishu_event(
        msg_type="audio",
        content='{"file_key": "audio_key", "duration": 1000}',
        message_id="om_audio",
    ))
    ch_audio._download_and_save_media.assert_awaited_once_with(
        "audio", {"file_key": "audio_key", "duration": 1000}, "om_audio"
    )
    ch_audio.transcribe_audio.assert_awaited_once_with(r"C:\\Users\\dodre\\.nanobot\\media\\feishu\\voice.ogg")
    assert len(captured) == 1
    assert captured[0].media == [r"C:\\Users\\dodre\\.nanobot\\media\\feishu\\voice.ogg"]
    assert captured[0].content == "[transcription: hello from voice]"

    # _download_and_save_media returns absolute path in content
    media_dir = tmp_path / "audio"
    media_dir.mkdir()
    with monkeypatch.context() as mp:
        ch_dl = _make_feishu_channel()
        mp.setattr(feishu, "get_media_dir", lambda _channel: media_dir)
        ch_dl._download_file_sync = MagicMock(return_value=(b"voice-bytes", None))
        file_path, content_text = await ch_dl._download_and_save_media(
            "audio", {"file_key": "voice_key"}, "om_audio"
        )
        assert file_path == str(media_dir / "voice_key.ogg")
        assert (media_dir / "voice_key.ogg").read_bytes() == b"voice-bytes"
        assert content_text == f"[audio: {file_path}]"


@pytest.mark.asyncio
async def test_session_key_scoping_and_topic_isolation() -> None:
    def _spy_channel(*, topic_isolation: bool = True, name: str | None = None):
        channel = _make_feishu_channel(group_policy="open", topic_isolation=topic_isolation)
        if name is not None:
            channel.name = name
        bus_spy = []
        original_publish = channel.bus.publish_inbound

        async def capture(msg):
            bus_spy.append(msg)
            await original_publish(msg)

        channel.bus.publish_inbound = capture
        channel._download_and_save_media = AsyncMock(return_value=(None, ""))
        channel.transcribe_audio = AsyncMock(return_value="")
        channel._add_reaction = AsyncMock(return_value=None)
        return channel, bus_spy

    # Topic isolation True: group with root_id, group without root_id, and p2p
    ch_iso, spy_iso = _spy_channel(topic_isolation=True)
    await ch_iso._on_message(_make_feishu_event(
        chat_type="group", content='{"text": "hello"}', root_id="om_root123", message_id="om_child456",
    ))
    await ch_iso._on_message(_make_feishu_event(
        chat_type="group", content='{"text": "another"}', root_id=None, message_id="om_001",
    ))
    await ch_iso._on_message(_make_feishu_event(
        chat_type="p2p", content='{"text": "private"}', root_id=None, message_id="om_p2p",
    ))
    assert len(spy_iso) == 3
    assert spy_iso[0].session_key == "feishu:oc_abc:om_root123"
    assert spy_iso[0].session_key_override == "feishu:oc_abc:om_root123"
    assert spy_iso[1].session_key == "feishu:oc_abc:om_001"
    assert spy_iso[1].session_key_override == "feishu:oc_abc:om_001"
    assert spy_iso[2].session_key_override is None

    # Named instance uses runtime channel namespace
    ch_named, spy_named = _spy_channel(topic_isolation=True, name="feishu.product")
    await ch_named._on_message(_make_feishu_event(
        chat_type="group", content='{"text": "hello"}', root_id="om_root123", message_id="om_child456",
    ))
    assert len(spy_named) == 1
    assert spy_named[0].channel == "feishu.product"
    assert spy_named[0].session_key == "feishu.product:oc_abc:om_root123"

    # Topic isolation False: group messages share group-scoped key, p2p has no override
    ch_group, spy_group = _spy_channel(topic_isolation=False)
    await ch_group._on_message(_make_feishu_event(
        chat_type="group", content='{"text": "hello"}', root_id="om_root123", message_id="om_child456",
    ))
    await ch_group._on_message(_make_feishu_event(
        chat_type="group", content='{"text": "another"}', root_id=None, message_id="om_001",
    ))
    await ch_group._on_message(_make_feishu_event(
        chat_type="p2p", content='{"text": "private"}', root_id=None, message_id="om_private",
    ))
    assert len(spy_group) == 3
    assert spy_group[0].session_key_override == "feishu:oc_abc"
    assert spy_group[1].session_key_override == "feishu:oc_abc"
    assert spy_group[2].session_key_override is None


def test_reaction_and_background_task_callbacks_and_stopped_sync() -> None:
    channel = _make_feishu_channel()
    loop = asyncio.new_event_loop()
    try:
        # Reaction added stores id and skips None
        task_ok = loop.create_task(asyncio.sleep(0, result="reaction_abc"))
        loop.run_until_complete(task_ok)
        channel._on_reaction_added("om_001", task_ok)
        assert channel._reaction_ids["om_001"] == "reaction_abc"

        task_none = loop.create_task(asyncio.sleep(0, result=None))
        loop.run_until_complete(task_none)
        channel._on_reaction_added("om_002", task_none)
        assert "om_002" not in channel._reaction_ids

        # Background task done removes from set even on failure
        async def _fail():
            raise RuntimeError("test failure")

        bg_task = loop.create_task(_fail())
        channel._background_tasks.add(bg_task)
        try:
            loop.run_until_complete(bg_task)
        except RuntimeError:
            pass
        channel._on_background_task_done(bg_task)
        assert bg_task not in channel._background_tasks
    finally:
        loop.close()

    # Sync handler ignores events after channel stops
    channel._running = False
    channel._loop = MagicMock()
    channel._loop.is_running.return_value = True
    with patch("asyncio.run_coroutine_threadsafe") as schedule:
        channel._on_message_sync(_make_feishu_event())
    schedule.assert_not_called()


@pytest.mark.asyncio
async def test_on_message_stopped_and_unauthorized_guards() -> None:
    # Stopped channel ignores events
    ch_stopped = _make_feishu_channel(group_policy="open")
    ch_stopped._running = False
    ch_stopped._add_reaction = AsyncMock()
    ch_stopped._handle_message = AsyncMock()
    await ch_stopped._on_message(_make_feishu_event())
    ch_stopped._add_reaction.assert_not_awaited()
    ch_stopped._handle_message.assert_not_awaited()

    # Unauthorized DM invokes _handle_message (for pairing) without side effects;
    # unauthorized group is ignored completely before side effects
    for chat_type, expect_handle_called in (("p2p", True), ("group", False)):
        ch = _make_feishu_channel(group_policy="open")
        ch.config.allow_from = ["ou_allowed"]
        ch._add_reaction = AsyncMock()
        ch._download_and_save_media = AsyncMock(return_value=("/tmp/audio.ogg", "[audio]"))
        ch.transcribe_audio = AsyncMock(return_value="transcript")
        ch._handle_message = AsyncMock()
        await ch._on_message(_make_feishu_event(
            chat_type=chat_type,
            msg_type="audio",
            content='{"file_key": "file_1"}',
            sender_open_id="ou_blocked",
        ))
        ch._add_reaction.assert_not_awaited()
        ch._download_and_save_media.assert_not_awaited()
        ch.transcribe_audio.assert_not_awaited()
        if expect_handle_called:
            ch._handle_message.assert_awaited_once()
        else:
            ch._handle_message.assert_not_awaited()
