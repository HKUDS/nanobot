from __future__ import annotations

import asyncio
from dataclasses import dataclass

import pytest

from nanobot.agent.turn_delivery import TurnDeliveryFactory, TurnRoute
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.notification_delivery import NOTIFICATION_AUDIENCES
from nanobot.bus.outbound_events import (
    FileEditEvent,
    ProgressEvent,
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
    outbound_message_for_event,
    replace_outbound_event,
)
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import (
    RuntimeEventContext,
    RuntimeEventPublisher,
    RuntimeModelChanged,
    SessionTurnPersisted,
    SessionTurnStarted,
    TurnCompleted,
    TurnRunStatusChanged,
    TurnRuntimeAdmitted,
)
from nanobot.events import AgentEvent, ContextCompactionEvent, EventSink, RetryWaitEvent
from nanobot.providers.base import LLMUsage
from nanobot.utils.progress_events import output_events
from nanobot.webui.outbound_wire import project_notification


async def test_message_bus_dispatch_isolation_ordering_and_draining():
    bus = MessageBus()
    entered, release = asyncio.Event(), asyncio.Event()

    async def observe(event):
        entered.set()
        await release.wait()

    bus.subscribe(observe, RuntimeModelChanged)
    dispatch = asyncio.create_task(bus.publish(RuntimeModelChanged("model", None)))
    try:
        await asyncio.wait_for(entered.wait(), timeout=1)
        await asyncio.wait_for(
            bus.publish_event(ProgressEvent(content="working"), channel="cli", chat_id="other"),
            timeout=1,
        )
        message = await asyncio.wait_for(bus.consume_outbound(), timeout=1)
        assert (message.chat_id, message.content) == ("other", "working")
        assert not dispatch.done()
    finally:
        release.set()
        await dispatch

    bus = MessageBus()
    seen: list[object] = []

    def first(event):
        disconnect()

    bus.subscribe(first)
    disconnect = bus.subscribe(seen.append)
    await bus.publish(RuntimeModelChanged("model", None))
    disconnect()
    assert seen == []

    bus = MessageBus()
    entered, release = asyncio.Event(), asyncio.Event()
    order: list[str] = []

    async def slow(event):
        entered.set()
        await release.wait()
        order.append("first")

    bus.subscribe(slow)
    bus.subscribe(lambda event: order.append("second"))
    task = asyncio.create_task(bus.publish(RuntimeModelChanged("model", None)))
    await entered.wait()
    assert not task.done()
    assert order == []
    release.set()
    await task
    assert order == ["first", "second"]

    release.clear()
    entered.clear()
    task = asyncio.create_task(bus.publish(RuntimeModelChanged("model", None)))
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert order == ["first", "second"]

    bus = MessageBus()
    entered, release = asyncio.Event(), asyncio.Event()
    models: list[str] = []

    async def slow_model(event):
        entered.set()
        await release.wait()
        models.append(event.model)

    bus.subscribe(slow_model, RuntimeModelChanged)
    task = bus.publish_nowait(RuntimeModelChanged("model", None))
    assert task is not None
    assert not entered.is_set()
    await entered.wait()
    draining = asyncio.create_task(bus.drain())
    assert models == []
    release.set()
    await draining
    assert task.done()
    assert models == ["model"]
    await bus.drain()

    bus = MessageBus()
    quick = bus.publish_nowait(RuntimeModelChanged("model", None))
    await asyncio.sleep(0)
    assert quick is not None and quick.done()
    await bus.drain()
    assert not bus._pending


@pytest.mark.asyncio
async def test_runtime_event_bus_subscription_filtering() -> None:
    bus = MessageBus()
    typed_seen: list[str] = []
    any_seen: list[str] = []

    async def handle_run_status(event: TurnRunStatusChanged) -> None:
        typed_seen.append(event.status)

    def handle_any(event) -> None:
        any_seen.append(type(event).__name__)

    bus.subscribe(handle_run_status, TurnRunStatusChanged)
    bus.subscribe(handle_any)

    await bus.publish(RuntimeModelChanged(model="m", model_preset=None))
    await bus.publish(
        TurnRunStatusChanged(
            context=RuntimeEventContext(
                channel="cli",
                chat_id="direct",
                session_key="cli:direct",
            ),
            status="running",
        )
    )

    assert typed_seen == ["running"]
    assert any_seen == ["RuntimeModelChanged", "TurnRunStatusChanged"]


