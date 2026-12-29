import asyncio
from contextlib import suppress
from copy import deepcopy
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import (
    ContextCompactionEvent,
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

    async def test_coalescing_preserves_model_request_boundary(self, manager):
        first = replace(_delta("Report", stream_id="s"), event=StreamDeltaEvent("Report", "s", model_request_id="request-a"))
        for request_id in ("request-b", "request-a"):
            end = StreamEndEvent("!", "s", resuming=True, model_request_id=request_id)
            next_msg = replace(_end("!", stream_id="s"), event=end)
            await manager.bus.publish_outbound(next_msg)
            merged, pending = manager._coalesce_stream_deltas(first)
            if request_id == "request-a":
                assert merged.content == "Report!"
                assert merged.event == replace(end, content="")
                assert pending == []
            else:
                assert merged == first
                assert pending == [next_msg]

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
        assert streamed + sent.content == f"{example}\nblocked"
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


class _CompactionMockChannel(BaseChannel):
    name = "mock"
    display_name = "Mock"

    def __init__(self, config, bus):
        super().__init__(config, bus)
        self._send_mock = AsyncMock()

    async def start(self):  # pragma: no cover - not exercised
        pass

    async def stop(self):  # pragma: no cover - not exercised
        pass

    async def send(self, msg):
        return await self._send_mock(msg)


class _ReasoningMockChannel(BaseChannel):
    name = "mock"
    display_name = "Mock"

    def __init__(self, config, bus):
        super().__init__(config, bus)
        self._send_mock = AsyncMock()
        self._delta_mock = AsyncMock()
        self._end_mock = AsyncMock()
        self._file_edit_mock = AsyncMock()
        self.received = []

    async def start(self):  # pragma: no cover - not exercised
        pass

    async def stop(self):  # pragma: no cover - not exercised
        pass

    async def send(self, msg):
        await self._send_mock(msg)
        self.received.append(("send", msg))

    async def send_reasoning_delta(self, chat_id, delta, metadata=None, *, stream_id=None):
        await self._delta_mock(chat_id, delta, metadata, stream_id=stream_id)
        self.received.append(("delta", chat_id, delta, metadata, stream_id))

    async def send_reasoning_end(self, chat_id, metadata=None, *, stream_id=None):
        await self._end_mock(chat_id, metadata, stream_id=stream_id)
        self.received.append(("end", chat_id, metadata, stream_id))

    async def send_file_edit_events(self, chat_id, edits, metadata=None):
        return await self._file_edit_mock(chat_id, edits, metadata)


@pytest.fixture
def compaction_manager(tmp_path) -> ChannelManager:
    config = Config.model_validate({"channels": {"websocket": {"enabled": False}}})
    mgr = ChannelManager(config, MessageBus(), config_path=tmp_path / "config.json")
    mgr.channels["mock"] = _CompactionMockChannel({}, mgr.bus)
    return mgr


@pytest.fixture
def reasoning_manager(tmp_path) -> ChannelManager:
    config = Config.model_validate({"channels": {"websocket": {"enabled": False}}})
    mgr = ChannelManager(config, MessageBus(), config_path=tmp_path / "config.json")
    mgr.channels["mock"] = _ReasoningMockChannel({}, mgr.bus)
    return mgr


@pytest.mark.asyncio
async def test_dispatch_forwards_all_compaction_phases_before_adapter_filtering(
    compaction_manager: ChannelManager,
) -> None:
    channel = compaction_manager.channels["mock"]
    channel.send_progress = False
    channel.show_compaction_notices = False
    events = [
        ContextCompactionEvent(compaction_id="auto", phase="started"),
        ContextCompactionEvent(compaction_id="auto", phase="succeeded"),
        ContextCompactionEvent(compaction_id="auto-failed", phase="failed"),
        ContextCompactionEvent(compaction_id="auto-cancelled", phase="cancelled"),
        ContextCompactionEvent(compaction_id="c1", phase="started", notify=True),
        ContextCompactionEvent(compaction_id="c1", phase="succeeded", notify=True),
    ]
    await compaction_manager.bus.publish_outbound(outbound_message_for_event(
        channel="mock", chat_id="chat", event=ProgressEvent(content="ordinary progress"),
    ))
    messages = [
        outbound_message_for_event(channel="mock", chat_id="chat", event=event)
        for event in events
    ]
    for msg in messages:
        await compaction_manager.bus.publish_outbound(msg)
    final = OutboundMessage(channel="mock", chat_id="chat", content="Final")
    await compaction_manager.bus.publish_outbound(final)
    delivered = asyncio.Event()

    def record_send(msg):
        if (msg.channel, msg.chat_id, msg.content, msg.event) == ("mock", "chat", "Final", None):
            delivered.set()

    channel._send_mock.side_effect = record_send
    task = asyncio.create_task(compaction_manager._dispatch_outbound())
    try:
        await asyncio.wait_for(delivered.wait(), timeout=2)
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=2)

    received = [call.args[0] for call in channel._send_mock.await_args_list]
    assert received == [*messages, final]
    assert [msg.event for msg in received] == [*events, None]
    assert [msg.content for msg in received[-3:]] == [
        "Compressing context…", "Context compacted.", "Final",
    ]
    assert not compaction_manager._outbound_tasks
    assert not compaction_manager._outbound_tails


