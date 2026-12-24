# ruff: noqa: E402

import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

pytest.importorskip("lark_oapi")

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent, outbound_message_for_event
from nanobot.bus.queue import MessageBus
from nanobot.channels.feishu.runtime import FeishuChannel, FeishuConfig, _FeishuStreamBuf
from nanobot.channels.manager import ChannelManager
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults


def _make_channel(streaming: bool = True, reply_to_message: bool = False) -> FeishuChannel:
    config = FeishuConfig(
        enabled=True,
        app_id="cli_test",
        app_secret="secret",
        allow_from=["*"],
        streaming=streaming,
        reply_to_message=reply_to_message,
    )
    ch = FeishuChannel(config, MessageBus())
    ch._client = MagicMock()
    ch._loop = None
    return ch


def _mock_create_card_response(card_id: str = "card_stream_001"):
    resp = MagicMock()
    resp.success.return_value = True
    resp.data = SimpleNamespace(card_id=card_id)
    return resp


def _mock_send_response(message_id: str = "om_stream_001"):
    resp = MagicMock()
    resp.success.return_value = True
    resp.data = SimpleNamespace(message_id=message_id)
    return resp


def _mock_content_response(success: bool = True):
    resp = MagicMock()
    resp.success.return_value = success
    resp.code = 0 if success else 99999
    resp.msg = "ok" if success else "error"
    return resp


def _mock_failure_response(*, with_log_id: bool = False):
    resp = MagicMock()
    resp.success.return_value = False
    resp.code = 99999
    resp.msg = "error"
    if with_log_id:
        resp.get_log_id.return_value = "log1"
    return resp


class TestFeishuStreamingConfig:
    def test_streaming_config_and_capability(self):
        assert FeishuConfig().streaming is True
        assert _make_channel(streaming=True).supports_streaming is True
        assert _make_channel(streaming=False).supports_streaming is False


class TestCreateStreamingCard:
    def test_create_streaming_card_outcomes(self):
        ch = _make_channel()
        ch._client.cardkit.v1.card.create.return_value = _mock_create_card_response("card_123")
        ch._client.im.v1.message.create.return_value = _mock_send_response()
        assert ch._create_streaming_card_sync("chat_id", "oc_chat1") == "card_123"
        ch._client.cardkit.v1.card.create.assert_called_once()
        ch._client.im.v1.message.create.assert_called_once()

        ch = _make_channel()
        ch._client.cardkit.v1.card.create.return_value = _mock_failure_response()
        assert ch._create_streaming_card_sync("chat_id", "oc_chat1") is None

        ch = _make_channel()
        ch._client.cardkit.v1.card.create.side_effect = RuntimeError("network")
        assert ch._create_streaming_card_sync("chat_id", "oc_chat1") is None

        ch = _make_channel()
        ch._client.cardkit.v1.card.create.return_value = _mock_create_card_response("card_123")
        ch._client.im.v1.message.create.return_value = _mock_failure_response(with_log_id=True)
        assert ch._create_streaming_card_sync("chat_id", "oc_chat1") is None


class TestStreamingCardUpdates:
    def test_close_streaming_mode_outcomes(self):
        for outcome, expected in (
            (_mock_content_response(True), True),
            (_mock_content_response(False), False),
            (RuntimeError("err"), False),
        ):
            ch = _make_channel()
            if isinstance(outcome, Exception):
                ch._client.cardkit.v1.card.settings.side_effect = outcome
            else:
                ch._client.cardkit.v1.card.settings.return_value = outcome
            assert ch._close_streaming_mode_sync("card_1", 10) is expected

    def test_stream_update_text_and_reopen_retry(self):
        for outcome, expected in (
            (_mock_content_response(True), True),
            (_mock_content_response(False), False),
            (RuntimeError("err"), False),
        ):
            ch = _make_channel()
            if isinstance(outcome, Exception):
                ch._client.cardkit.v1.card_element.content.side_effect = outcome
            else:
                ch._client.cardkit.v1.card_element.content.return_value = outcome
            assert ch._stream_update_text_sync("card_1", "hello", 1) is expected

        ch = _make_channel()
        ch._client.cardkit.v1.card_element.content.side_effect = [
            _mock_content_response(False),
            _mock_content_response(True),
        ]
        ch._client.cardkit.v1.card.settings.return_value = _mock_content_response(True)

        assert ch._stream_update_text_with_reopen_sync("card_1", "hello", 4) == (True, 6)
        assert ch._client.cardkit.v1.card_element.content.call_count == 2
        settings_call = ch._client.cardkit.v1.card.settings.call_args[0][0]
        assert settings_call.body.sequence == 5
        assert '"streaming_mode": true' in settings_call.body.settings


