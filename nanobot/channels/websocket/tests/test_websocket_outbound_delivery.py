from __future__ import annotations

import asyncio
import json
import threading
from functools import partial
from pathlib import Path
from typing import Any, cast
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.bus.events import INBOUND_META_USER_SHELL, OutboundMessage
from nanobot.bus.outbound_events import TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.channels.manager import ChannelManager
from nanobot.channels.websocket import runtime
from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.config.schema import Config
from nanobot.runtime_admission import RuntimeBusyError
from nanobot.session.manager import SessionManager
from nanobot.webui.gateway_services import build_gateway_services


class _RecordingConnection:
    def __init__(
        self,
        *,
        block_first_send: bool = False,
        block_close: bool = False,
    ) -> None:
        self.block_first_send = block_first_send
        self.block_close = block_close
        self.send_started = asyncio.Event()
        self.release_send = asyncio.Event()
        self.send_cancelled = asyncio.Event()
        self.closed = asyncio.Event()
        self.release_close = asyncio.Event()
        self.sent: asyncio.Queue[str] = asyncio.Queue()
        self.close_calls: list[tuple[int, str]] = []
        self.transport = MagicMock()
        self.send_calls = 0
        self.active_sends = 0
        self.max_active_sends = 0

    async def send(self, raw: str) -> None:
        self.send_calls += 1
        call_number = self.send_calls
        self.active_sends += 1
        self.max_active_sends = max(self.max_active_sends, self.active_sends)
        self.send_started.set()
        try:
            if self.block_first_send and call_number == 1:
                await self.release_send.wait()
            await self.sent.put(raw)
        except asyncio.CancelledError:
            self.send_cancelled.set()
            raise
        finally:
            self.active_sends -= 1

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.close_calls.append((code, reason))
        self.closed.set()
        if self.block_close:
            await self.release_close.wait()


def _channel(session_manager: SessionManager | None = None) -> WebSocketChannel:
    bus = MessageBus()
    config = WebSocketConfig(
        enabled=True,
        allow_from=["*"],
        websocket_requires_token=False,
    )
    gateway = build_gateway_services(
        config=config,
        bus=bus,
        session_manager=session_manager,
        static_dist_path=None,
        workspace_path=Path.cwd(),
        default_restrict_to_workspace=False,
        runtime_model_name=None,
        runtime_surface="tui",
        runtime_capabilities_overrides=None,
    )
    return WebSocketChannel(config, bus, gateway=gateway)


def _message(chat_id: str, text: str) -> OutboundMessage:
    return OutboundMessage(channel="websocket", chat_id=chat_id, content=text)


async def _next_text(connection: _RecordingConnection) -> str:
    raw = await asyncio.wait_for(connection.sent.get(), timeout=1)
    return str(json.loads(raw)["text"])


async def _wait_for_connection_cleanup(
    channel: WebSocketChannel,
    connection: _RecordingConnection,
) -> None:
    while cast(Any, connection) in channel._connection_outbound:
        await asyncio.sleep(0)


async def _wait_for_retire_tasks(channel: WebSocketChannel) -> None:
    while channel._outbound_retire_tasks:
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_bus_outbound_delivery_turn_failure_notice_and_fanout_isolation() -> None:
    # 1. Rejected followup notice reaches client without ending active turn.
    channel = _channel()
    connection = _RecordingConnection()
    channel._attach(cast(Any, connection), "busy")
    bus = MessageBus()
    manager = ChannelManager(Config(), bus)
    manager.channels["websocket"] = channel
    dispatcher = asyncio.create_task(manager._dispatch_outbound())
    try:
        await bus.publish_event(TurnFailureNotice("internal"), channel="websocket", chat_id="busy")
        raw = await asyncio.wait_for(connection.sent.get(), timeout=2)
        assert json.loads(raw) == {"event": "turn_failure_notice", "chat_id": "busy", "failure_kind": "internal"}
    finally:
        dispatcher.cancel()
        await asyncio.gather(dispatcher, return_exceptions=True)
        await channel._cleanup_connection(cast(Any, connection))

    # 2. Message bus delivers to ten TUIs while one connection is blocked, tracking transport pending delivery.
    channel = _channel()
    bus = MessageBus()
    config = Config.model_validate({"channels": {"websocket": {"enabled": False}}})
    manager = ChannelManager(config, bus)
    manager.channels["websocket"] = channel
    connections = [_RecordingConnection(block_first_send=i == 0) for i in range(10)]
    for i, conn in enumerate(connections):
        channel._attach(cast(Any, conn), f"chat-{i}")
    dispatcher = asyncio.create_task(manager._dispatch_outbound())
    try:
        for text in ("first", "last"):
            for i in range(10):
                await bus.publish_outbound(_message(f"chat-{i}", text))
        await asyncio.wait_for(connections[0].send_started.wait(), 2)
        for conn in connections[1:]:
            assert await _next_text(conn) == "first"
            assert await _next_text(conn) == "last"
        assert connections[0].sent.empty()
        async with asyncio.timeout(2):
            while manager._outbound_tasks or bus.outbound_size:
                await asyncio.sleep(0)
        # The manager's send has finished; the physical transport still owns
        # its final frames. A shutdown idle check must include that second queue.
        assert channel.has_pending_delivery
        with pytest.raises(RuntimeBusyError):
            with bus.admission.pause_if_idle(lambda: False):
                pytest.fail("The blocked WebSocket transport was missed")
        assert not bus.admission.paused
        connections[0].release_send.set()
        assert await _next_text(connections[0]) == "first"
        assert await _next_text(connections[0]) == "last"
        async with asyncio.timeout(2):
            while manager.has_pending_delivery:
                await asyncio.sleep(0)
        with bus.admission.pause_if_idle(lambda: False):
            assert bus.admission.paused
    finally:
        dispatcher.cancel()
        await asyncio.gather(dispatcher, return_exceptions=True)
        for conn in connections:
            await channel._cleanup_connection(cast(Any, conn))
    assert not manager._outbound_tasks
    assert not manager._outbound_tails
    assert not channel._connection_outbound

    # 3. Slow TUI does not block a different topic.
    channel = _channel()
    slow, healthy = _RecordingConnection(block_first_send=True), _RecordingConnection()
    channel._attach(cast(Any, slow), "chat-slow")
    channel._attach(cast(Any, healthy), "chat-healthy")
    try:
        await asyncio.wait_for(channel.send(_message("chat-slow", "slow")), timeout=1)
        await asyncio.wait_for(slow.send_started.wait(), timeout=1)
        await asyncio.wait_for(channel.send(_message("chat-healthy", "healthy")), timeout=1)
        assert await _next_text(healthy) == "healthy"
        assert slow.sent.empty()
    finally:
        slow.release_send.set()
        await channel._cleanup_connection(cast(Any, slow))
        await channel._cleanup_connection(cast(Any, healthy))

    # 4. Slow TUI does not block same-topic fanout.
    channel = _channel()
    slow, healthy = _RecordingConnection(block_first_send=True), _RecordingConnection()
    channel._attach(cast(Any, slow), "chat-shared")
    channel._attach(cast(Any, healthy), "chat-shared")
    try:
        await asyncio.wait_for(channel.send(_message("chat-shared", "hello")), timeout=1)
        await asyncio.wait_for(slow.send_started.wait(), timeout=1)
        assert await _next_text(healthy) == "hello"
        assert slow.sent.empty()
    finally:
        slow.release_send.set()
        await channel._cleanup_connection(cast(Any, slow))
        await channel._cleanup_connection(cast(Any, healthy))

    # 5. Connection writer preserves frame order without concurrent sends.
    channel = _channel()
    connection = _RecordingConnection(block_first_send=True)
    channel._attach(cast(Any, connection), "chat-order")
    try:
        await channel.send(_message("chat-order", "one"))
        await asyncio.wait_for(connection.send_started.wait(), timeout=1)
        await channel.send(_message("chat-order", "two"))
        await channel.send(_message("chat-order", "three"))
        connection.release_send.set()
        assert [await _next_text(connection) for _ in range(3)] == ["one", "two", "three"]
        assert connection.max_active_sends == 1
    finally:
        connection.release_send.set()
        await channel._cleanup_connection(cast(Any, connection))


