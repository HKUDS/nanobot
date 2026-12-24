import asyncio
from contextlib import suppress
from copy import deepcopy
from unittest.mock import AsyncMock

import pytest

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import (
    ProgressEvent,
    RetryWaitEvent,
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
    outbound_message_for_event,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.channels.manager import ChannelManager
from nanobot.channels.mattermost.runtime import MattermostChannel
from nanobot.config.schema import Config


class MockChannel(BaseChannel):
    """Mock channel for testing."""

    name = "mock"
    display_name = "Mock"

    def __init__(self, config, bus):
        super().__init__(config, bus)
        self._send_delta_mock = AsyncMock()
        self._send_mock = AsyncMock()

    async def start(self):
        pass

    async def stop(self):
        pass

    async def send(self, msg):
        return await self._send_mock(msg)

    async def send_delta(
        self,
        chat_id,
        delta,
        metadata=None,
        *,
        stream_id=None,
        stream_end=False,
        resuming=False,
        merge_next=False,
    ):
        return await self._send_delta_mock(
            chat_id,
            delta,
            metadata,
            stream_id=stream_id,
            stream_end=stream_end,
            resuming=resuming,
            merge_next=merge_next,
        )


def _build_manager(tmp_path, name: str):
    case_dir = tmp_path / name
    case_dir.mkdir(parents=True, exist_ok=True)
    config = Config.model_validate({"channels": {"websocket": {"enabled": False}}})
    bus = MessageBus()
    manager = ChannelManager(config, bus, config_path=case_dir / "config.json")
    manager.channels["mock"] = manager._build_channel(MockChannel, {})
    return manager, bus


@pytest.fixture
def manager(tmp_path):
    mgr, _ = _build_manager(tmp_path, "default")
    return mgr


def _delta(content: str, *, chat_id: str = "chat1", stream_id: str | None = None):
    return outbound_message_for_event(
        channel="mock",
        chat_id=chat_id,
        event=StreamDeltaEvent(content=content, stream_id=stream_id),
    )


def _end(
    content: str = "",
    *,
    chat_id: str = "chat1",
    stream_id: str | None = None,
    resuming: bool = False,
    merge_next: bool = False,
):
    return outbound_message_for_event(
        channel="mock",
        chat_id=chat_id,
        event=StreamEndEvent(
            content=content,
            stream_id=stream_id,
            resuming=resuming,
            merge_next=merge_next,
        ),
    )


class TestDeltaCoalescing:

    @pytest.mark.asyncio
    async def test_coalesces_single_multiple_and_stream_end_deltas(self, tmp_path):
        manager, bus = _build_manager(tmp_path, "single")
        await bus.publish_outbound(_delta("Only message"))
        first_msg = await bus.consume_outbound()
        merged, pending = manager._coalesce_stream_deltas(first_msg)
        assert merged.content == "Only message"
        assert len(pending) == 0

        manager, bus = _build_manager(tmp_path, "multi")
        for text in ["Hello", " ", "world", "!"]:
            await bus.publish_outbound(_delta(text))
        first_msg = await bus.consume_outbound()
        merged, pending = manager._coalesce_stream_deltas(first_msg)
        assert merged.content == "Hello world!"
        assert isinstance(merged.event, StreamDeltaEvent)
        assert len(pending) == 0

        manager, bus = _build_manager(tmp_path, "stream_end")
        await bus.publish_outbound(_delta("Hello"))
        await bus.publish_outbound(_end(" world", resuming=True, merge_next=True))
        first_msg = await bus.consume_outbound()
        merged, pending = manager._coalesce_stream_deltas(first_msg)
        assert merged.content == "Hello world"
        assert isinstance(merged.event, StreamEndEvent)
        assert merged.event.resuming is True
        assert merged.event.merge_next is True
        assert len(pending) == 0

    @pytest.mark.asyncio
    async def test_coalescing_respects_boundaries_and_preserves_non_deltas(self, tmp_path):
        manager, bus = _build_manager(tmp_path, "response_source")
        first, second = _delta("primary"), _delta("backup")
        first.metadata["response_sources"] = [{"provider": "openai", "model": "m", "preset": "a"}]
        second.metadata["response_sources"] = [{"provider": "openai", "model": "m", "preset": "b"}]
        await bus.publish_outbound(second)
        merged, pending = manager._coalesce_stream_deltas(first)
        assert merged.content == "primary"
        assert merged.metadata == first.metadata
        assert pending == [second]

        manager, bus = _build_manager(tmp_path, "diff_chat")
        await bus.publish_outbound(_delta("Hello", chat_id="chat1"))
        await bus.publish_outbound(_delta("World", chat_id="chat2"))
        first_msg = await bus.consume_outbound()
        merged, pending = manager._coalesce_stream_deltas(first_msg)
        assert merged.content == "Hello"
        assert merged.chat_id == "chat1"
        assert len(pending) == 1
        assert pending[0].chat_id == "chat2"
        assert pending[0].content == "World"

        manager, bus = _build_manager(tmp_path, "diff_stream")
        await bus.publish_outbound(_delta("A1", stream_id="stream-a"))
        await bus.publish_outbound(_delta("B1", stream_id="stream-b"))
        first_msg = await bus.consume_outbound()
        merged, pending = manager._coalesce_stream_deltas(first_msg)
        assert merged.content == "A1"
        assert isinstance(merged.event, StreamDeltaEvent)
        assert merged.event.stream_id == "stream-a"
        assert len(pending) == 1
        assert pending[0].content == "B1"
        assert isinstance(pending[0].event, StreamDeltaEvent)
        assert pending[0].event.stream_id == "stream-b"

        manager, bus = _build_manager(tmp_path, "first_boundary")
        await bus.publish_outbound(_delta("Hello", stream_id="seg-1"))
        await bus.publish_outbound(_end(stream_id="seg-1"))
        await bus.publish_outbound(_delta("world", stream_id="seg-2"))
        first_msg = await bus.consume_outbound()
        merged, pending = manager._coalesce_stream_deltas(first_msg)
        assert merged.content == "Hello"
        assert isinstance(merged.event, StreamDeltaEvent)
        assert len(pending) == 1
        assert isinstance(pending[0].event, StreamEndEvent)
        assert pending[0].event.stream_id == "seg-1"
        remaining = await bus.consume_outbound()
        assert remaining.content == "world"
        assert isinstance(remaining.event, StreamDeltaEvent)
        assert remaining.event.stream_id == "seg-2"

        manager, bus = _build_manager(tmp_path, "non_delta")
        await bus.publish_outbound(_delta("Delta"))
        await bus.publish_outbound(OutboundMessage(
            channel="mock",
            chat_id="chat1",
            content="Final message",
        ))
        first_msg = await bus.consume_outbound()
        merged, pending = manager._coalesce_stream_deltas(first_msg)
        assert merged.content == "Delta"
        assert len(pending) == 1
        assert pending[0].content == "Final message"
        assert pending[0].event is None


class TestDispatchOutboundWithCoalescing:

    @pytest.mark.asyncio
    async def test_dispatch_coalesces_and_delivers_final(self, tmp_path):
        for end_stream in (False, True):
            manager, bus = _build_manager(tmp_path, f"dispatch_{end_stream}")
            await bus.publish_outbound(_delta("A", stream_id="seg-1"))
            await bus.publish_outbound(_delta("B", stream_id="seg-1"))
            if end_stream:
                await bus.publish_outbound(_end(
                    "C", stream_id="seg-1", resuming=True, merge_next=True,
                ))
            final = OutboundMessage(channel="mock", chat_id="chat1", content="Final")
            await bus.publish_outbound(final)
            delivered = asyncio.Event()
            received = []

            def record_delta(chat_id, delta, metadata, **flags):
                received.append(("delta", chat_id, delta, metadata, flags))

            def record_send(msg):
                received.append(("send", msg.channel, msg.chat_id, msg.content, msg.event))
                if (msg.channel, msg.chat_id, msg.content, msg.event) == ("mock", "chat1", "Final", None):
                    delivered.set()

            channel = manager.channels["mock"]
            channel._send_delta_mock.side_effect = record_delta
            channel._send_mock.side_effect = record_send
            task = asyncio.create_task(manager._dispatch_outbound())
            try:
                await asyncio.wait_for(delivered.wait(), timeout=2)
            finally:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await asyncio.wait_for(task, timeout=2)

            assert received == [
                ("delta", "chat1", "ABC" if end_stream else "AB", {}, {
                    "stream_id": "seg-1",
                    "stream_end": end_stream,
                    "resuming": end_stream,
                    "merge_next": end_stream,
                }),
                ("send", "mock", "chat1", "Final", None),
            ], f"end_stream={end_stream}"
            assert not manager._outbound_tasks
            assert not manager._outbound_tails


    @pytest.mark.parametrize("streaming", [False, True])
    async def test_local_reply_images_are_sent_once_without_streaming_paths(self, tmp_path, streaming):
        manager, _ = _build_manager(tmp_path, "images")
        channel = manager.channels["mock"]
        root = tmp_path / "images" / "media" / "generated"
        root.mkdir(parents=True)
        image = root / "blue cat.png"
        image.touch()
        outside = tmp_path / "outside.png"
        outside.touch()
        (root / "link.png").symlink_to(outside)
        example = f"`![example]({outside})` ![remote](https://example.org/cat.png)"
        chunks = [f"{example}\n!", "[cat](<", str(image), ">)", f"![](<{image}>)", f"![blocked]({root / 'link.png'})"]
        chunks.append(f" ![only in WebUI](<sandbox:{image.as_posix()}>)")
        answer = OutboundMessage(
            channel="mock", chat_id="chat1", content="".join(chunks), metadata={"response_input_ids": ["i"]},
            event=StreamedResponseEvent() if streaming else None,
        )
        if streaming:
            for text in chunks:
                await manager._queue_outbound(channel, _delta(text))
            await manager._queue_outbound(channel, _end())
        await manager._queue_outbound(channel, answer)
        await asyncio.gather(*manager._outbound_tasks)
        channel._send_mock.assert_awaited_once()
        sent = channel._send_mock.await_args.args[0]
        assert sent.media == [str(image)]
        streamed = "".join(call.args[1] for call in channel._send_delta_mock.await_args_list)
        assert streamed + sent.content == f"{example}\nblocked only in WebUI"
        assert answer.content == "".join(chunks) and not answer.media


class TestProgressFiltering:

    def test_progress_visibility_policy_and_overrides(self, tmp_path):
        manager, _ = _build_manager(tmp_path, "policy")
        assert manager._should_send_progress("mock", tool_hint=False) is True
        assert manager._should_send_progress("mock", tool_hint=True) is True

        assert manager._should_send_progress("nonexistent", tool_hint=False) is False
        assert manager._should_send_progress("nonexistent", tool_hint=True) is False

        assert manager._resolve_bool_override({}, "send_progress", True) is True
        assert manager._resolve_bool_override({"send_progress": False}, "send_progress", True) is False
        assert manager._resolve_bool_override({"sendProgress": False}, "send_progress", True) is False
        assert manager._resolve_bool_override({"send_progress": "false"}, "send_progress", True) is True

        manager.channels["mock"] = manager._build_channel(
            MockChannel,
            {"sendProgress": False, "sendToolHints": False},
        )
        assert manager._should_send_progress("mock", tool_hint=False) is False
        assert manager._should_send_progress("mock", tool_hint=True) is False

        manager.config.channels.send_progress = False
        manager.config.channels.send_tool_hints = False
        channel = manager._build_channel(MattermostChannel, {"enabled": True})
        assert channel.send_progress is False
        assert channel.send_tool_hints is False

        opted_in = manager._build_channel(
            MattermostChannel,
            {"enabled": True, "sendProgress": True, "sendToolHints": True},
        )
        assert opted_in.send_progress is True
        assert opted_in.send_tool_hints is True

    @pytest.mark.asyncio
    async def test_dispatch_filters_progress_tool_hints_and_retry_wait(self, tmp_path):
        # Channel override can drop progress message while still delivering final answer.
        manager, bus = _build_manager(tmp_path, "drop_progress")
        manager.channels["mock"].send_progress = False
        final = OutboundMessage(channel="mock", chat_id="chat1", content="final answer")
        delivered = asyncio.Event()
        manager.channels["mock"]._send_mock.side_effect = lambda msg: delivered.set() if msg is final else None
        await bus.publish_outbound(outbound_message_for_event(
            channel="mock", chat_id="chat1", event=ProgressEvent(content="thinking"),
        ))
        await bus.publish_outbound(final)
        task = asyncio.create_task(manager._dispatch_outbound())
        try:
            await asyncio.wait_for(delivered.wait(), timeout=2)
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=2)
        send_mock = manager.channels["mock"]._send_mock
        assert send_mock.await_count == 1
        assert send_mock.await_args_list[0].args[0].content == "final answer"

        # Tool starts and terminal tool events follow separate visibility settings.
        for send_progress, send_tool_hints, expected_indices, expected_contents in (
            (False, True, [1, 3], ["read foo.py", "read missing.py", "final answer"]),
            (True, False, [0, 2, 4], ["thinking", "", "", "final answer"]),
        ):
            manager, bus = _build_manager(tmp_path, f"tool_vis_{send_progress}_{send_tool_hints}")
            channel = manager._build_channel(
                MockChannel, {"sendProgress": send_progress, "sendToolHints": send_tool_hints},
            )
            manager.channels["mock"] = channel
            events = [
                ProgressEvent(content="thinking"),
                ProgressEvent(tool_hint=True, tool_events=[{
                    "phase": "start", "call_id": "call-1", "name": "read_file",
                    "arguments": {"path": "foo.py"},
                }]),
                ProgressEvent(tool_events=[{
                    "phase": "end", "call_id": "call-1", "name": "read_file", "result": "contents",
                }]),
                ProgressEvent(tool_hint=True, tool_events=[{
                    "phase": "start", "call_id": "call-2", "name": "read_file",
                    "arguments": {"path": "missing.py"},
                }]),
                ProgressEvent(tool_events=[{
                    "phase": "error", "call_id": "call-2", "name": "read_file", "error": "not found",
                }]),
            ]
            messages = [
                outbound_message_for_event(channel="mock", chat_id="chat1", event=event)
                for event in events
            ]
            final = OutboundMessage(channel="mock", chat_id="chat1", content="final answer")
            for msg in [*messages, final]:
                await bus.publish_outbound(msg)

            delivered = asyncio.Event()
            channel._send_mock.side_effect = lambda msg, f=final, ev=delivered: ev.set() if msg is f else None
            task = asyncio.create_task(manager._dispatch_outbound())
            try:
                await asyncio.wait_for(delivered.wait(), timeout=2)
            finally:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await asyncio.wait_for(task, timeout=2)

            sent = [call.args[0] for call in channel._send_mock.await_args_list]
            assert [msg.content for msg in sent] == expected_contents
            assert [msg.event for msg in sent] == [events[i] for i in expected_indices] + [None]
            if send_progress:
                assert sent[1] is messages[2]
                assert sent[2] is messages[4]
            assert messages[1].content == ""
            assert events[1].content == ""

        # RetryWaitEvent messages are dropped before delivery.
        manager, bus = _build_manager(tmp_path, "retry_wait")
        retry_msg = outbound_message_for_event(
            channel="mock",
            chat_id="chat1",
            event=RetryWaitEvent(content="Model request failed, retry in 1s (attempt 1)."),
        )
        real_msg = OutboundMessage(channel="mock", chat_id="chat1", content="final answer")
        delivered = asyncio.Event()
        manager.channels["mock"]._send_mock.side_effect = lambda msg: delivered.set() if msg is real_msg else None
        await bus.publish_outbound(retry_msg)
        await bus.publish_outbound(real_msg)
        task = asyncio.create_task(manager._dispatch_outbound())
        try:
            await asyncio.wait_for(delivered.wait(), timeout=2)
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=2)

        send_mock = manager.channels["mock"]._send_mock
        assert send_mock.await_count == 1
        sent_retry = send_mock.await_args_list[0].args[0]
        assert sent_retry.content == "final answer"
        assert sent_retry.event is None