class TestSendDelta:
    @pytest.mark.asyncio
    async def test_first_delta_creation_and_blank_card_cleanup(self):
        ch = _make_channel()
        ch._client.cardkit.v1.card.create.return_value = _mock_create_card_response("card_new")
        ch._client.im.v1.message.create.return_value = _mock_send_response("om_new")
        ch._client.cardkit.v1.card_element.content.return_value = _mock_content_response()

        await ch.send_delta("oc_chat1", "Hello ")

        assert "oc_chat1" in ch._stream_bufs
        buf = ch._stream_bufs["oc_chat1"]
        assert buf.text == "Hello "
        assert buf.card_id == "card_new"
        assert buf.sequence == 1
        ch._client.cardkit.v1.card.create.assert_called_once()
        ch._client.im.v1.message.create.assert_called_once()
        ch._client.cardkit.v1.card_element.content.assert_called_once()

        ch = _make_channel()
        ch._client.cardkit.v1.card.create.return_value = _mock_create_card_response("card_new")
        ch._client.im.v1.message.create.return_value = _mock_send_response("om_new")
        ch._client.cardkit.v1.card_element.content.return_value = _mock_content_response(False)
        ch._client.cardkit.v1.card.settings.return_value = _mock_content_response(True)

        await ch.send_delta("oc_chat1", "Hello ")

        buf = ch._stream_bufs["oc_chat1"]
        assert buf.text == "Hello "
        assert buf.card_id is None
        assert ch._client.cardkit.v1.card_element.content.call_count == 2
        assert ch._client.cardkit.v1.card.settings.call_count == 2
        close_call = ch._client.cardkit.v1.card.settings.call_args_list[-1][0][0]
        assert '"streaming_mode": false' in close_call.body.settings

    @pytest.mark.asyncio
    async def test_first_delta_group_reply_and_topic_routing(self):
        cases = [
            (
                False,
                {"message_id": "om_001", "chat_type": "group"},
                "create",
                None,
            ),
            (
                False,
                {"message_id": "om_001", "chat_type": "group", "thread_id": "ot_001"},
                "reply",
                False,
            ),
            (
                True,
                {"message_id": "om_001", "chat_type": "group"},
                "reply",
                True,
            ),
        ]
        for reply_to_message, metadata, expected_api, expected_in_thread in cases:
            ch = _make_channel(reply_to_message=reply_to_message)
            ch._client.cardkit.v1.card.create.return_value = _mock_create_card_response("card_new")
            ch._client.im.v1.message.create.return_value = _mock_send_response("om_new")
            reply_resp = MagicMock()
            reply_resp.success.return_value = True
            ch._client.im.v1.message.reply.return_value = reply_resp
            ch._client.cardkit.v1.card_element.content.return_value = _mock_content_response()

            await ch.send_delta("oc_chat1", "Hello ", metadata=metadata)

            if expected_api == "create":
                ch._client.im.v1.message.create.assert_called_once()
                ch._client.im.v1.message.reply.assert_not_called()
            else:
                ch._client.im.v1.message.reply.assert_called_once()
                ch._client.im.v1.message.create.assert_not_called()
                request = ch._client.im.v1.message.reply.call_args[0][0]
                if expected_in_thread:
                    assert request.request_body.reply_in_thread is True
                else:
                    assert request.request_body.reply_in_thread is not True

    @pytest.mark.asyncio
    async def test_delta_throttling_sequence_and_noop_guards(self):
        ch = _make_channel()
        buf = _FeishuStreamBuf(
            text="Hello ", card_id="card_1", sequence=1, last_edit=time.monotonic(),
        )
        ch._stream_bufs["oc_chat1"] = buf
        await ch.send_delta("oc_chat1", "world")
        assert buf.text == "Hello world"
        ch._client.cardkit.v1.card_element.content.assert_not_called()

        ch = _make_channel()
        buf = _FeishuStreamBuf(
            text="Hello ", card_id="card_1", sequence=1, last_edit=time.monotonic() - 1.0,
        )
        ch._stream_bufs["oc_chat1"] = buf
        ch._client.cardkit.v1.card_element.content.return_value = _mock_content_response()
        await ch.send_delta("oc_chat1", "world")
        assert buf.text == "Hello world"
        assert buf.sequence == 2
        ch._client.cardkit.v1.card_element.content.assert_called_once()

        ch = _make_channel()
        buf = _FeishuStreamBuf(text="a", card_id="card_1", sequence=5, last_edit=0.0)
        ch._stream_bufs["oc_chat1"] = buf
        ch._client.cardkit.v1.card_element.content.return_value = _mock_content_response()
        await ch.send_delta("oc_chat1", "b")
        assert buf.sequence == 6
        buf.last_edit = 0.0
        await ch.send_delta("oc_chat1", "c")
        assert buf.sequence == 7

        ch = _make_channel()
        await ch.send_delta("oc_chat1", "", stream_end=True)
        ch._client.cardkit.v1.card_element.content.assert_not_called()

        ch = _make_channel()
        await ch.send_delta("oc_chat1", "   ")
        assert "oc_chat1" in ch._stream_bufs
        ch._client.cardkit.v1.card.create.assert_not_called()

        ch = _make_channel()
        ch._client = None
        await ch.send_delta("oc_chat1", "text")
        assert "oc_chat1" not in ch._stream_bufs

    @pytest.mark.asyncio
    async def test_stream_end_final_update_reopen_fallback_and_merge_next(self):
        ch = _make_channel()
        ch._stream_bufs["oc_chat1"] = _FeishuStreamBuf(
            text="Final content", card_id="card_1", sequence=3, last_edit=0.0,
        )
        ch._client.cardkit.v1.card_element.content.return_value = _mock_content_response()
        ch._client.cardkit.v1.card.settings.return_value = _mock_content_response()
        await ch.send_delta("oc_chat1", "", stream_end=True)
        assert "oc_chat1" not in ch._stream_bufs
        ch._client.cardkit.v1.card_element.content.assert_called_once()
        ch._client.cardkit.v1.card.settings.assert_called_once()
        settings_call = ch._client.cardkit.v1.card.settings.call_args[0][0]
        assert settings_call.body.sequence == 5

        ch = _make_channel()
        ch._stream_bufs["oc_chat1"] = _FeishuStreamBuf(
            text="first-", card_id="card_1", sequence=3, last_edit=time.monotonic(),
        )
        await ch.send_delta("oc_chat1", "boundary", stream_end=True, merge_next=True)
        assert ch._stream_bufs["oc_chat1"].text == "first-boundary"
        ch._client.cardkit.v1.card_element.content.assert_not_called()
        ch._client.cardkit.v1.card.settings.assert_not_called()

        ch = _make_channel()
        ch._stream_bufs["oc_chat1"] = _FeishuStreamBuf(
            text="Recovered content", card_id="card_1", sequence=3, last_edit=0.0,
        )
        ch._client.cardkit.v1.card_element.content.side_effect = [
            _mock_content_response(False),
            _mock_content_response(True),
        ]
        ch._client.cardkit.v1.card.settings.return_value = _mock_content_response(True)
        await ch.send_delta("oc_chat1", "", stream_end=True)
        assert "oc_chat1" not in ch._stream_bufs
        assert ch._client.cardkit.v1.card_element.content.call_count == 2
        assert ch._client.cardkit.v1.card.settings.call_count == 2
        ch._client.im.v1.message.create.assert_not_called()

        ch = _make_channel()
        ch._stream_bufs["oc_chat1"] = _FeishuStreamBuf(
            text="Lost content", card_id="card_1", sequence=3, last_edit=0.0,
        )
        ch._client.cardkit.v1.card_element.content.return_value = _mock_content_response(False)
        ch._client.im.v1.message.create.return_value = _mock_send_response("om_fb")
        await ch.send_delta("oc_chat1", "", stream_end=True)
        assert "oc_chat1" not in ch._stream_bufs
        assert ch._client.cardkit.v1.card.settings.call_count == 2
        ch._client.im.v1.message.create.assert_called_once()

    @pytest.mark.asyncio
    async def test_stream_end_fallback_without_card_id_and_group_routing(self):
        ch = _make_channel()
        ch._stream_bufs["oc_chat1"] = _FeishuStreamBuf(
            text="Fallback content", card_id=None, sequence=0, last_edit=0.0,
        )
        ch._client.im.v1.message.create.return_value = _mock_send_response("om_fb")
        await ch.send_delta("oc_chat1", "", stream_end=True)
        assert "oc_chat1" not in ch._stream_bufs
        ch._client.cardkit.v1.card_element.content.assert_not_called()
        ch._client.im.v1.message.create.assert_called_once()

        cases = [
            (
                False,
                {"message_id": "om_001", "chat_type": "group"},
                "create",
                None,
            ),
            (
                False,
                {"message_id": "om_001", "chat_type": "group", "thread_id": "ot_001"},
                "reply",
                False,
            ),
            (
                True,
                {"message_id": "om_001", "chat_type": "group"},
                "reply",
                True,
            ),
        ]
        for reply_to_message, metadata, expected_api, expected_in_thread in cases:
            ch = _make_channel(reply_to_message=reply_to_message)
            ch._stream_bufs["om_001"] = _FeishuStreamBuf(
                text="Fallback content", card_id=None, sequence=0, last_edit=0.0,
            )
            ch._client.im.v1.message.create.return_value = _mock_send_response("om_fb")
            reply_resp = MagicMock()
            reply_resp.success.return_value = True
            ch._client.im.v1.message.reply.return_value = reply_resp

            await ch.send_delta("oc_chat1", "", metadata=metadata, stream_end=True)

            if expected_api == "create":
                ch._client.im.v1.message.create.assert_called_once()
                ch._client.im.v1.message.reply.assert_not_called()
            else:
                ch._client.im.v1.message.reply.assert_called_once()
                ch._client.im.v1.message.create.assert_not_called()
                request = ch._client.im.v1.message.reply.call_args[0][0]
                if expected_in_thread:
                    assert request.request_body.reply_in_thread is True
                else:
                    assert request.request_body.reply_in_thread is not True