@pytest.mark.asyncio
async def test_runtime_event_publisher_lifecycle_and_metadata() -> None:
    bus = MessageBus()
    seen: list[object] = []
    publisher = RuntimeEventPublisher(bus)
    msg = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat-a",
        content="hello",
        metadata={"trace_id": "turn-1"},
    )
    bus.subscribe(seen.append)

    await publisher.session_turn_started(msg, "websocket:chat-a")
    await publisher.run_status_changed(msg, "websocket:chat-a", "running", started_at=12.5)
    started, running = seen[0], seen[1]
    assert isinstance(started, SessionTurnStarted)
    assert started.context.channel == "websocket"
    assert started.context.chat_id == "chat-a"
    assert started.context.session_key == "websocket:chat-a"
    assert started.context.metadata == {"trace_id": "turn-1"}
    assert started.context.metadata is not msg.metadata
    assert isinstance(running, TurnRunStatusChanged)
    assert running.status == "running"
    assert running.started_at == 12.5

    seen.clear()
    publisher.record_turn_runtime("cli:direct", "runtime")
    publisher.record_turn_latency("cli:direct", 123)
    first_round = LLMUsage.reported(input_tokens=40, output_tokens=2)
    second_round = LLMUsage.reported(input_tokens=60, output_tokens=3)
    publisher.record_turn_usage("cli:direct", [first_round, second_round])

    await publisher.turn_completed(
        channel="cli",
        chat_id="direct",
        session_key="cli:direct",
        metadata={"source": "test"},
        outcome="failed",
        failure_kind="model",
        failure_error_kind="billing",
    )
    await publisher.turn_completed(
        channel="cli",
        chat_id="direct",
        session_key="cli:direct",
        metadata=None,
    )
    first, second = seen[0], seen[1]
    assert isinstance(first, TurnCompleted)
    assert first.context.metadata == {"source": "test"}
    assert first.latency_ms == 123
    assert first.runtime == "runtime"
    assert first.usage == first_round + second_round
    assert first.round_usages == (first_round, second_round)
    assert first.outcome == "failed"
    assert first.failure_kind == "model"
    assert first.failure_error_kind == "billing"
    assert isinstance(second, TurnCompleted)
    assert second.latency_ms is None
    assert second.runtime is None
    assert second.usage is None

    seen.clear()
    runtime = object()
    await publisher.turn_runtime_admitted(msg, "websocket:chat-a", runtime)  # type: ignore[arg-type]
    await publisher.turn_completed(
        channel="websocket",
        chat_id="chat-a",
        session_key="websocket:chat-a",
        metadata=None,
    )
    admitted, completed = seen[0], seen[1]
    assert isinstance(admitted, TurnRuntimeAdmitted)
    assert admitted.runtime is runtime
    assert admitted.context.chat_id == "chat-a"
    assert isinstance(completed, TurnCompleted)
    assert completed.runtime is runtime

    persisted_seen: list[object] = []
    bus.subscribe(persisted_seen.append, SessionTurnPersisted)
    sdk_msg = InboundMessage(
        channel="sdk",
        sender_id="alice",
        chat_id="chat-a",
        content="hello",
        metadata={"internal": "routing"},
    )
    await publisher.session_turn_persisted(
        sdk_msg,
        "sdk:chat-a",
        turn_id="turn-1",
        attributes={"tenant": "acme"},
    )
    event = persisted_seen[0]
    assert isinstance(event, SessionTurnPersisted)
    assert event.context.session_key == "sdk:chat-a"
    assert event.context.metadata == {"internal": "routing"}
    assert event.context.attributes == {"tenant": "acme"}
    assert event.turn_id == "turn-1"
    assert event.sender_id == "alice"