@pytest.mark.asyncio
async def test_outbound_backpressure_and_timeout_retirement_contracts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Delivery remains busy until timed-out transport is fully retired.
    with monkeypatch.context() as mp:
        mp.setattr(runtime, "_OUTBOUND_SEND_TIMEOUT_S", 0.02)
        channel = _channel()
        connection = _RecordingConnection(block_first_send=True, block_close=True)
        channel._attach(cast(Any, connection), "chat-retiring")
        try:
            await channel.send(_message("chat-retiring", "reply"))
            await asyncio.wait_for(connection.closed.wait(), 2)
            assert connection.send_cancelled.is_set()
            assert channel.has_pending_delivery
            connection.release_close.set()
            await asyncio.wait_for(_wait_for_retire_tasks(channel), 2)
            assert not channel.has_pending_delivery
        finally:
            connection.release_send.set()
            connection.release_close.set()
            await channel._cleanup_connection(cast(Any, connection))

    # 2. Full outbound frame queue disconnects only the slow TUI.
    with monkeypatch.context() as mp:
        mp.setattr(runtime, "_OUTBOUND_QUEUE_MAX_FRAMES", 2)
        mp.setattr(runtime, "_OUTBOUND_QUEUE_MAX_BYTES", 1024 * 1024)
        channel = _channel()
        slow, healthy = _RecordingConnection(block_first_send=True), _RecordingConnection()
        channel._attach(cast(Any, slow), "chat-shared")
        channel._attach(cast(Any, healthy), "chat-shared")
        try:
            for index in range(4):
                await channel.send(_message("chat-shared", str(index)))
                assert await _next_text(healthy) == str(index)
                if index == 0:
                    await asyncio.wait_for(slow.send_started.wait(), timeout=1)
            await asyncio.wait_for(slow.closed.wait(), timeout=1)
            await asyncio.wait_for(_wait_for_connection_cleanup(channel, slow), timeout=1)
            assert slow.close_calls == [(1013, "outbound queue full")]
            assert slow not in channel._conn_chats
            assert slow not in channel._subs["chat-shared"]
            assert healthy in channel._subs["chat-shared"]
        finally:
            slow.release_send.set()
            await channel._cleanup_connection(cast(Any, slow))
            await channel._cleanup_connection(cast(Any, healthy))

    # 3. Outbound byte budget disconnects oversized connection before any send.
    with monkeypatch.context() as mp:
        mp.setattr(runtime, "_OUTBOUND_QUEUE_MAX_BYTES", 64)
        channel = _channel()
        connection = _RecordingConnection()
        channel._attach(cast(Any, connection), "chat-large")
        try:
            await channel.send(_message("chat-large", "x" * 256))
            await asyncio.wait_for(connection.closed.wait(), timeout=1)
            await asyncio.wait_for(_wait_for_connection_cleanup(channel, connection), timeout=1)
            assert connection.send_calls == 0
            assert connection.close_calls == [(1013, "outbound queue full")]
        finally:
            await channel._cleanup_connection(cast(Any, connection))

    # 4. Send timeout retires only the slow connection.
    with monkeypatch.context() as mp:
        mp.setattr(runtime, "_OUTBOUND_SEND_TIMEOUT_S", 0.01)
        channel = _channel()
        slow, healthy = _RecordingConnection(block_first_send=True), _RecordingConnection()
        channel._attach(cast(Any, slow), "chat-shared")
        channel._attach(cast(Any, healthy), "chat-shared")
        try:
            await channel.send(_message("chat-shared", "hello"))
            assert await _next_text(healthy) == "hello"
            await asyncio.wait_for(slow.closed.wait(), timeout=1)
            await asyncio.wait_for(_wait_for_connection_cleanup(channel, slow), timeout=1)
            assert slow.close_calls == [(1013, "outbound send timeout")]
            assert slow not in channel._conn_chats
            assert healthy in channel._subs["chat-shared"]
        finally:
            slow.release_send.set()
            await channel._cleanup_connection(cast(Any, slow))
            await channel._cleanup_connection(cast(Any, healthy))

    # 5. Close timeout aborts transport and cleans up connection.
    with monkeypatch.context() as mp:
        mp.setattr(runtime, "_OUTBOUND_QUEUE_MAX_BYTES", 64)
        mp.setattr(runtime, "_OUTBOUND_CLOSE_TIMEOUT_S", 0.01)
        channel = _channel()
        connection = _RecordingConnection(block_close=True)
        channel._attach(cast(Any, connection), "chat-close-timeout")
        await channel.send(_message("chat-close-timeout", "x" * 256))
        await asyncio.wait_for(connection.closed.wait(), timeout=1)
        await asyncio.wait_for(_wait_for_connection_cleanup(channel, connection), timeout=1)
        connection.transport.abort.assert_called_once_with()
        assert connection not in channel._conn_chats

    # 6. Retirement contains command cleanup failures without leaking connection state.
    with monkeypatch.context() as mp:
        mp.setattr(runtime, "_OUTBOUND_QUEUE_MAX_BYTES", 64)
        channel = _channel()
        connection = _RecordingConnection()
        channel._attach(cast(Any, connection), "chat-cleanup-failure")
        channel._webui_connections.add(cast(Any, connection))
        mp.setattr(
            channel._commands,
            "cleanup_connection",
            AsyncMock(side_effect=RuntimeError("cleanup failed")),
        )
        await channel.send(_message("chat-cleanup-failure", "x" * 256))
        await asyncio.wait_for(_wait_for_retire_tasks(channel), timeout=1)
        assert connection.close_calls == [(1013, "outbound queue full")]
        assert connection not in channel._connection_outbound
        assert connection not in channel._conn_chats
        assert connection not in channel._webui_connections
        assert channel._subs == {}

    # 7. Normal cleanup can overlap connection retirement cleanly.
    with monkeypatch.context() as mp:
        mp.setattr(runtime, "_OUTBOUND_QUEUE_MAX_BYTES", 64)
        channel = _channel()
        connection = _RecordingConnection(block_close=True)
        channel._attach(cast(Any, connection), "chat-retire-race")
        await channel.send(_message("chat-retire-race", "x" * 256))
        await asyncio.wait_for(connection.closed.wait(), timeout=1)
        await asyncio.wait_for(channel._cleanup_connection(cast(Any, connection)), timeout=1)
        connection.release_close.set()
        await asyncio.wait_for(_wait_for_retire_tasks(channel), timeout=1)
        assert connection not in channel._connection_outbound
        assert connection not in channel._conn_chats
        assert channel._subs == {}