class TestToolHintInlineStreaming:
    @pytest.mark.asyncio
    async def test_tool_hint_inlining_chaining_stream_end_and_empty_noop(self):
        ch = _make_channel()
        ch._stream_bufs["oc_chat1"] = _FeishuStreamBuf(
            text="Partial answer", card_id="card_1", sequence=2, last_edit=0.0,
        )
        ch._client.cardkit.v1.card_element.content.return_value = _mock_content_response()
        msg = OutboundMessage(
            channel="feishu",
            chat_id="oc_chat1",
            content='web_fetch("https://example.com")',
            event=ProgressEvent(content='web_fetch("https://example.com")', tool_hint=True),
        )
        await ch.send(msg)
        buf = ch._stream_bufs["oc_chat1"]
        assert '🔧 web_fetch("https://example.com")' in buf.text
        assert buf.sequence == 3
        ch._client.cardkit.v1.card_element.content.assert_called_once()
        ch._client.im.v1.message.create.assert_not_called()

        ch = _make_channel()
        ch._stream_bufs["oc_chat1"] = _FeishuStreamBuf(
            text='Partial answer\n\n🔧 web_fetch("url")\n\n',
            card_id="card_1",
            sequence=3,
            last_edit=0.0,
        )
        ch._client.cardkit.v1.card_element.content.return_value = _mock_content_response()
        await ch.send_delta("oc_chat1", " continued")
        buf = ch._stream_bufs["oc_chat1"]
        assert "Partial answer" in buf.text
        assert "🔧 web_fetch" in buf.text
        assert buf.text.endswith(" continued")

        ch = _make_channel()
        ch._stream_bufs["oc_chat1"] = _FeishuStreamBuf(
            text="Partial answer", card_id="card_1", sequence=2, last_edit=0.0,
        )
        ch._client.cardkit.v1.card_element.content.return_value = _mock_content_response()
        for cmd in ("$ cd /project", "$ git status"):
            await ch.send(
                OutboundMessage(
                    channel="feishu",
                    chat_id="oc_chat1",
                    content=cmd,
                    event=ProgressEvent(content=cmd, tool_hint=True),
                )
            )
        buf = ch._stream_bufs["oc_chat1"]
        assert buf.text.startswith("Partial answer")
        assert "🔧 $ cd /project" in buf.text
        assert "🔧 $ git status" in buf.text

        ch = _make_channel()
        ch._stream_bufs["oc_chat1"] = _FeishuStreamBuf(
            text='Final content\n\n🔧 web_fetch("url")\n\n',
            card_id="card_1",
            sequence=3,
            last_edit=0.0,
        )
        ch._client.cardkit.v1.card_element.content.return_value = _mock_content_response()
        ch._client.cardkit.v1.card.settings.return_value = _mock_content_response()
        await ch.send_delta("oc_chat1", "", stream_end=True)
        assert "oc_chat1" not in ch._stream_bufs
        update_call = ch._client.cardkit.v1.card_element.content.call_args[0][0]
        assert "🔧" in update_call.body.content

        ch = _make_channel()
        ch._stream_bufs["oc_chat1"] = _FeishuStreamBuf(
            text="Partial answer", card_id="card_1", sequence=2, last_edit=0.0,
        )
        for content in ("", "   ", "\t\n"):
            await ch.send(
                OutboundMessage(
                    channel="feishu",
                    chat_id="oc_chat1",
                    content=content,
                    event=ProgressEvent(content=content, tool_hint=True),
                )
            )
        buf = ch._stream_bufs["oc_chat1"]
        assert buf.text == "Partial answer"
        assert buf.sequence == 2
        ch._client.cardkit.v1.card_element.content.assert_not_called()

    @pytest.mark.asyncio
    async def test_tool_hint_fallback_and_group_topic_routing(self):
        ch = _make_channel()
        ch._client.im.v1.message.create.return_value = _mock_send_response("om_hint")
        await ch.send(
            OutboundMessage(
                channel="feishu",
                chat_id="oc_chat1",
                content='read_file("path")',
                event=ProgressEvent(content='read_file("path")', tool_hint=True),
            )
        )
        assert "oc_chat1" not in ch._stream_bufs
        ch._client.im.v1.message.create.assert_called_once()

        ch = _make_channel(reply_to_message=False)
        ch._client.im.v1.message.create.return_value = _mock_send_response("om_hint")
        await ch.send(
            OutboundMessage(
                channel="feishu",
                chat_id="oc_chat1",
                content='read_file("path")',
                event=ProgressEvent(content='read_file("path")', tool_hint=True),
                metadata={"message_id": "om_001", "chat_type": "group"},
            )
        )
        ch._client.im.v1.message.create.assert_called_once()
        ch._client.im.v1.message.reply.assert_not_called()

        ch = _make_channel(reply_to_message=False)
        ch.bind_settings(SettingsStore.from_defaults(AgentDefaults(tool_hint_max_length=20)))
        reply_resp = MagicMock()
        reply_resp.success.return_value = True
        ch._client.im.v1.message.reply.return_value = reply_resp
        msg = outbound_message_for_event(
            channel="feishu",
            chat_id="oc_chat1",
            event=ProgressEvent(
                tool_hint=True,
                tool_events=[
                    {
                        "phase": "start",
                        "call_id": "call-1",
                        "name": "web_search",
                        "arguments": {"query": "abcdefghijklmnopqrstuvwxyz"},
                    }
                ],
            ),
            metadata={
                "message_id": "om_001",
                "chat_type": "group",
                "thread_id": "ot_001",
            },
        )
        await ChannelManager._send_once(ch, ch.prepare_tool_events(msg))
        ch._client.im.v1.message.reply.assert_called_once()
        ch._client.im.v1.message.create.assert_not_called()
        request = ch._client.im.v1.message.reply.call_args[0][0]
        assert request.message_id == "om_001"
        assert request.request_body.reply_in_thread is not True
        assert request.request_body.msg_type == "interactive"
        card = json.loads(request.request_body.content)
        assert card["elements"][0]["content"] == '🔧 search "abcdefghijklmnopqrs…"'
        assert msg.content == ""
        assert msg.event.content == ""

        ch = _make_channel(reply_to_message=True)
        reply_resp = MagicMock()
        reply_resp.success.return_value = True
        ch._client.im.v1.message.reply.return_value = reply_resp
        await ch.send(
            OutboundMessage(
                channel="feishu",
                chat_id="oc_chat1",
                content='read_file("path")',
                event=ProgressEvent(content='read_file("path")', tool_hint=True),
                metadata={"message_id": "om_001", "chat_type": "group"},
            )
        )
        ch._client.im.v1.message.reply.assert_called_once()
        ch._client.im.v1.message.create.assert_not_called()
        request = ch._client.im.v1.message.reply.call_args[0][0]
        assert request.request_body.reply_in_thread is True


