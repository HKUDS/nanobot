import asyncio
from dataclasses import dataclass

import pytest
from agent.session_helpers import attach_delivery_router

from nanobot.agent.turn_events import TurnEventEmitter
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.notification_delivery import NOTIFICATION_AUDIENCES
from nanobot.bus.outbound_events import (
    FileEditEvent,
    ProgressEvent,
    StreamDeltaEvent,
    StreamEndEvent,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels.delivery_router import TurnRoute
from nanobot.events import AgentEvent, ContextCompactionEvent, EventSink, RetryWaitEvent
from nanobot.utils.progress_events import output_events
from nanobot.webui.outbound_wire import project_notification


async def test_event_sink_and_scoped_delivery_lifecycle():
    # Sink isolates regular observer failures but propagates asyncio.CancelledError.
    async def broken(event):
        raise ValueError("observer failed")

    await EventSink(broken).emit(AgentEvent())

    async def cancelled(event):
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        await EventSink(cancelled).emit(AgentEvent())

    # Scoped output preserves routing, origin metadata, and stream segment ownership.
    bus = MessageBus()
    attach_delivery_router(bus)
    delivery = TurnEventEmitter.for_turn(
        bus,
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

    # Consumer capability survives callback adaptation.
    bus2 = MessageBus()
    attach_delivery_router(bus2, route_policy=lambda *_: TurnRoute("websocket", "chat"))
    quiet = TurnEventEmitter.for_turn(
        bus2,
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

    # Scope snapshots route metadata and queues events in order even if caller mutates input dict.
    bus3 = MessageBus()
    attach_delivery_router(bus3)
    metadata = {"slack": {"thread_ts": "original"}}
    delivery3 = TurnEventEmitter.for_turn(
        bus3,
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
    # New internal event is suppressed until explicitly registered in NOTIFICATION_AUDIENCES.
    @dataclass(frozen=True)
    class RetryStatus(AgentEvent):
        state: str = "waiting"
        attempt: int = 1

    bus = MessageBus()
    attach_delivery_router(bus)
    delivery = TurnEventEmitter.for_turn(
        bus,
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

    # Background scope keeps retry quiet while still delivering compaction events.
    bg_bus = MessageBus()
    attach_delivery_router(bg_bus, route_policy=lambda *_: TurnRoute("websocket", "chat"))
    bg_delivery = TurnEventEmitter.for_turn(
        bg_bus,
        InboundMessage(channel="system", sender_id="job", chat_id="websocket:chat", content=""),
        "websocket:chat",
    )
    await bg_delivery.events.emit(RetryWaitEvent("waiting"))
    assert bg_bus.outbound.empty()
    compaction = ContextCompactionEvent("c1", "cancelled")
    await bg_delivery.events.emit(compaction)
    assert bg_bus.outbound.get_nowait().event is compaction

    # Automatic and manual compaction events are delivered across all channel types.
    for channel in ("websocket", "cli", "slack", "custom"):
        ch_bus = MessageBus()
        attach_delivery_router(ch_bus)
        ch_delivery = TurnEventEmitter.for_turn(
            ch_bus,
            InboundMessage(channel=channel, sender_id="u", chat_id="chat", content=""),
            f"{channel}:chat",
        )
        await ch_delivery.events.emit(ContextCompactionEvent("auto", "succeeded"))
        assert ch_bus.outbound.get_nowait().event == ContextCompactionEvent("auto", "succeeded")

        notified = ContextCompactionEvent("notified", "succeeded", notify=True)
        await ch_delivery.events.emit(notified)
        assert ch_bus.outbound.get_nowait().event is notified

    # Compaction durability projection is independent of subscribers across all phases.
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

    # Events with text fallback preserve content when published through the bus.
    fallback_bus = MessageBus()
    retry_event = RetryWaitEvent("waiting")
    await fallback_bus.publish_event(retry_event, channel="slack", chat_id="chat")
    delivered_retry = await fallback_bus.consume_outbound()
    assert delivered_retry.event is retry_event
    assert delivered_retry.content == "waiting"