@pytest.mark.parametrize("global_value", [False, True])
@pytest.mark.parametrize("override", [None, False, True])
@pytest.mark.parametrize("key", ["show_compaction_notices", "showCompactionNotices"])
def test_global_notice_policy_and_channel_override(
    compaction_manager, global_value, override, key,
):
    compaction_manager.config.channels.show_compaction_notices = global_value
    section = {} if override is None else {key: override}
    channel = compaction_manager._build_channel(_CompactionMockChannel, section)
    assert channel.show_compaction_notices is (global_value if override is None else override)


def test_global_notice_config_round_trip_and_rebuild(compaction_manager):
    assert Config().channels.show_compaction_notices is False
    compaction_manager.config = Config.model_validate({"channels": {"showCompactionNotices": True}})
    compaction_manager.config = Config.model_validate_json(
        compaction_manager.config.model_dump_json(by_alias=True)
    )
    assert compaction_manager._build_channel(_CompactionMockChannel, {}).show_compaction_notices is True
    compaction_manager.config.channels.show_compaction_notices = False
    assert compaction_manager._build_channel(_CompactionMockChannel, {}).show_compaction_notices is False
    assert compaction_manager._build_channel(
        _CompactionMockChannel, {"showCompactionNotices": True},
    ).show_compaction_notices