class TestSendMessageReturnsId:
    def test_send_message_returns_id_or_none(self):
        ch = _make_channel()
        ch._client.im.v1.message.create.return_value = _mock_send_response("om_abc")
        assert ch._send_message_sync("chat_id", "oc_chat1", "text", '{"text":"hi"}') == "om_abc"

        ch = _make_channel()
        ch._client.im.v1.message.create.return_value = _mock_failure_response(with_log_id=True)
        assert ch._send_message_sync("chat_id", "oc_chat1", "text", '{"text":"hi"}') is None


@pytest.fixture
def mock_feishu_channel():
    config = MagicMock()
    config.app_id = "test_app_id"
    config.app_secret = "test_app_secret"
    config.encrypt_key = None
    config.verification_token = None
    config.tool_hint_prefix = "\U0001f527"
    bus = MagicMock()
    channel = FeishuChannel(config, bus)
    channel._client = MagicMock()
    return channel


def _get_tool_hint_card(mock_send):
    call_args = mock_send.call_args[0]
    _, _, msg_type, content = call_args
    assert msg_type == "interactive"
    return json.loads(content)


@pytest.mark.asyncio
async def test_tool_hint_sends_interactive_card(mock_feishu_channel):
    msg = OutboundMessage(
        channel="feishu",
        chat_id="oc_123456",
        content='web_search("test query")',
        event=ProgressEvent(tool_hint=True),
    )

    with patch.object(mock_feishu_channel, "_send_message_sync") as mock_send:
        await mock_feishu_channel.send(msg)

        assert mock_send.call_count == 1
        card = _get_tool_hint_card(mock_send)
        assert card["config"]["wide_screen_mode"] is True
        md = card["elements"][0]["content"]
        assert "\U0001f527" in md
        assert "web_search" in md


