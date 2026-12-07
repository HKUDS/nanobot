import asyncio

import pytest

from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import ProgressEvent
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
from nanobot.providers.base import LLMUsage


async def test_message_bus_dispatch_isolation_ordering_and_draining():
    # Local state subscriber does not block routed outbound delivery.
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

    # Disconnect skips a handler in an existing dispatch snapshot.
    bus = MessageBus()
    seen: list[object] = []

    def first(event):
        disconnect()

    bus.subscribe(first)
    disconnect = bus.subscribe(seen.append)
    await bus.publish(RuntimeModelChanged("model", None))
    disconnect()
    assert seen == []

    # Awaited dispatch preserves order and propagates cancellation.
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

    # Scheduled dispatch is owned and can be drained.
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

    # Drain finishes cleanly when dispatch completed before its cleanup callback.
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
    # Context construction from InboundMessage copies metadata.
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

    # Turn metadata is consumed once on turn_completed.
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

    # Admitted runtime is exposed on both TurnRuntimeAdmitted and TurnCompleted.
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

    # Persisted turn emits turn_id, sender_id, metadata, and attributes.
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
