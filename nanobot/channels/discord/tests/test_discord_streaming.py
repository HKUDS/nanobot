from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest

from nanobot.bus.outbound_events import (
    StreamDeltaEvent,
    StreamEndEvent,
    outbound_message_for_event,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels.discord import runtime as discord_runtime
from nanobot.channels.discord.runtime import (
    MAX_MESSAGE_LEN,
    DiscordChannel,
    DiscordConfig,
)
from nanobot.channels.manager import ChannelManager
from nanobot.config.schema import Config
from nanobot.utils.helpers import split_message


class _FakeDiscordClient:
    def __init__(self) -> None:
        self.ready = True
        self.channels: dict[int, Any] = {}
        self.user = SimpleNamespace(id=999)

    def is_ready(self) -> bool:
        return self.ready

    def get_channel(self, channel_id: int) -> Any:
        return self.channels.get(channel_id)


class _FakeSentMessage:
    def __init__(self, channel: _FakeChannel, content: str) -> None:
        self.channel = channel
        self.content = content
        self.edits: list[dict[str, Any]] = []

    async def edit(self, **kwargs: Any) -> None:
        self.edits.append(dict(kwargs))
        if "content" in kwargs:
            self.content = kwargs["content"]


class _FakeChannel:
    def __init__(self, channel_id: int = 123) -> None:
        self.id = channel_id
        self.sent_payloads: list[dict[str, Any]] = []
        self.sent_messages: list[_FakeSentMessage] = []

    async def send(self, **kwargs: Any) -> _FakeSentMessage:
        payload = dict(kwargs)
        self.sent_payloads.append(payload)
        message = _FakeSentMessage(self, payload.get("content", ""))
        self.sent_messages.append(message)
        return message


def _make_streaming_owner() -> tuple[DiscordChannel, _FakeChannel, MessageBus]:
    bus = MessageBus()
    owner = DiscordChannel(
        DiscordConfig(enabled=True, allow_from=["*"]),
        bus,
    )
    client = _FakeDiscordClient()
    owner._client = client  # type: ignore[assignment]
    owner._running = True
    target = _FakeChannel(channel_id=123)
    client.channels[123] = target
    return owner, target, bus


@pytest.mark.asyncio
async def test_send_delta_oversized_initial_chunks_and_flushes_overflow() -> None:
    owner, target, _ = _make_streaming_owner()
    big_initial = "a" * (MAX_MESSAGE_LEN + 250)
    expected_chunks = split_message(big_initial, MAX_MESSAGE_LEN)
    assert len(expected_chunks) == 2

    await owner.send_delta("123", big_initial, stream_id="s-big")
    assert len(target.sent_payloads) == 1
    assert len(target.sent_payloads[0]["content"]) <= MAX_MESSAGE_LEN
    assert target.sent_payloads[0] == {"content": expected_chunks[0]}

    await owner.send_delta("123", "", stream_id="s-big", stream_end=True)
    assert target.sent_payloads == [
        {"content": expected_chunks[0]},
        {"content": expected_chunks[1]},
    ]
    assert target.sent_messages[0].edits == [{"content": expected_chunks[0]}]
    assert owner._stream_bufs == {}


@pytest.mark.asyncio
async def test_send_delta_retry_safety_does_not_duplicate_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, target, bus = _make_streaming_owner()
    manager = ChannelManager(
        Config.model_validate({"channels": {"websocket": {"enabled": False}}}),
        bus,
    )
    send_attempts = 0
    edit_attempts = 0
    orig_send = target.send

    async def flaky_send(**kwargs: Any) -> _FakeSentMessage:
        nonlocal send_attempts
        send_attempts += 1
        if send_attempts == 1:
            raise RuntimeError("transient initial send failure")
        msg = await orig_send(**kwargs)
        orig_edit = msg.edit

        async def flaky_edit(**edit_kwargs: Any) -> None:
            nonlocal edit_attempts
            edit_attempts += 1
            if edit_attempts in {1, 3}:
                raise RuntimeError("transient edit failure")
            return await orig_edit(**edit_kwargs)

        msg.edit = flaky_edit  # type: ignore[method-assign]
        return msg

    target.send = flaky_send  # type: ignore[method-assign]
    with monkeypatch.context() as mp:
        async def _no_sleep(_delay: float) -> None:
            return None

        times = iter([1.0, 2.0, 4.0, 6.0, 8.0, 10.0])
        mp.setattr("nanobot.channels.manager.asyncio.sleep", _no_sleep)
        mp.setattr(discord_runtime.time, "monotonic", lambda: next(times, 10.0))

        await manager._send_with_retry(
            owner,
            outbound_message_for_event(
                channel="discord",
                chat_id="123",
                event=StreamDeltaEvent(stream_id="s-retry"),
                content="hello",
            ),
        )
        await manager._send_with_retry(
            owner,
            outbound_message_for_event(
                channel="discord",
                chat_id="123",
                event=StreamDeltaEvent(stream_id="s-retry"),
                content=" world",
            ),
        )
        await manager._send_with_retry(
            owner,
            outbound_message_for_event(
                channel="discord",
                chat_id="123",
                event=StreamEndEvent(stream_id="s-retry"),
                content="!",
            ),
        )

    assert send_attempts == 2
    assert target.sent_payloads == [{"content": "hello"}]
    assert target.sent_messages[0].content == "hello world!"
    assert target.sent_messages[0].edits == [
        {"content": "hello world"},
        {"content": "hello world!"},
    ]
    assert owner._stream_bufs == {}


@pytest.mark.asyncio
async def test_send_delta_stream_end_carries_delta_and_cleans_up_failed_stream() -> None:
    # Coalesced stream_end delta after an existing message includes the tail text.
    owner, target, _ = _make_streaming_owner()
    await owner.send_delta("123", "head", stream_id="s-tail")
    await owner.send_delta("123", "-tail", stream_id="s-tail", stream_end=True)
    assert target.sent_payloads == [{"content": "head"}]
    assert target.sent_messages[0].content == "head-tail"
    assert owner._stream_bufs == {}

    # Coalesced stream_end delta without a prior message delivers full chunked reply and cleans up.
    owner, target, _ = _make_streaming_owner()
    oversized_end = "z" * (MAX_MESSAGE_LEN + 100)
    end_chunks = split_message(oversized_end, MAX_MESSAGE_LEN)
    assert len(end_chunks) == 2
    await owner.send_delta("123", oversized_end, stream_id="s-end-only", stream_end=True)
    assert target.sent_payloads == [{"content": end_chunks[0]}, {"content": end_chunks[1]}]
    assert owner._stream_bufs == {}

    # Stream end after an exhausted failed initial send cleans up buffer, typing, and reactions.
    owner, target, _ = _make_streaming_owner()
    typing_task = asyncio.create_task(asyncio.sleep(60))
    owner._typing_tasks["123"] = typing_task
    receipt_msg = SimpleNamespace(remove_reaction=AsyncMock())
    owner._pending_reactions["123"] = receipt_msg  # type: ignore[assignment]

    async def always_fail(**_kwargs: Any) -> _FakeSentMessage:
        raise RuntimeError("hard failure")

    target.send = always_fail  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="hard failure"):
        await owner.send_delta("123", "first chunk", stream_id="s-fail")
    assert "123" in owner._stream_bufs

    await owner.send_delta("123", "", stream_id="s-fail", stream_end=True)
    assert owner._stream_bufs == {}
    assert owner._typing_tasks == {}
    assert typing_task.cancelled()
    assert owner._pending_reactions == {}
    assert receipt_msg.remove_reaction.await_count == 2