@pytest.mark.asyncio
async def test_tool_hint_empty_content_does_not_send(mock_feishu_channel):
    msg = OutboundMessage(
        channel="feishu",
        chat_id="oc_123456",
        content="   ",
        event=ProgressEvent(tool_hint=True),
    )

    with patch.object(mock_feishu_channel, "_send_message_sync") as mock_send:
        await mock_feishu_channel.send(msg)
        mock_send.assert_not_called()


@pytest.mark.asyncio
async def test_tool_hint_without_metadata_sends_as_normal(mock_feishu_channel):
    msg = OutboundMessage(
        channel="feishu",
        chat_id="oc_123456",
        content="Hello, world!",
        metadata={},
    )

    with patch.object(mock_feishu_channel, "_send_message_sync") as mock_send:
        await mock_feishu_channel.send(msg)

        assert mock_send.call_count == 1
        call_args = mock_send.call_args[0]
        _, _, msg_type, content = call_args
        assert msg_type == "text"
        assert json.loads(content) == {"text": "Hello, world!"}


@pytest.mark.asyncio
async def test_tool_hint_multiple_tools_in_one_message(mock_feishu_channel):
    msg = OutboundMessage(
        channel="feishu",
        chat_id="oc_123456",
        content='web_search("query"), read_file("/path/to/file")',
        event=ProgressEvent(tool_hint=True),
    )

    with patch.object(mock_feishu_channel, "_send_message_sync") as mock_send:
        await mock_feishu_channel.send(msg)

        card = _get_tool_hint_card(mock_send)
        md = card["elements"][0]["content"]
        assert "web_search" in md
        assert "read_file" in md
        assert "\U0001f527" in md


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content, first_hint, second_hint",
    [
        pytest.param(
            'read src/main.py, grep "TODO"',
            "read src/main.py",
            'grep "TODO"',
            id="new_format_basic",
        ),
        pytest.param(
            'grep "hello, world", $ echo test',
            'grep "hello, world"',
            "$ echo test",
            id="new_format_with_comma_in_quotes",
        ),
        pytest.param(
            'read path × 3, grep "pattern"',
            "× 3",
            'grep "pattern"',
            id="new_format_with_folding",
        ),
        pytest.param(
            'web_search("foo, bar"), read_file("/path/to/file")',
            'web_search("foo, bar")',
            'read_file("/path/to/file")',
            id="keeps_commas_inside_arguments",
        ),
    ],
)
async def test_tool_hint_preserves_arguments(mock_feishu_channel, content, first_hint, second_hint):
    msg = OutboundMessage(
        channel="feishu",
        chat_id="oc_123456",
        content=content,
        event=ProgressEvent(tool_hint=True),
    )

    with patch.object(mock_feishu_channel, "_send_message_sync") as mock_send:
        await mock_feishu_channel.send(msg)

        card = _get_tool_hint_card(mock_send)
        md = card["elements"][0]["content"]
        assert first_hint in md
        assert second_hint in md