@pytest.mark.asyncio
async def test_connection_cleanup_stop_and_post_cleanup_guards(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Cleanup cancels blocked writer, discards pending frames, and is idempotent.
    channel = _channel()
    connection = _RecordingConnection(block_first_send=True)
    channel._attach(cast(Any, connection), "chat-cleanup")
    channel._conn_default[cast(Any, connection)] = "chat-cleanup"
    await channel.send(_message("chat-cleanup", "one"))
    await asyncio.wait_for(connection.send_started.wait(), timeout=1)
    await channel.send(_message("chat-cleanup", "two"))
    await asyncio.wait_for(channel._cleanup_connection(cast(Any, connection)), timeout=1)
    await channel._cleanup_connection(cast(Any, connection))
    assert connection.send_cancelled.is_set()
    assert connection not in channel._conn_chats
    assert connection not in channel._conn_default
    assert connection not in channel._connection_outbound
    assert channel._subs == {}

    # 2. stop() cancels connection writers and clears outbound maps.
    channel = _channel()
    connection = _RecordingConnection(block_first_send=True)
    channel._attach(cast(Any, connection), "chat-stop")
    await channel.send(_message("chat-stop", "one"))
    await asyncio.wait_for(connection.send_started.wait(), timeout=1)
    await asyncio.wait_for(channel.stop(), timeout=1)
    assert connection.send_cancelled.is_set()
    assert channel._connection_outbound == {}
    assert channel._outbound_retire_tasks == set()
    assert channel._subs == {}

    # 3. stop() cancels writers before waiting for the server task.
    channel = _channel()
    connection = _RecordingConnection(block_first_send=True)
    channel._attach(cast(Any, connection), "chat-stop-order")
    channel._running = True
    channel._stop_event = asyncio.Event()
    await channel.send(_message("chat-stop-order", "one"))
    await asyncio.wait_for(connection.send_started.wait(), timeout=1)

    async def _server_shutdown() -> None:
        assert channel._stop_event is not None
        await channel._stop_event.wait()
        await connection.send_cancelled.wait()

    channel._server_task = asyncio.create_task(_server_shutdown())
    await asyncio.wait_for(channel.stop(), timeout=1)
    assert connection.send_cancelled.is_set()
    assert channel._server_task is None

    # 4. Sending to, re-attaching, or dispatching a buffered envelope for a cleaned connection does not revive it.
    channel = _channel()
    connection = _RecordingConnection()
    channel._attach(cast(Any, connection), "chat-stale")
    await channel._cleanup_connection(cast(Any, connection))
    await channel._safe_send_to(cast(Any, connection), "stale")
    assert connection.send_calls == 0
    assert connection not in channel._connection_outbound

    channel._attach(cast(Any, connection), "chat-after-cleanup")
    assert connection not in channel._connection_outbound
    assert connection not in channel._conn_chats
    assert "chat-after-cleanup" not in channel._subs

    with monkeypatch.context() as mp:
        dispatch = AsyncMock()
        mp.setattr(channel._commands, "dispatch", dispatch)
        await channel._dispatch_envelope(cast(Any, connection), "client", {"type": "attach"})
        dispatch.assert_not_awaited()
        assert connection not in channel._connection_outbound

    # 5. Control broadcast cannot precede connection readiness.
    channel = _channel()
    unready = _RecordingConnection()
    channel._webui_connections.add(cast(Any, unready))
    await channel._send_event(cast(Any, unready), "session_updated", chat_id="chat")
    assert unready.send_calls == 0
    assert unready not in channel._connection_outbound


@pytest.mark.asyncio
async def test_history_recipient_snapshot_and_shell_output_rendering(
    history, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Message recipients are snapshotted before history append completes.
    channel = _channel(history.sessions)
    first_connection, late_connection = _RecordingConnection(), _RecordingConnection()
    channel._attach(cast(Any, first_connection), "chat-snapshot")
    first_message = await history.message(
        channel="websocket", chat_id="chat-snapshot", content="first",
    )
    append_started, release_append = asyncio.Event(), asyncio.Event()
    append_history = history.sessions.state.append_history

    async def blocked_append(*args, **kwargs):
        append_started.set()
        await release_append.wait()
        return await append_history(*args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(history.sessions.state, "append_history", blocked_append)
        sending = asyncio.create_task(channel.send(first_message))
        try:
            await asyncio.wait_for(append_started.wait(), timeout=1)
            channel._attach(cast(Any, late_connection), "chat-snapshot")
            release_append.set()
            await asyncio.wait_for(sending, timeout=1)
            assert await _next_text(first_connection) == "first"

            await channel.send(await history.message(
                channel="websocket", chat_id="chat-snapshot", content="second",
            ))
            assert await _next_text(first_connection) == "second"
            assert await _next_text(late_connection) == "second"
            assert late_connection.sent.empty()
            assert [record["text"] for record in history.read("websocket:chat-snapshot")] == [
                "first", "second",
            ]
        finally:
            release_append.set()
            await asyncio.gather(sending, return_exceptions=True)
            await channel._cleanup_connection(cast(Any, first_connection))
            await channel._cleanup_connection(cast(Any, late_connection))

    # 2. User shell output renders literally without changing regular command replies.
    output = "Path\n----\n  __pycache__\n```mermaid\nflowchart LR\n```\n![preview](local.png)\n"
    rewritten = output.replace("local.png", "/api/media/signed")
    for user_shell in (True, False):
        chat = f"shell-output-{user_shell}"
        channel = _channel(history.sessions)
        connection = _RecordingConnection()
        channel._attach(cast(Any, connection), chat)
        with monkeypatch.context() as mp:
            mp.setattr(channel.gateway.media, "rewrite_local_markdown_images", lambda _text, **_kw: rewritten)
            message = await history.message(
                channel="websocket", chat_id=chat, content=output,
                metadata={"render_as": "text", INBOUND_META_USER_SHELL: user_shell},
            )
            try:
                await channel.send(message)
                payload = json.loads(await asyncio.wait_for(connection.sent.get(), timeout=1))
                assert payload["text"] == (output if user_shell else rewritten)
                assert payload.get("render_as") == ("text" if user_shell else None)
                [persisted] = history.read(f"websocket:{chat}")
                assert persisted["event"] == "message"
                assert persisted["text"] == output
                assert persisted.get("render_as") == ("text" if user_shell else None)
                assert message.content == output
            finally:
                await channel._cleanup_connection(cast(Any, connection))


@pytest.mark.asyncio
async def test_ready_activity_group_commits_before_ordered_fanout(history, monkeypatch, tmp_path) -> None:
    from nanobot.bus.outbound_events import ProgressEvent, RetryStatusEvent, TurnEndEvent
    from nanobot.context_graph import graph_from_sources
    from nanobot.context_sources import PromptSource, PromptSourcesEvent
    from nanobot.events import ModelRequestEvent
    from nanobot.file_references import source_receipt
    from nanobot.providers.base import LLMUsage

    channel = _channel(history.sessions)
    manager = ChannelManager(
        Config.model_validate({"channels": {"websocket": {"enabled": False}}}), channel.bus,
        config_path=tmp_path / "config.json",
    )
    manager.channels["websocket"] = channel
    chat = "group-commit"
    metadata = await history.metadata(chat, {"webui_turn_id": "turn-group"})
    connection, late = _RecordingConnection(), _RecordingConnection()
    channel._attach(cast(Any, connection), chat)
    entered, release = [asyncio.Event(), asyncio.Event()], [asyncio.Event(), asyncio.Event()]
    append = history.sessions.state.append_history
    writes = []

    async def gated_append(key, facts, **kwargs):
        index = len(writes)
        writes.append(list(facts))
        if index < 2:
            entered[index].set()
            await release[index].wait()
        return await append(key, facts, **kwargs)

    monkeypatch.setattr(history.sessions.state, "append_history", gated_append)
    usage = LLMUsage.reported(input_tokens=100, output_tokens=20)
    source = PromptSource(tmp_path / "guide.md", "Guide content")
    graph = graph_from_sources([source_receipt(source.path, source.content)])
    await channel.send(OutboundMessage(
        "websocket", chat, "", metadata=metadata, event=PromptSourcesEvent((source,)),
    ))
    events = [
        ModelRequestEvent("request", "run", 1, "started"),
        RetryStatusEvent(state="cleared", attempt=1, max_attempts=None, error_kind="unknown"),
        ModelRequestEvent("request", "run", 2, "completed", usage=usage, round_usages=(usage,)),
        ProgressEvent(tool_hint=True, tool_events=[{"call_id": "tool", "name": "read", "phase": "start"}]),
        ProgressEvent(tool_events=[{"call_id": "tool", "name": "read", "phase": "end", "result": "complete"}]),
    ]
    try:
        await manager._queue_outbound(channel, OutboundMessage(
            "websocket", chat, "seed", metadata=metadata, event=ProgressEvent(content="seed"),
        ))
        await asyncio.wait_for(entered[0].wait(), 1)
        for event in events:
            await manager._queue_outbound(channel, OutboundMessage("websocket", chat, "", metadata=metadata, event=event))
        await manager._queue_outbound(channel, OutboundMessage("websocket", chat, "answer", metadata=metadata))
        await manager._queue_outbound(channel, OutboundMessage(
            "websocket", chat, "", metadata=metadata, event=TurnEndEvent(usage=usage),
        ))
        assert connection.sent.empty()
        release[0].set()
        await asyncio.wait_for(entered[1].wait(), 1)
        assert await _next_text(connection) == "seed"
        assert connection.sent.empty()
        assert [row["text"] for row in history.read(f"websocket:{chat}")] == ["seed"]
        channel._attach(cast(Any, late), chat)
        release[1].set()
        async with asyncio.timeout(2):
            while manager.has_pending_delivery:
                await asyncio.sleep(0)
        frames = [json.loads(connection.sent.get_nowait()) for _ in range(connection.sent.qsize())]
        assert [frame["event"] for frame in frames] == [
            "model_request", "retry_status", "model_request", "message", "message", "message", "turn_end", "session_updated",
        ]
        assert frames[2]["usage"] == usage.to_turn_dict()
        assert frames[0]["context_graph"] == frames[2]["context_graph"] == graph
        assert frames[4]["tool_events"][0]["result"] == "complete"
        assert [len(facts) for facts in writes] == [1, 4, 1, 1]
        durable = history.read(f"websocket:{chat}")
        assert [row["turn_seq"] for row in durable] == list(range(1, 8))
        assert durable[4]["tool_events"][0]["result"] == "complete"
        assert durable[-1]["event"] == "turn_end"
        assert all(row["context_graph"] == graph for row in durable if row["event"] == "model_request")
        late_frames = [json.loads(late.sent.get_nowait()) for _ in range(late.sent.qsize())]
        assert [frame["event"] for frame in late_frames] == ["message", "turn_end", "session_updated"]
        assert late_frames[0]["text"] == "answer"
    finally:
        for gate in release:
            gate.set()
        await manager.stop_all()


@pytest.mark.asyncio
async def test_session_generation_isolation_and_stream_handoff(
    history, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.bus.delivery import DeliveryRequest
    from nanobot.bus.outbound_events import ProgressEvent, StreamDeltaEvent, StreamEndEvent
    from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY

    # 1. Activity batches keep replaced session generations separate.
    batch_dir = tmp_path / "replaced_batch"
    batch_dir.mkdir()
    channel = _channel(history.sessions)
    manager = ChannelManager(
        Config.model_validate({"channels": {"websocket": {"enabled": False}}}), channel.bus,
        config_path=batch_dir / "config.json",
    )
    manager.channels["websocket"] = channel
    chat = "replaced-batch"
    key = f"websocket:{chat}"
    old = await history.metadata(chat, {"webui_turn_id": "reused-turn"})
    await history.sessions.state.reset(key)
    fresh = await history.metadata(chat, {"webui_turn_id": "reused-turn"})
    try:
        for metadata, prefix in ((old, "stale"), (fresh, "current")):
            for index in range(2):
                text = f"{prefix}-{index}"
                await manager._queue_outbound(channel, OutboundMessage(
                    "websocket", chat, text, metadata=metadata, event=ProgressEvent(content=text),
                ))
        async with asyncio.timeout(2):
            while manager.has_pending_delivery:
                await asyncio.sleep(0)
        assert [row["text"] for row in history.read(key)] == ["current-0", "current-1"]
    finally:
        await manager.stop_all()

    # 2. Streams wait for replacement and cannot repopulate retired text across coalescing boundaries.
    stream_dir = tmp_path / "stream_handoff"
    stream_dir.mkdir()
    channel = _channel(history.sessions)
    manager = ChannelManager(
        Config.model_validate({"channels": {"websocket": {"enabled": False}}}), channel.bus,
        config_path=stream_dir / "config.json",
    )
    manager.channels["websocket"] = channel
    chat = "stream-handoff"
    key = f"websocket:{chat}"
    connection = _RecordingConnection()
    channel._attach(cast(Any, connection), chat)
    old = await history.metadata(chat, {"webui_turn_id": "turn"})

    async def publish(text, event, metadata):
        await channel.bus.publish_outbound(OutboundMessage("websocket", chat, text, metadata=metadata, event=event))

    sending = asyncio.Event()
    send_once = manager._send_once

    async def observe_send(adapter, message):
        sending.set()
        await send_once(adapter, message)

    with monkeypatch.context() as mp:
        mp.setattr(manager, "_send_once", observe_send)
        dispatcher = asyncio.create_task(manager._dispatch_outbound())
        try:
            async with asyncio.timeout(5):
                async with channel._outbound.history_lock(chat):
                    await publish("in flight", StreamDeltaEvent(), old)
                    await sending.wait()
                    await history.sessions.state.reset(key)
                    fresh = await history.metadata(chat, {"webui_turn_id": "turn"})
                    await channel._commands.invalidate_history(chat)
                # Adjacent old/new chunks share the stream id, so coalescing also has to respect the boundary.
                await publish("obsolete", StreamDeltaEvent(), old)
                await publish("answer", StreamDeltaEvent(), fresh)
                await publish("discarded thought", ProgressEvent(reasoning_delta=True), old)
                await publish("thought", ProgressEvent(reasoning_delta=True), fresh)
                await publish("", ProgressEvent(reasoning_end=True), old)
                await publish("", ProgressEvent(reasoning_end=True), fresh)
                await publish("", StreamEndEvent(), old)
                await publish("!", StreamEndEvent(), fresh)
                await publish("", ProgressEvent(file_edit_events=[{"path": "discarded"}]), old)
                await channel.bus.publish_outbound(OutboundMessage(
                    "websocket", chat, "obsolete reply", metadata={"webui": True},
                    delivery=DeliveryRequest("old-run", key, old[HISTORY_GENERATION_METADATA_KEY]),
                ))
                await publish("reply", None, fresh)
                while manager.has_pending_delivery:
                    await asyncio.sleep(0)
            frames = [json.loads(connection.sent.get_nowait()) for _ in range(connection.sent.qsize())]
            assert [frame["event"] for frame in frames] == [
                "history_invalidated", "session_updated", "delta", "reasoning_delta", "reasoning_end", "stream_end", "message",
            ]
            assert [frame.get("text") for frame in frames[2:]] == ["answer", "thought", None, "answer!", "reply"]
            assert frames[0] == {"event": "history_invalidated", "chat_id": chat}
            assert [row["text"] for row in history.read(key)] == ["thought", "answer!", "reply"]
        finally:
            dispatcher.cancel()
            await asyncio.gather(dispatcher, return_exceptions=True)
            await manager.stop_all()


@pytest.mark.asyncio
async def test_activity_batch_cancellation_limits_and_fault_isolation(
    history, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.bus.outbound_events import ProgressEvent
    from nanobot.session import display_history
    from nanobot.webui import outbound_delivery

    # 1. Cancelled activity batch settles admitted write without live fanout.
    channel = _channel(history.sessions)
    chat = "cancelled-batch"
    metadata = await history.metadata(chat, {"webui_turn_id": "turn-cancel"})
    connection = _RecordingConnection()
    channel._attach(cast(Any, connection), chat)
    entered = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()
    append_store = history.sessions._store.append_history

    def gated_append(*args, **kwargs):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(2), "test did not release admitted write"
        return append_store(*args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(history.sessions._store, "append_history", gated_append)
        sending = asyncio.create_task(channel.send_batch([
            OutboundMessage("websocket", chat, text, metadata=metadata, event=ProgressEvent(content=text))
            for text in ("one", "two")
        ]))
        try:
            await asyncio.wait_for(entered.wait(), 1)
            sending.cancel()
            await asyncio.sleep(0)
            assert not sending.done()
            assert connection.sent.empty()
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await sending
            assert [row["text"] for row in history.read(f"websocket:{chat}")] == ["one", "two"]
            assert connection.sent.empty()
        finally:
            release.set()
            await asyncio.gather(sending, return_exceptions=True)
            await channel.stop()

    # 2. Activity batch byte limit splits writes while preserving large progress items.
    with monkeypatch.context() as mp:
        mp.setattr(outbound_delivery, "_ACTIVITY_BATCH_BYTES", 1024)
        channel = _channel(history.sessions)
        chat = "large-batch"
        metadata = await history.metadata(chat, {"webui_turn_id": "turn-large"})
        append = AsyncMock(wraps=history.sessions.state.append_history)
        mp.setattr(history.sessions.state, "append_history", append)
        texts = ["a" * 600, "b" * 1500, "c" * 100, "d" * 100]
        await channel.send_batch([
            OutboundMessage("websocket", chat, text, metadata=metadata, event=ProgressEvent(content=text))
            for text in texts
        ])
        assert [len(call.args[1]) for call in append.await_args_list] == [1, 1, 2]
        assert [row["text"] for row in history.read(f"websocket:{chat}")] == texts

    # 3. Oversized activity does not poison valid batch neighbors in history while still delivering live frames.
    with monkeypatch.context() as mp:
        mp.setattr(display_history, "MAX_HISTORY_FACT_BYTES", 1024)
        channel = _channel(history.sessions)
        chat = "invalid-batch-member"
        metadata = await history.metadata(chat, {"webui_turn_id": "turn-size"})
        connection = _RecordingConnection()
        channel._attach(cast(Any, connection), chat)
        texts = ["first", "x" * 1500, "last"]
        try:
            await channel.send_batch([
                OutboundMessage("websocket", chat, text, metadata=metadata, event=ProgressEvent(content=text))
                for text in texts
            ])
            assert [await _next_text(connection) for _ in texts] == texts
            assert [row["text"] for row in history.read(f"websocket:{chat}")] == ["first", "last"]
        finally:
            await channel.stop()

    # 4. Unencodable surrogate tool argument does not discard neighboring activity.
    channel = _channel(history.sessions)
    chat = "invalid-tool-argument"
    metadata = await history.metadata(chat, {"webui_turn_id": "turn-encoding"})
    connection = _RecordingConnection()
    channel._attach(cast(Any, connection), chat)
    # JSON decoding accepts this provider argument, but UTF-8 transport cannot.
    arguments = json.loads('{"query":"\\ud800"}')
    messages = [
        OutboundMessage("websocket", chat, "first", metadata=metadata, event=ProgressEvent(content="first")),
        OutboundMessage("websocket", chat, "", metadata=metadata, event=ProgressEvent(tool_events=[{
            "call_id": "bad", "name": "search", "phase": "start", "arguments": arguments,
        }])),
        OutboundMessage("websocket", chat, "last", metadata=metadata, event=ProgressEvent(content="last")),
    ]
    try:
        await channel.send_batch(messages)
        assert [await _next_text(connection) for _ in range(2)] == ["first", "last"]
        assert connection.sent.empty()
        assert [row["text"] for row in history.read(f"websocket:{chat}")] == ["first", "last"]
    finally:
        await channel.stop()


@pytest.mark.asyncio
async def test_context_observer_orders_reads_requests_and_compaction(history, tmp_path: Path) -> None:
    from nanobot.agent.tools.filesystem import ReadFileTool
    from nanobot.bus.outbound_events import ContextCompactionEvent, ProgressEvent, TurnEndEvent
    from nanobot.events import ModelRequestEvent
    from nanobot.webui.metadata import WEBUI_TURN_METADATA_KEY

    for batched in (False, True):
        case_dir = tmp_path / f"observed_{batched}"
        case_dir.mkdir()
        (case_dir / "guide.md").write_text("[Reference](reference.md)")
        result = await ReadFileTool(workspace=case_dir).execute(path="guide.md")
        tool = {"name": "read_file", "call_id": "read", "phase": "end",
                "arguments": {"path": "guide.md"}, "result": result}
        channel = _channel(history.sessions)
        chat = f"observed-context-{batched}"

        async def message(event, _chat=chat):
            return await history.message(
                channel="websocket", chat_id=_chat, content="", event=event,
                metadata={WEBUI_TURN_METADATA_KEY: "turn"},
            )

        events = [
            ModelRequestEvent("before", "run", 1, "started"),
            ProgressEvent(tool_events=[{**tool, "working_directory": str(case_dir)}]),
            ModelRequestEvent("after", "run", 2, "started"),
        ]
        messages = [await message(event) for event in events]
        if batched:
            await channel.send_batch(messages)
        else:
            for msg in messages:
                await channel.send(msg)
        requests = [row for row in history.read(f"websocket:{chat}") if row["event"] == "model_request"]
        assert requests[0]["context_graph"] == {"nodes": [], "edges": []}
        graph = requests[-1]["context_graph"]
        assert [(node["name"], node["state"]) for node in graph["nodes"]] == [
            ("guide.md", "loaded"), ("reference.md", "discovered"),
        ]
        # End-of-turn cleanup and a fresh delivery service must recover display state.
        await channel.send(await message(TurnEndEvent()))
        channel = _channel(history.sessions)
        await channel.send(await message(ContextCompactionEvent("failed", "failed")))
        await channel.send(await message(ModelRequestEvent("restored", "run", 3, "started")))
        requests = [row for row in history.read(f"websocket:{chat}") if row["event"] == "model_request"]
        assert requests[-1]["context_graph"] == graph
        await channel.send(await message(ContextCompactionEvent("done", "succeeded")))
        await channel.send(await message(ModelRequestEvent("reset", "run", 4, "started")))
        requests = [row for row in history.read(f"websocket:{chat}") if row["event"] == "model_request"]
        assert requests[-1]["context_graph"] == {"nodes": [], "edges": []}


@pytest.mark.asyncio
async def test_compaction_keeps_system_sources_and_rebuilt_prompt_in_graph(
    history, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.agent.context import ContextBuilder, TranscriptInput
    from nanobot.agent.runner import AgentRunner, AgentRunSpec
    from nanobot.bus.outbound_events import ProgressEvent
    from nanobot.events import EventSink, ModelRequestEvent
    from nanobot.providers.base import GenerationSettings, LLMProvider, LLMResponse, ToolCallRequest
    from nanobot.providers.compaction import NativeCompaction, ProviderCompactionEvents
    from nanobot.providers.openai_responses.state import (
        attach_responses_state,
        build_responses_compaction_state,
    )
    from nanobot.utils.llm_runtime import LLMRuntime
    from nanobot.webui.context_observer import ContextGraphObserver
    from nanobot.webui.context_source_hook import ContextSourceHook

    # 1. Local, native, and response compaction modes retain system sources and drop prior reads.
    for mode in ("local", "native", "response"):
        workspace = tmp_path / f"prompt-workspace-{mode}"
        workspace.mkdir()
        soul = workspace / "SOUL.md"
        soul.write_text("Be precise. [Old](old.md)" if mode == "local" else "Be precise. [Guide](guide.md)", encoding="utf-8")
        skill = workspace / "skills" / "review" / "SKILL.md"
        if mode == "local":
            skill.parent.mkdir(parents=True)
            skill.write_text("---\nname: review\ndescription: Review changes.\n---\n\n# Review workflow", encoding="utf-8")
        channel = _channel(history.sessions)
        chat = f"compacted-graph-{mode}"
        metadata = await history.metadata(chat, {"webui_turn_id": "turn"})
        connection = _RecordingConnection()
        channel._attach(cast(Any, connection), chat)

        async def send(event, _channel=channel, _chat=chat, _metadata=metadata):
            await _channel.send(OutboundMessage("websocket", _chat, "", metadata=_metadata, event=event))

        def read_event(name, call_id, _workspace=workspace):
            return ProgressEvent(tool_events=[{
                "name": "read_file", "phase": "end", "call_id": call_id,
                "arguments": {"path": str(_workspace / name)}, "result": "1| content",
            }])

        async def provider_call(
            _mode=mode, _connection=connection, _chat=chat, _metadata=metadata, **kwargs,
        ):
            assert "Be precise" in kwargs["messages"][0]["content"]
            response = LLMResponse(content="done")
            if _mode == "native":
                compaction = ProviderCompactionEvents(kwargs["provider_context"].events)
                event_id = await compaction.start("provider_native")
                state = build_responses_compaction_state(provider="codex", model="test", output_items=[
                    {"type": "compaction", "encrypted_content": "synthetic"},
                ])
                assert state is not None
                await compaction.accept(NativeCompaction(state, state, event_id), commit=None)
                response.provider_compaction_applied = True
                response.provider_compaction_state = state
                response.provider_compaction_scope = "prior_context"
                response.provider_compaction_event_id = event_id
                async with asyncio.timeout(2):
                    while True:
                        frame = json.loads(await _connection.sent.get())
                        if frame.get("event") == "context_compaction" and frame.get("phase") == "succeeded":
                            break
                graph = frame["context_graph"]
                assert {"SOUL.md", "guide.md"} <= {node["name"] for node in graph["nodes"]}
                assert "before.py" not in {node["name"] for node in graph["nodes"]}
                replay = history.build(f"websocket:{_chat}", include_model_requests=True)
                boundary = next(row for row in replay["events"] if row.get("event") == "context_compaction")
                assert boundary["context_graph"] == graph
                observer = ContextGraphObserver(history.sessions)
                assert await observer.snapshot(_chat, _metadata, persistent=True) == graph
            elif _mode == "local":
                assert "Summary of earlier work" in kwargs["messages"][0]["content"]
            else:
                attach_responses_state(response, provider="codex", model="test", input_items=[], output_items=[
                    {"type": "compaction", "encrypted_content": "synthetic"},
                ])
            return response

        provider = MagicMock()
        provider.chat_stream_with_retry = provider_call
        tools = MagicMock()
        tools.get_definitions.return_value = []
        events = EventSink(send)

        async def consolidate_history(_messages, _prefix, _soul=soul):
            _soul.write_text("Be precise. [Guide](guide.md)", encoding="utf-8")
            return "Summary of earlier work"

        try:
            await send(read_event("before.py", "before"))
            result = await AgentRunner().run(AgentRunSpec(
                initial_messages=None, tools=tools,
                runtime=LLMRuntime(provider=provider, model="test", generation=GenerationSettings(max_tokens=1000),
                                   context_window_tokens=8192 if mode == "local" else 128000),
                max_iterations=2, max_tool_result_chars=10000, workspace=workspace,
                transcript_input=TranscriptInput(
                    history=[{"role": "user", "content": "previous work " * 12000}] if mode == "local" else [],
                    current_message="hello $review" if mode == "local" else "hello",
                ),
                transcript_builder=partial(ContextBuilder(workspace).build_transcript, channel="websocket"),
                consolidate_history=consolidate_history, hook=ContextSourceHook(events), events=events,
            ))
            assert result.final_content == "done"
            records = history.read(f"websocket:{chat}")
            boundary = next(row for row in records if row.get("event") == "context_compaction" and row.get("phase") == "succeeded")
            if mode != "local":
                started = next(row for row in records if row.get("event") == "model_request" and row.get("phase") == "started")
                assert "before.py" in {node["name"] for node in started["context_graph"]["nodes"]}
            boundary_names = {node["name"] for node in boundary["context_graph"]["nodes"]}
            assert {"SOUL.md", "guide.md"} <= boundary_names
            assert "before.py" not in boundary_names
            assert "old.md" not in boundary_names
            completed = next(row for row in records if row.get("event") == "model_request" and row.get("phase") == "completed")
            names = {node["name"] for node in completed["context_graph"]["nodes"]}
            assert {"SOUL.md", "guide.md"} <= names
            if mode == "local":
                boundary_skill = next(node for node in boundary["context_graph"]["nodes"] if node["path"] == str(skill))
                request_skill = next(node for node in completed["context_graph"]["nodes"] if node["path"] == str(skill))
                assert boundary_skill["state"] == "discovered"
                assert request_skill["state"] == "loaded"
            assert {"source": str(soul), "target": str(workspace / "guide.md")} in completed["context_graph"]["edges"]
            if mode == "response":
                assert records.index(completed) < records.index(boundary)
            else:
                assert records.index(boundary) < records.index(completed)
                assert "before.py" not in names
            assert "old.md" not in names

            await send(read_event("after.py", "after"))
            request = ModelRequestEvent("next", "run-next", 1, "started")
            restored_channel = _channel(history.sessions)
            await restored_channel.send(OutboundMessage("websocket", chat, "", metadata=metadata, event=request))
            records = history.read(f"websocket:{chat}")
            latest = next(row for row in reversed(records) if row.get("event") == "model_request")
            names = {node["name"] for node in latest["context_graph"]["nodes"]}
            assert {"SOUL.md", "guide.md", "after.py"} <= names
            assert "before.py" not in names
        finally:
            await channel._cleanup_connection(cast(Any, connection))

    # 2. Local compaction after mid-turn prompt edit publishes rebuilt system graph before next request.
    workspace = tmp_path / "rebuilt-prompt-workspace"
    workspace.mkdir()
    soul = workspace / "SOUL.md"
    soul.write_text("[Old](old.md)", encoding="utf-8")
    channel = _channel(history.sessions)
    chat = "rebuilt-prompt"
    metadata = await history.metadata(chat, {"webui_turn_id": "turn"})

    async def send_rebuilt(event):
        await channel.send(OutboundMessage("websocket", chat, "", metadata=metadata, event=event))

    provider = MagicMock(spec=LLMProvider)
    provider.can_resume_conversation_state.return_value = False
    provider.supports_pre_request_compaction.return_value = False
    prompts: list[str] = []

    async def rebuilt_provider_call(**kwargs):
        prompts.append(kwargs["messages"][0]["content"])
        if len(prompts) == 1:
            return LLMResponse(content=None, tool_calls=[ToolCallRequest(id="edit", name="apply_patch", arguments={})])
        return LLMResponse(content="done")

    provider.chat_stream_with_retry = rebuilt_provider_call
    tools = MagicMock()
    tools.get_definitions.return_value = []

    async def apply_patch(*_args, **_kwargs):
        soul.write_text("[New](new.md)", encoding="utf-8")
        return "updated"

    tools.execute = AsyncMock(side_effect=apply_patch)

    def estimate(_provider, _model, messages, _tools):
        has_tool_result = any(message.get("role") == "tool" and message.get("content") == "updated" for message in messages)
        has_summary = any(message.get("role") == "system" and "Summary after compaction" in message.get("content", "") for message in messages)
        return (600 if has_tool_result and not has_summary else 100, "test-counter")

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.agent.context_governance.estimate_prompt_tokens_chain", estimate)
        events = EventSink(send_rebuilt)
        result = await AgentRunner().run(AgentRunSpec(
            initial_messages=None, tools=tools,
            runtime=LLMRuntime(provider=provider, model="test", generation=GenerationSettings(max_tokens=100),
                               context_window_tokens=1624),
            max_iterations=2, max_tool_result_chars=10000, workspace=workspace,
            transcript_input=TranscriptInput(history=[], current_message="update the prompt"),
            transcript_builder=partial(ContextBuilder(workspace).build_transcript, channel="websocket"),
            consolidate_history=AsyncMock(return_value="Summary after compaction"),
            hook=ContextSourceHook(events), events=events,
        ))
        assert result.final_content == "done"
        assert "[Old](old.md)" in prompts[0]
        assert "[New](new.md)" in prompts[1]
        records = history.read(f"websocket:{chat}")
        boundary = next(row for row in records if row.get("event") == "context_compaction" and row.get("phase") == "succeeded")
        request = next(row for row in reversed(records) if row.get("event") == "model_request" and row.get("phase") == "started")
        assert boundary["context_graph"] == request["context_graph"]
        names = {node["name"] for node in boundary["context_graph"]["nodes"]}
        assert "new.md" in names and "old.md" not in names
        replay = history.build(f"websocket:{chat}", include_model_requests=True)
        replay_boundary = next(row for row in replay["events"] if row.get("event") == "context_compaction")
        assert replay_boundary["context_graph"] == boundary["context_graph"]


@pytest.mark.asyncio
async def test_restored_system_sources_next_turn_and_out_of_turn_compaction(
    history, tmp_path: Path,
) -> None:
    from nanobot.bus.outbound_events import ProgressEvent, TurnEndEvent
    from nanobot.context_sources import PromptSource, PromptSourcesEvent
    from nanobot.events import AgentEvent, ContextCompactionEvent, ModelRequestEvent
    from nanobot.file_references import source_receipt

    # 1. Next turn replaces restored system sources without losing post-compaction reads across all batch/request combos.
    for request_after_read, batched in ((False, False), (False, True), (True, False), (True, True)):
        case_dir = tmp_path / f"restored_{request_after_read}_{batched}"
        case_dir.mkdir()
        channel = _channel(history.sessions)
        chat = f"restored-prompt-{request_after_read}-{batched}"
        first = await history.metadata(chat, {"webui_turn_id": "first"})
        second = await history.metadata(chat, {"webui_turn_id": "second"})
        soul = case_dir / "SOUL.md"
        old_prompt, new_prompt, read_content = "[Old](old.md)", "[New](new.md)", "[Post](post.md)"

        async def send(event, metadata, _channel=channel, _chat=chat):
            await _channel.send(OutboundMessage("websocket", _chat, "", metadata=metadata, event=event))

        def read(path, content, call_id):
            return ProgressEvent(tool_events=[{
                "name": "read_file", "phase": "end", "call_id": call_id,
                "arguments": {"path": str(path)}, "result": f"1| {content}",
            }])

        async def send_events(events, metadata, _channel=channel, _chat=chat, _batched=batched):
            messages = [OutboundMessage("websocket", _chat, "", metadata=metadata, event=event) for event in events]
            if _batched:
                await _channel.send_batch(messages)
            else:
                for message in messages:
                    await _channel.send(message)

        await send(PromptSourcesEvent((), (PromptSource(soul, old_prompt),)), first)
        await send_events([
            ModelRequestEvent("first", "run-first", 1, "started"),
            read(case_dir / "before.py", "old read", "before"),
        ], first)
        await send(ContextCompactionEvent("compact", "succeeded"), first)
        events: list[AgentEvent] = [read(soul, read_content, "after")]
        if request_after_read:
            events.append(ModelRequestEvent("after", "run-first", 2, "started"))
        await send_events(events, first)
        await send(TurnEndEvent(), first)

        await send(PromptSourcesEvent((), (PromptSource(soul, new_prompt),)), second)
        await send(ModelRequestEvent("second", "run-second", 1, "started"), second)
        records = history.read(f"websocket:{chat}")
        graph = next(row["context_graph"] for row in reversed(records) if row.get("event") == "model_request")
        nodes = {node["name"]: node for node in graph["nodes"]}
        assert {"SOUL.md", "new.md", "post.md"} <= nodes.keys()
        assert "old.md" not in nodes and "before.py" not in nodes
        assert nodes["SOUL.md"]["tokens"] == (
            source_receipt(soul, new_prompt)["tokens"] + source_receipt(soul, read_content)["tokens"]
        )
        assert {"source": str(soul), "target": str(case_dir / "new.md")} in graph["edges"]
        assert {"source": str(soul), "target": str(case_dir / "post.md")} in graph["edges"]

    # 2. Out-of-turn compaction (idle and manual) retains bootstrap system graph and clears prior reads.
    for reason in ("idle", "manual"):
        case_dir = tmp_path / f"out_of_turn_{reason}"
        case_dir.mkdir()
        channel = _channel(history.sessions)
        chat = f"{reason}-compact-graph"
        turn_meta = await history.metadata(chat, {"webui_turn_id": "turn-1"})
        compact_meta = await history.metadata(chat, {} if reason == "idle" else {"webui_turn_id": "turn-2"})
        soul = case_dir / "SOUL.md"
        read_file = case_dir / "notes.py"

        await channel.send(OutboundMessage(
            "websocket", chat, "", metadata=turn_meta,
            event=PromptSourcesEvent((), (PromptSource(soul, "Be concise. [Guide](guide.md)"),)),
        ))
        await channel.send(OutboundMessage(
            "websocket", chat, "", metadata=turn_meta,
            event=ProgressEvent(tool_events=[{
                "name": "read_file", "phase": "end", "call_id": "read-1",
                "arguments": {"path": str(read_file)}, "result": "1| print('hi')",
            }]),
        ))
        await channel.send(OutboundMessage(
            "websocket", chat, "", metadata=turn_meta,
            event=ModelRequestEvent("req-1", "run-1", 1, "completed", context_window_tokens=128000),
        ))
        await channel.send(OutboundMessage("websocket", chat, "", metadata=turn_meta, event=TurnEndEvent()))

        await channel.send(OutboundMessage(
            "websocket", chat, "", metadata=compact_meta,
            event=ContextCompactionEvent(f"{reason}-1", "succeeded", reason=reason),
        ))

        records = history.read(f"websocket:{chat}")
        boundary = next(row for row in records if row.get("event") == "context_compaction" and row.get("phase") == "succeeded")
        names = {node["name"] for node in boundary["context_graph"]["nodes"]}
        assert {"SOUL.md", "guide.md"} <= names
        assert "notes.py" not in names
        expected_tokens = sum(node["tokens"] for node in boundary["context_graph"]["nodes"] if node["state"] == "loaded")
        assert expected_tokens > 0
        assert boundary["context_snapshot"] == {
            "graph": boundary["context_graph"],
            "estimated_tokens": expected_tokens,
            "context_window_tokens": 128000,
        }

        replay = history.build(f"websocket:{chat}", include_model_requests=True)
        replay_boundary = next(row for row in replay["events"] if row.get("event") == "context_compaction")
        assert replay_boundary["context_graph"] == boundary["context_graph"]
        assert replay_boundary["context_snapshot"] == boundary["context_snapshot"]


@pytest.mark.parametrize("reason", ["manual", "idle"])
async def test_out_of_turn_compaction_refreshes_context_estimate(
    history, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reason: str,
) -> None:
    from agent.session_helpers import make_agent_loop, run_session

    from nanobot.bus.events import InboundMessage
    from nanobot.bus.outbound_events import ProgressEvent, TurnEndEvent
    from nanobot.context_sources import PromptSource, PromptSourcesEvent, record_source
    from nanobot.events import ModelRequestEvent
    from nanobot.file_references import source_receipt
    from nanobot.providers.base import GenerationSettings, LLMProvider, LLMResponse

    chat, window = "compact-estimate", 128_000
    key = f"websocket:{chat}"
    channel = _channel(history.sessions)
    provider = MagicMock(spec=LLMProvider, aclose=AsyncMock())
    provider.generation = GenerationSettings(max_tokens=100)

    async def summarize(**_kwargs):
        record_source(tmp_path / "archive-only.md", "Not part of the system prompt.")
        return LLMResponse(content="Summary.")

    provider.chat_stream_with_retry = AsyncMock(side_effect=summarize)
    memory = tmp_path / "memory" / "MEMORY.md"
    memory.parent.mkdir()
    old, new = "Old memory. " * 200, "Shorter memory."
    memory.write_text(old, encoding="utf-8")
    session = await history.sessions.state.get(key)
    session.add_message("user", "Remember this.")
    session.add_message("assistant", "Noted.")
    await history.sessions.state.finish_turn(session)
    metadata = await history.metadata(chat, {"webui_turn_id": "before-compact"})
    for event in (
        PromptSourcesEvent((), (PromptSource(memory, old),)),
        ProgressEvent(tool_events=[{
            "name": "read_file", "phase": "end", "call_id": "read",
            "arguments": {"path": str(tmp_path / "notes.py")}, "result": "1| print('old')",
        }]),
        ModelRequestEvent("req", "run", 1, "completed", context_window_tokens=window),
        TurnEndEvent(),
    ):
        await channel.send(OutboundMessage("websocket", chat, "", metadata=metadata, event=event))

    memory.write_text(new, encoding="utf-8")
    loop = make_agent_loop(
        bus=channel.bus, provider=provider, workspace=tmp_path, model="test",
        context_window_tokens=window, session_manager=history.sessions, session_ttl_minutes=1,
    )
    connection = _RecordingConnection()
    channel._attach(cast(Any, connection), chat)
    try:
        if reason == "manual":
            await run_session(loop, InboundMessage(
                "websocket", "user", chat, "/compact",
                metadata=await history.metadata(chat, {"webui_turn_id": "compact-turn"}),
            ))
        else:
            # Exercise the idle route without a timer or a live user turn.
            monkeypatch.setattr(loop.auto_compact, "_is_expired", lambda *_args: True)
            await loop.auto_compact._archive(key, runtime=loop.llm_runtime())
        while channel.bus.outbound_size:
            msg = await channel.bus.consume_outbound()
            if isinstance(msg.event, PromptSourcesEvent):
                assert msg.event.sources == ()
            assert not isinstance(msg.event, ModelRequestEvent)
            await channel.send(msg)
        while True:
            boundary = json.loads(await asyncio.wait_for(connection.sent.get(), timeout=2))
            if boundary.get("phase") == "succeeded":
                break
        assert boundary["event"] == "context_compaction" and boundary["reason"] == reason
        provider.chat_stream_with_retry.assert_awaited_once()
        assert new in provider.chat_stream_with_retry.call_args.kwargs["messages"][0]["content"]

        snapshot = boundary["context_snapshot"]
        nodes = {node["name"]: node for node in snapshot["graph"]["nodes"]}
        assert nodes["MEMORY.md"]["tokens"] == source_receipt(memory, new)["tokens"]
        assert "notes.py" not in nodes
        assert snapshot["estimated_tokens"] == sum(
            node["tokens"] for node in nodes.values() if node["state"] == "loaded"
        )
        assert snapshot["context_window_tokens"] == window
        [replayed] = [event for event in history.build(key)["events"] if event.get("phase") == "succeeded"]
        assert replayed["context_snapshot"] == snapshot
    finally:
        await channel._cleanup_connection(cast(Any, connection))
        await loop.aclose()


@pytest.mark.asyncio
async def test_outbound_markdown_images_use_per_chat_workspace_scope(tmp_path: Path) -> None:
    from nanobot.bus.outbound_events import StreamDeltaEvent, StreamEndEvent
    from nanobot.security.workspace_access import build_workspace_scope

    png_bytes = (
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01"
        b"\x00\x00\x00\x01\x08\x04\x00\x00\x00\xb5\x1c\x0c\x02"
        b"\x00\x00\x00\x0bIDATx\xdacd\xfc\xff\x1f\x00\x03\x03"
        b"\x02\x00\xef\xbf\xa7\xdb\x00\x00\x00\x00IEND\xaeB`\x82"
    )
    default_ws = tmp_path / "default_ws"
    project_b = tmp_path / "project_b"
    media_root = tmp_path / "media"
    default_ws.mkdir()
    project_b.mkdir()
    media_root.mkdir()
    (default_ws / "secret.png").write_bytes(png_bytes)
    (project_b / "diagram.png").write_bytes(png_bytes)

    sessions = SessionManager(default_ws, sessions_root=tmp_path / "sessions")
    bus = MessageBus()
    config = WebSocketConfig(enabled=True, allow_from=["*"], websocket_requires_token=False)
    gateway = build_gateway_services(
        config=config,
        bus=bus,
        session_manager=sessions,
        static_dist_path=None,
        workspace_path=default_ws,
        default_restrict_to_workspace=True,
        runtime_model_name=None,
        runtime_surface="webui",
        runtime_capabilities_overrides=None,
    )
    gateway.media._media_dir = lambda channel=None: media_root / (channel or "")
    channel = WebSocketChannel(config, bus, gateway=gateway)

    chat_id = "scoped-chat-b"
    scope_b = build_workspace_scope(project_b, "restricted", source_channel="websocket")
    await gateway.workspaces.persist_scope(chat_id, scope_b)

    connection = _RecordingConnection()
    channel._attach(cast(Any, connection), chat_id)
    text = (
        f"Default: ![secret](secret.png) ![abs]({default_ws / 'secret.png'})\n"
        "Project: ![diagram](diagram.png)"
    )
    try:
        # 1. Direct OutboundMessage delivery (_send_message)
        await channel.send(OutboundMessage(channel="websocket", chat_id=chat_id, content=text))
        msg_payload = json.loads(await asyncio.wait_for(connection.sent.get(), timeout=2))
        assert "![secret](secret.png)" in msg_payload["text"]
        assert f"![abs]({default_ws / 'secret.png'})" in msg_payload["text"]
        assert "![diagram](/api/media/" in msg_payload["text"]

        # 2. Streamed delivery (_send_delta + StreamEndEvent)
        await channel.send(OutboundMessage(
            channel="websocket", chat_id=chat_id, content=text,
            event=StreamDeltaEvent(stream_id="s1"),
        ))
        _delta_frame = json.loads(await asyncio.wait_for(connection.sent.get(), timeout=2))
        await channel.send(OutboundMessage(
            channel="websocket", chat_id=chat_id, content="",
            event=StreamEndEvent(stream_id="s1"),
        ))
        end_payload = json.loads(await asyncio.wait_for(connection.sent.get(), timeout=2))
        assert "![secret](secret.png)" in end_payload["text"]
        assert f"![abs]({default_ws / 'secret.png'})" in end_payload["text"]
        assert "![diagram](/api/media/" in end_payload["text"]

        ws_media_dir = media_root / "websocket"
        staged_names = [p.name for p in ws_media_dir.iterdir()] if ws_media_dir.exists() else []
        assert any(name.endswith("diagram.png") for name in staged_names)
        assert not any("secret.png" in name for name in staged_names)
    finally:
        await channel._cleanup_connection(cast(Any, connection))
        await sessions.state.aclose()
