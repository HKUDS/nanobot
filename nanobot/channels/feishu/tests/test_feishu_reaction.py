# ruff: noqa: E402

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

pytest.importorskip("lark_oapi")

from nanobot.bus.queue import MessageBus
from nanobot.channels.feishu.runtime import FeishuChannel, FeishuConfig


def _make_channel() -> FeishuChannel:
    config = FeishuConfig(
        enabled=True,
        app_id="cli_test",
        app_secret="secret",
        allow_from=["*"],
    )
    ch = FeishuChannel(config, MessageBus())
    ch._client = MagicMock()
    ch._loop = None
    return ch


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
        # Returns reaction_id on success.
        ch = _make_channel()
        ch._client.im.v1.message_reaction.create.return_value = _mock_reaction_create_response("rx_42")
        assert ch._add_reaction_sync("om_001", "THUMBSUP") == "rx_42"

        # Returns None when response fails.
        ch = _make_channel()
        ch._client.im.v1.message_reaction.create.return_value = _mock_reaction_create_response(success=False)
        assert ch._add_reaction_sync("om_001", "THUMBSUP") is None

        # Returns None when response succeeds but data is None.
        ch = _make_channel()
        resp = MagicMock()
        resp.success.return_value = True
        resp.data = None
        ch._client.im.v1.message_reaction.create.return_value = resp
        assert ch._add_reaction_sync("om_001", "THUMBSUP") is None

        # Returns None on exception.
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
        # Calls delete on success.
        ch = _make_channel()
        resp = MagicMock()
        resp.success.return_value = True
        ch._client.im.v1.message_reaction.delete.return_value = resp
        ch._remove_reaction_sync("om_001", "rx_42")
        ch._client.im.v1.message_reaction.delete.assert_called_once()

        # Handles API failure gracefully.
        ch = _make_channel()
        resp = MagicMock()
        resp.success.return_value = False
        resp.code = 99999
        resp.msg = "not found"
        ch._client.im.v1.message_reaction.delete.return_value = resp
        ch._remove_reaction_sync("om_001", "rx_42")
        ch._client.im.v1.message_reaction.delete.assert_called_once()

        # Handles exception gracefully.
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
        # Stream buffers are scoped by message_id rather than chat_id.
        ch = _make_channel()
        ch._create_streaming_card_sync = MagicMock(return_value=None)
        await ch.send_delta("oc_chat1", "first", metadata={"message_id": "om_first"})
        await ch.send_delta("oc_chat1", "second", metadata={"message_id": "om_second"})
        assert ch._stream_bufs["om_first"].text == "first"
        assert ch._stream_bufs["om_second"].text == "second"
        assert "oc_chat1" not in ch._stream_bufs

        # Non-final delta does not remove reaction or add done_emoji.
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

        # Missing message_id on stream_end does not remove unrelated reactions.
        ch = _make_channel()
        ch._reaction_ids["om_001"] = "rx_42"
        ch._remove_reaction = AsyncMock()
        await ch.send_delta("oc_chat1", "", stream_end=True)
        ch._remove_reaction.assert_not_awaited()
        assert ch._reaction_ids == {"om_001": "rx_42"}

        # Missing tracked reaction_id on stream_end is a no-op.
        ch = _make_channel()
        ch._remove_reaction = AsyncMock()
        await ch.send_delta("oc_chat1", "", metadata={"message_id": "om_001"}, stream_end=True)
        ch._remove_reaction.assert_not_called()

    @pytest.mark.asyncio
    async def test_stream_end_and_resuming_reaction_lifecycle(self):
        # Removes only the finished message's reaction on stream_end.
        ch = _make_channel()
        ch._reaction_ids.update({"om_001": "rx_42", "om_other": "rx_other"})
        ch._remove_reaction = AsyncMock()
        await ch.send_delta("oc_chat1", "", metadata={"message_id": "om_001"}, stream_end=True)
        ch._remove_reaction.assert_awaited_once_with("om_001", "rx_42")
        assert ch._reaction_ids == {"om_other": "rx_other"}

        # Resuming stream_end keeps the reaction and suppresses done_emoji until final stream_end.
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