@pytest.mark.asyncio
async def test_tool_hint_new_format_mcp(mock_feishu_channel):
    msg = OutboundMessage(
        channel="feishu",
        chat_id="oc_123456",
        content='4_5v::analyze_image("photo.jpg")',
        event=ProgressEvent(tool_hint=True),
    )

    with patch.object(mock_feishu_channel, "_send_message_sync") as mock_send:
        await mock_feishu_channel.send(msg)

        card = _get_tool_hint_card(mock_send)
        md = card["elements"][0]["content"]
        assert "4_5v::analyze_image" in md


def _mock_reaction_create_response(reaction_id: str = "reaction_001", success: bool = True):
    resp = MagicMock()
    resp.success.return_value = success
    resp.code = 0 if success else 99999
    resp.msg = "ok" if success else "error"
    if success:
        resp.data = SimpleNamespace(reaction_id=reaction_id)
    else:
        resp.data = None
    return resp


class TestReactionOperations:
    def test_add_reaction_sync_outcomes(self):
        ch = _make_channel()
        ch._client.im.v1.message_reaction.create.return_value = _mock_reaction_create_response("rx_42")
        assert ch._add_reaction_sync("om_001", "THUMBSUP") == "rx_42"

        ch = _make_channel()
        ch._client.im.v1.message_reaction.create.return_value = _mock_reaction_create_response(success=False)
        assert ch._add_reaction_sync("om_001", "THUMBSUP") is None

        ch = _make_channel()
        resp = MagicMock()
        resp.success.return_value = True
        resp.data = None
        ch._client.im.v1.message_reaction.create.return_value = resp
        assert ch._add_reaction_sync("om_001", "THUMBSUP") is None

        ch = _make_channel()
        ch._client.im.v1.message_reaction.create.side_effect = RuntimeError("network error")
        assert ch._add_reaction_sync("om_001", "THUMBSUP") is None

    @pytest.mark.asyncio
    async def test_add_reaction_async_outcomes(self):
        ch = _make_channel()
        ch._add_reaction_sync = MagicMock(return_value="rx_99")
        assert await ch._add_reaction("om_001", "EYES") == "rx_99"

        ch = _make_channel()
        ch._client = None
        assert await ch._add_reaction("om_001", "THUMBSUP") is None

    def test_remove_reaction_sync_outcomes(self):
        ch = _make_channel()
        resp = MagicMock()
        resp.success.return_value = True
        ch._client.im.v1.message_reaction.delete.return_value = resp
        ch._remove_reaction_sync("om_001", "rx_42")
        ch._client.im.v1.message_reaction.delete.assert_called_once()

        ch = _make_channel()
        resp = MagicMock()
        resp.success.return_value = False
        resp.code = 99999
        resp.msg = "not found"
        ch._client.im.v1.message_reaction.delete.return_value = resp
        ch._remove_reaction_sync("om_001", "rx_42")
        ch._client.im.v1.message_reaction.delete.assert_called_once()

        ch = _make_channel()
        ch._client.im.v1.message_reaction.delete.side_effect = RuntimeError("network error")
        ch._remove_reaction_sync("om_001", "rx_42")
        ch._client.im.v1.message_reaction.delete.assert_called_once()

    @pytest.mark.asyncio
    async def test_remove_reaction_async_outcomes(self):
        ch = _make_channel()
        ch._remove_reaction_sync = MagicMock()
        await ch._remove_reaction("om_001", "rx_42")
        ch._remove_reaction_sync.assert_called_once_with("om_001", "rx_42")

        ch = _make_channel()
        ch._client = None
        ch._remove_reaction_sync = MagicMock()
        await ch._remove_reaction("om_001", "rx_42")
        ch._remove_reaction_sync.assert_not_called()