async def test_event_sink_and_scoped_delivery_lifecycle():
    async def broken(event):
        raise ValueError("observer failed")

    await EventSink(broken).emit(AgentEvent())

    async def cancelled(event):
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        await EventSink(cancelled).emit(AgentEvent())

    bus = MessageBus()
    delivery = TurnDeliveryFactory(bus).create(
        InboundMessage(
            channel="websocket",
            sender_id="u",
            chat_id="chat",
            content="",
            metadata={"_wants_stream": True, "origin_message_id": "original"},
        ),
        "websocket:chat",
        enable_stream=True,
    )
    events = [
        ProgressEvent(content="thinking"),
        FileEditEvent(file_edit_events=[{"phase": "start", "path": "a.py"}]),
        StreamDeltaEvent(content="first"),
        StreamEndEvent(resuming=True, merge_next=True),
        StreamDeltaEvent(content="tail"),
    ]
    for event in events:
        await delivery.events.emit(event)
    await delivery.abort_stream()
    messages = [bus.outbound.get_nowait() for _ in range(6)]
    assert [message.content for message in messages] == ["thinking", "", "first", "", "tail", ""]
    assert all(message.chat_id == "chat" for message in messages)
    assert all(message.metadata["origin_message_id"] == "original" for message in messages)
    streams = [message.event for message in messages[2:]]
    assert all(isinstance(event, StreamDeltaEvent | StreamEndEvent) for event in streams)
    assert len({event.stream_id for event in streams}) == 1
    assert isinstance(streams[-1], StreamEndEvent)
    assert streams[-1].merge_next is False
    await delivery.abort_stream()
    assert bus.outbound.empty()

    bus2 = MessageBus()
    quiet = TurnDeliveryFactory(bus2, lambda *_: TurnRoute("websocket", "chat")).create(
        InboundMessage(channel="system", sender_id="job", chat_id="websocket:chat", content=""),
        "websocket:chat",
    )
    assert quiet.events.accepts(ContextCompactionEvent)
    assert not quiet.events.accepts(FileEditEvent)

    received = []

    async def text_only(content, *, tool_hint=False):
        received.append(content)

    adapted = output_events(default=quiet.events, on_progress=text_only)
    assert adapted.accepts(ProgressEvent)
    assert not adapted.accepts(FileEditEvent)
    await adapted.emit(ProgressEvent(content="working"))
    await adapted.emit(ContextCompactionEvent("compact", "succeeded"))
    assert received == ["working"]
    assert bus2.outbound.get_nowait().event == ContextCompactionEvent("compact", "succeeded")

    bus3 = MessageBus()
    metadata = {"slack": {"thread_ts": "original"}}
    delivery3 = TurnDeliveryFactory(bus3).create(
        InboundMessage(channel="slack", sender_id="u", chat_id="chat", content="", metadata=metadata),
        "slack:chat",
    )
    metadata["slack"]["thread_ts"] = "moved"
    for phase in ("started", "succeeded"):
        await delivery3.events.emit(ContextCompactionEvent("c1", phase))
    for phase in ("started", "succeeded"):
        message = bus3.outbound.get_nowait()
        assert message.metadata == {"slack": {"thread_ts": "original"}}
        assert message.event == ContextCompactionEvent("c1", phase)
    assert bus3.outbound.empty()


async def test_event_audience_and_compaction_delivery(monkeypatch):
    @dataclass(frozen=True)
    class RetryStatus(AgentEvent):
        state: str = "waiting"
        attempt: int = 1

    bus = MessageBus()
    delivery = TurnDeliveryFactory(bus).create(
        InboundMessage(channel="websocket", sender_id="u", chat_id="chat", content=""),
        "websocket:chat",
    )
    event = RetryStatus()
    await delivery.events.emit(event)
    assert bus.outbound.empty()
    assert project_notification("chat", event) is None

    with monkeypatch.context() as mp:
        mp.setitem(NOTIFICATION_AUDIENCES, RetryStatus, "interactive")
        await delivery.events.emit(event)
        assert bus.outbound.get_nowait().event is event
        assert project_notification("chat", event) is None

    bg_bus = MessageBus()
    bg_delivery = TurnDeliveryFactory(bg_bus, lambda *_: TurnRoute("websocket", "chat")).create(
        InboundMessage(channel="system", sender_id="job", chat_id="websocket:chat", content=""),
        "websocket:chat",
    )
    await bg_delivery.events.emit(RetryWaitEvent("waiting"))
    assert bg_bus.outbound.empty()
    compaction = ContextCompactionEvent("c1", "cancelled")
    await bg_delivery.events.emit(compaction)
    assert bg_bus.outbound.get_nowait().event is compaction

    for channel in ("websocket", "cli", "slack", "custom"):
        ch_bus = MessageBus()
        ch_delivery = TurnDeliveryFactory(ch_bus).create(
            InboundMessage(channel=channel, sender_id="u", chat_id="chat", content=""),
            f"{channel}:chat",
        )
        await ch_delivery.events.emit(ContextCompactionEvent("auto", "succeeded"))
        assert ch_bus.outbound.get_nowait().event == ContextCompactionEvent("auto", "succeeded")

        notified = ContextCompactionEvent("notified", "succeeded", notify=True)
        await ch_delivery.events.emit(notified)
        assert ch_bus.outbound.get_nowait().event is notified

    for phase in ("started", "succeeded", "failed", "cancelled"):
        projection = project_notification("chat", ContextCompactionEvent("c1", phase))
        assert projection is not None, f"missing projection for phase={phase}"
        assert projection.deliver_offline
        assert projection.attach_turn_metadata
        assert projection.persistence == ("transient" if phase == "started" else "turn_activity")