class TestToolEventDelivery:
    @pytest.mark.asyncio
    async def test_prepared_tool_hint_propagates_failure_without_mutating_core_message(self, manager):
        saved = manager.config.model_copy(deep=True)
        saved.agents.defaults.tool_hint_max_length = 20
        manager._apply_channel_settings(saved, frozenset({"agents.defaults.tool_hint_max_length"}))
        channel = manager.channels["mock"]
        msg = outbound_message_for_event(
            channel="mock",
            chat_id="chat1",
            event=ProgressEvent(tool_hint=True, stream_id="seg-1", tool_events=[{
                "phase": "start", "call_id": "call-1", "name": "web_search",
                "arguments": {"query": "abcdefghijklmnopqrstuvwxyz"},
            }]),
            metadata={"message_thread_id": 42},
        )
        original = deepcopy(msg)
        error = RuntimeError("send failed")
        channel._send_mock.side_effect = error
        prepared = channel.prepare_tool_events(msg)

        with pytest.raises(RuntimeError, match="send failed") as raised:
            await manager._send_once(channel, prepared)

        assert raised.value is error
        channel._send_mock.assert_awaited_once()
        sent = channel._send_mock.await_args.args[0]
        assert sent is prepared
        assert sent is not msg
        assert sent.content == 'search "abcdefghijklmnopqrs…"'
        assert sent.event is msg.event
        assert sent.metadata == original.metadata
        assert msg == original