class TestStreamEndReactionCleanup:
    @pytest.mark.asyncio
    async def test_stream_buffers_and_non_final_delta_preserve_reactions(self):
        ch = _make_channel()
        ch._create_streaming_card_sync = MagicMock(return_value=None)
        await ch.send_delta("oc_chat1", "first", metadata={"message_id": "om_first"})
        await ch.send_delta("oc_chat1", "second", metadata={"message_id": "om_second"})
        assert ch._stream_bufs["om_first"].text == "first"
        assert ch._stream_bufs["om_second"].text == "second"
        assert "oc_chat1" not in ch._stream_bufs

        ch = _make_channel()
        ch._reaction_ids["om_001"] = "rx_42"
        ch._create_streaming_card_sync = MagicMock(return_value=None)
        ch._remove_reaction = AsyncMock()
        ch._add_reaction = AsyncMock()
        ch.config.done_emoji = "DONE"
        await ch.send_delta("oc_chat1", "more text", metadata={"message_id": "om_001"})
        ch._remove_reaction.assert_not_awaited()
        ch._add_reaction.assert_not_awaited()
        assert ch._reaction_ids == {"om_001": "rx_42"}
        assert ch._stream_bufs["om_001"].text == "more text"
        assert "oc_chat1" not in ch._stream_bufs

        ch = _make_channel()
        ch._reaction_ids["om_001"] = "rx_42"
        ch._remove_reaction = AsyncMock()
        await ch.send_delta("oc_chat1", "", stream_end=True)
        ch._remove_reaction.assert_not_awaited()
        assert ch._reaction_ids == {"om_001": "rx_42"}

        ch = _make_channel()
        ch._remove_reaction = AsyncMock()
        await ch.send_delta("oc_chat1", "", metadata={"message_id": "om_001"}, stream_end=True)
        ch._remove_reaction.assert_not_called()

    @pytest.mark.asyncio
    async def test_stream_end_and_resuming_reaction_lifecycle(self):
        ch = _make_channel()
        ch._reaction_ids.update({"om_001": "rx_42", "om_other": "rx_other"})
        ch._remove_reaction = AsyncMock()
        await ch.send_delta("oc_chat1", "", metadata={"message_id": "om_001"}, stream_end=True)
        ch._remove_reaction.assert_awaited_once_with("om_001", "rx_42")
        assert ch._reaction_ids == {"om_other": "rx_other"}

        ch = _make_channel()
        ch.config.done_emoji = "DONE"
        ch._reaction_ids.update({"om_001": "rx_42", "om_other": "rx_other"})
        ch._remove_reaction = AsyncMock()
        ch._add_reaction = AsyncMock()

        await ch.send_delta(
            "oc_chat1", "",
            metadata={"message_id": "om_001"},
            stream_end=True,
            resuming=True,
        )
        ch._remove_reaction.assert_not_called()
        ch._add_reaction.assert_not_called()
        assert ch._reaction_ids == {"om_001": "rx_42", "om_other": "rx_other"}

        await ch.send_delta(
            "oc_chat1", "",
            metadata={"message_id": "om_001"},
            stream_end=True,
            resuming=False,
        )
        ch._remove_reaction.assert_awaited_once_with("om_001", "rx_42")
        ch._add_reaction.assert_awaited_once_with("om_001", "DONE")
        assert ch._reaction_ids == {"om_other": "rx_other"}