async def test_bus_event_routing_and_text_fallback():
    @dataclass(frozen=True)
    class JobFinished(AgentEvent):
        job_id: str

    for channel in ("websocket", "cli", "slack", "custom"):
        bus = MessageBus()
        text = OutboundMessage(channel=channel, chat_id="chat", content="hello")
        event = JobFinished("job-1")
        await bus.publish_outbound(text)
        await bus.publish_event(event, channel=channel, chat_id="chat", metadata={"thread": "1"})
        assert await bus.consume_outbound() is text
        assert text.event is None
        delivered = await bus.consume_outbound()
        assert (delivered.channel, delivered.chat_id) == (channel, "chat")
        assert delivered.event is event
        assert delivered.content == ""
        assert delivered.metadata == {"thread": "1"}
        assert bus.outbound.empty()

    fallback_bus = MessageBus()
    retry_event = RetryWaitEvent("waiting")
    await fallback_bus.publish_event(retry_event, channel="slack", chat_id="chat")
    delivered_retry = await fallback_bus.consume_outbound()
    assert delivered_retry.event is retry_event
    assert delivered_retry.content == "waiting"


def test_compaction_events_have_readable_channel_fallbacks() -> None:
    for event, expected in [
        (ContextCompactionEvent("1", "started"), "Compressing context…"),
        (ContextCompactionEvent("1", "succeeded"), "Context compacted."),
        (ContextCompactionEvent("1", "failed"), "Unable to compact context."),
        (ContextCompactionEvent("1", "cancelled"), "Context compaction cancelled."),
    ]:
        msg = outbound_message_for_event(channel="cli", chat_id="direct", event=event)
        assert msg.content == expected
        assert msg.event is event


def test_progress_event_lives_on_outbound_message_event_field() -> None:
    tool_events = [{"phase": "start", "name": "read_file"}]
    file_edit_events = [{"phase": "end", "path": "app.py"}]

    msg = outbound_message_for_event(
        channel="websocket",
        chat_id="chat-1",
        event=ProgressEvent(
            content="working",
            tool_hint=True,
            reasoning_delta=True,
            stream_id="r1",
            tool_events=tool_events,
            file_edit_events=file_edit_events,
        ),
        metadata={"origin_message_id": "m1"},
    )

    assert msg.content == "working"
    assert msg.metadata == {"origin_message_id": "m1"}

    event = msg.event
    assert isinstance(event, ProgressEvent)
    assert event.content == "working"
    assert event.tool_hint is True
    assert event.reasoning_delta is True
    assert event.stream_id == "r1"
    assert event.tool_events == tool_events
    assert event.file_edit_events == file_edit_events


def test_replace_outbound_event_keeps_routing_metadata() -> None:
    msg = outbound_message_for_event(
        channel="websocket",
        chat_id="chat-1",
        event=StreamDeltaEvent(content="hello", stream_id="s1"),
        metadata={"message_id": "m1"},
    )

    updated = replace_outbound_event(
        msg,
        StreamEndEvent(stream_id="s1", resuming=True, merge_next=True),
        content="hello world",
    )

    assert updated.content == "hello world"
    assert updated.metadata == {"message_id": "m1"}
    assert isinstance(updated.event, StreamEndEvent)
    assert updated.event.stream_id == "s1"
    assert updated.event.resuming is True
    assert updated.event.merge_next is True


def test_streamed_response_event_keeps_final_content_outside_event_payload() -> None:
    msg = outbound_message_for_event(
        channel="cli",
        chat_id="direct",
        event=StreamedResponseEvent(),
        content="final answer",
    )

    assert msg.content == "final answer"
    assert isinstance(msg.event, StreamedResponseEvent)