def test_websocket_gateway_uses_configured_workspace_restriction(tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    monkeypatch.setattr(
        "nanobot.webui.workspaces.read_webui_default_access_mode",
        lambda: "default",
    )
    config = Config.model_validate(
        {
            "agents": {"defaults": {"workspace": str(tmp_path)}},
            "tools": {"restrictToWorkspace": True},
            "channels": {
                "websocket": {
                    "enabled": True,
                    "websocketRequiresToken": False,
                },
            },
        }
    )

    mgr = ChannelManager(
        config, MessageBus(), webui_static_dist=False, config_path=tmp_path / "config.json",
    )
    channel = mgr.channels["websocket"]

    scope = channel.gateway.workspaces.default_scope()
    assert scope.project_path == tmp_path
    assert scope.restrict_to_workspace is True


@pytest.mark.asyncio
async def test_reasoning_delta_routes_to_send_reasoning_delta(reasoning_manager):
    channel = reasoning_manager.channels["mock"]
    msg = outbound_message_for_event(
        channel="mock",
        chat_id="c1",
        event=ProgressEvent(content="step-by-step", reasoning_delta=True, stream_id="r1"),
    )
    await reasoning_manager._send_once(channel, msg)
    channel._delta_mock.assert_awaited_once()
    args = channel._delta_mock.await_args.args
    assert args[0] == "c1"
    assert args[1] == "step-by-step"
    assert channel._delta_mock.await_args.kwargs["stream_id"] == "r1"
    channel._send_mock.assert_not_awaited()
    channel._end_mock.assert_not_awaited()


@pytest.mark.asyncio
async def test_reasoning_end_routes_to_send_reasoning_end(reasoning_manager):
    channel = reasoning_manager.channels["mock"]
    msg = outbound_message_for_event(
        channel="mock",
        chat_id="c1",
        event=ProgressEvent(reasoning_end=True, stream_id="r1"),
    )
    await reasoning_manager._send_once(channel, msg)
    channel._end_mock.assert_awaited_once()
    assert channel._end_mock.await_args.kwargs["stream_id"] == "r1"
    channel._delta_mock.assert_not_awaited()


@pytest.mark.asyncio
async def test_one_shot_reasoning_expands_to_delta_plus_end(reasoning_manager):
    channel = reasoning_manager.channels["mock"]
    msg = outbound_message_for_event(
        channel="mock",
        chat_id="c1",
        event=ProgressEvent(content="one-shot reasoning", reasoning=True),
    )
    await reasoning_manager._send_once(channel, msg)
    channel._delta_mock.assert_awaited_once()
    channel._end_mock.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("show_reasoning", [False, True])
@pytest.mark.parametrize("send_progress", [False, True])
async def test_dispatch_reasoning_visibility_is_independent_of_progress(
    reasoning_manager, show_reasoning, send_progress,
):
    channel = reasoning_manager.channels["mock"]
    channel.show_reasoning = show_reasoning
    channel.send_progress = send_progress
    events = [
        ProgressEvent(content="first ", reasoning_delta=True, stream_id="r1"),
        ProgressEvent(content="second", reasoning_delta=True, stream_id="r1"),
        ProgressEvent(reasoning_end=True, stream_id="r1"),
        ProgressEvent(content="one-shot reasoning", reasoning=True, stream_id="r2"),
        ProgressEvent(content="ordinary progress"),
    ]
    messages = [
        outbound_message_for_event(channel="mock", chat_id="c1", event=event)
        for event in events
    ]
    for msg in messages:
        await reasoning_manager.bus.publish_outbound(msg)

    final = await _dispatch_through_final(reasoning_manager)

    expected = []
    if show_reasoning:
        expected.extend([
            ("delta", "c1", "first ", messages[0].metadata, "r1"),
            ("delta", "c1", "second", messages[1].metadata, "r1"),
            ("end", "c1", messages[2].metadata, "r1"),
            ("delta", "c1", "one-shot reasoning", messages[3].metadata, "r2"),
            ("end", "c1", messages[3].metadata, "r2"),
        ])
    if send_progress:
        expected.append(("send", messages[-1]))
    assert channel.received == [*expected, ("send", final)]


@pytest.mark.asyncio
async def test_dispatch_silently_drops_reasoning_for_unknown_channel(reasoning_manager):
    await reasoning_manager.bus.publish_outbound(outbound_message_for_event(
        channel="ghost",
        chat_id="c1",
        event=ProgressEvent(content="nobody home", reasoning_delta=True, stream_id="ghost-r1"),
    ))

    final = await _dispatch_through_final(reasoning_manager)

    channel = reasoning_manager.channels["mock"]
    assert channel.received == [("send", final)]
    channel._delta_mock.assert_not_awaited()
    channel._end_mock.assert_not_awaited()


@pytest.mark.asyncio
async def test_base_channel_reasoning_primitives_are_noop_safe():

    class _Plain(BaseChannel):
        name = "plain"
        display_name = "Plain"

        async def start(self):  # pragma: no cover
            pass

        async def stop(self):  # pragma: no cover
            pass

        async def send(self, msg):  # pragma: no cover
            pass

    channel = _Plain({}, MessageBus())
    assert await channel.send_reasoning_delta("c", "x") is None
    assert await channel.send_reasoning_end("c") is None
    assert await channel.send_reasoning(
        OutboundMessage(channel="plain", chat_id="c", content="x", metadata={})
    ) is None


@pytest.mark.asyncio
async def test_file_edit_events_route_to_channel_capability(reasoning_manager):
    channel = reasoning_manager.channels["mock"]
    edits = [{"version": 1, "phase": "start", "path": "src/app.py"}]
    msg = outbound_message_for_event(
        channel="mock",
        chat_id="c1",
        event=ProgressEvent(file_edit_events=edits),
    )

    await reasoning_manager._send_once(channel, msg)

    channel._file_edit_mock.assert_awaited_once_with(
        "c1", edits, msg.metadata
    )
    channel._send_mock.assert_not_awaited()


@pytest.mark.asyncio
async def test_base_channel_file_edit_events_are_noop_safe():
    class _Plain(BaseChannel):
        name = "plain"
        display_name = "Plain"

        async def start(self):  # pragma: no cover
            pass

        async def stop(self):  # pragma: no cover
            pass

        async def send(self, msg):  # pragma: no cover
            raise AssertionError("file edit events should not call send")

    channel = _Plain({}, MessageBus())
    assert await channel.send_file_edit_events("c", [{"path": "a.py"}]) is None


async def _dispatch_through_final(manager: ChannelManager) -> OutboundMessage:
    final = OutboundMessage(channel="mock", chat_id="c1", content="Final")
    delivered = asyncio.Event()

    def record_send(msg):
        if (msg.channel, msg.chat_id, msg.content, msg.event) == ("mock", "c1", "Final", None):
            delivered.set()

    manager.channels["mock"]._send_mock.side_effect = record_send
    await manager.bus.publish_outbound(final)
    task = asyncio.create_task(manager._dispatch_outbound())
    try:
        await asyncio.wait_for(delivered.wait(), timeout=2)
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=2)
    assert not manager._outbound_tasks
    assert not manager._outbound_tails
    return final
