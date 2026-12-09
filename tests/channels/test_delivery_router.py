from __future__ import annotations

from pathlib import Path

import pytest

from nanobot.agent.turn_events import TurnEventEmitter, session_event_sink
from nanobot.bus.delivery import DELIVERY_RUN_META
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import (
    ContextCompactionEvent,
    StreamDeltaEvent,
    StreamEndEvent,
    TurnFailureNotice,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels.delivery_router import (
    CliDeliveryPolicy,
    DefaultChannelDeliveryPolicy,
    SessionDeliveryRouter,
)
from nanobot.channels.route_store import SessionRoute, SessionRouteStore
from nanobot.events import RetryStatusEvent
from nanobot.session.webui_turns import WebuiTurnRoutePolicy


@pytest.mark.asyncio
async def test_multi_subscriber_session_fanout_and_policy_isolation(tmp_path: Path) -> None:
    bus = MessageBus()
    store = SessionRouteStore(tmp_path / "delivery" / "routes.sqlite3")
    router = SessionDeliveryRouter(
        bus,
        route_store=store,
        policies=[WebuiTurnRoutePolicy(), CliDeliveryPolicy(), DefaultChannelDeliveryPolicy()],
    )

    session_key = "telegram:1001"
    # Attach a live WebUI observer to a Telegram session (1:N observation).
    unsub = router.subscribe_session(
        session_key,
        SessionRoute(
            channel="websocket",
            chat_id="mirror-1001",
            metadata={"_wants_stream": True},
            route_id="observer-webui",
            interactive=True,
        ),
    )

    with router.connected():
        inbound = InboundMessage(
            channel="telegram",
            sender_id="alice",
            chat_id="1001",
            content="hello",
            metadata={"message_thread_id": 7, "_wants_stream": True, DELIVERY_RUN_META: "run-cron-1"},
        )
        turn = TurnEventEmitter.for_turn(bus, inbound, session_key, enable_stream=True)
        await turn.bind_session_generation("gen-1")
        turn.remember_session_route()

        # Interactive-only events reach the WebUI observer but NOT Telegram.
        assert turn.events.accepts(RetryStatusEvent)
        await turn.events.emit(RetryStatusEvent("waiting", 1, 3, "connection"))
        retry_out = bus.outbound.get_nowait()
        assert (retry_out.channel, retry_out.chat_id) == ("websocket", "mirror-1001")
        assert bus.outbound.empty()

        # Stream deltas fan out to both Telegram and the WebUI observer.
        await turn.events.emit(StreamDeltaEvent("Hi "))
        await turn.events.emit(StreamEndEvent())
        stream_msgs = [bus.outbound.get_nowait() for _ in range(4)]
        assert [(m.channel, m.chat_id) for m in stream_msgs] == [
            ("telegram", "1001"),
            ("websocket", "mirror-1001"),
            ("telegram", "1001"),
            ("websocket", "mirror-1001"),
        ]

        # Final reply fans out to both, while scheduled DeliveryRequest attaches ONLY to primary.
        await turn.complete(
            OutboundMessage(channel="telegram", chat_id="1001", content="Hi there"),
            publish_completion=True,
        )
        reply_msgs = [bus.outbound.get_nowait() for _ in range(2)]
        assert [(m.channel, m.chat_id, m.content) for m in reply_msgs] == [
            ("telegram", "1001", "Hi there"),
            ("websocket", "mirror-1001", "Hi there"),
        ]
        assert reply_msgs[0].delivery is not None and reply_msgs[0].delivery.run_id == "run-cron-1"
        assert reply_msgs[1].delivery is None

        # Idle compaction fans out to both persisted Telegram route and live WebUI observer.
        idle = session_event_sink(bus, session_key, generation="gen-1")
        await idle.emit(ContextCompactionEvent("cmp-1", "succeeded"))
        idle_msgs = [bus.outbound.get_nowait() for _ in range(2)]
        assert [(m.channel, m.chat_id) for m in idle_msgs] == [
            ("telegram", "1001"),
            ("websocket", "mirror-1001"),
        ]

        # Unsubscribing stops mirror fan-out cleanly.
        unsub()
        idle2 = session_event_sink(bus, session_key, generation="gen-1")
        await idle2.emit(ContextCompactionEvent("cmp-2", "succeeded"))
        only_primary = bus.outbound.get_nowait()
        assert (only_primary.channel, only_primary.chat_id) == ("telegram", "1001")
        assert bus.outbound.empty()
        await turn.idle()


@pytest.mark.asyncio
async def test_cli_policy_emits_empty_reply_unblock_and_im_channels_do_not() -> None:
    for channel, expects_empty in (("cli", True), ("telegram", False), ("websocket", False)):
        bus = MessageBus()
        router = SessionDeliveryRouter(
            bus,
            policies=[WebuiTurnRoutePolicy(), CliDeliveryPolicy(), DefaultChannelDeliveryPolicy()],
        )
        with router.connected():
            msg = InboundMessage(channel=channel, sender_id="user", chat_id="c1", content="hi")
            turn = TurnEventEmitter.for_turn(bus, msg, msg.session_key)
            await turn.complete(None, publish_completion=True)
            if expects_empty:
                out = bus.outbound.get_nowait()
                assert (out.channel, out.chat_id, out.content) == ("cli", "c1", "")
            assert bus.outbound.empty()
            await turn.idle()


@pytest.mark.asyncio
async def test_websocket_policy_suppresses_redundant_failure_outbound_only_on_completion() -> None:
    bus = MessageBus()
    router = SessionDeliveryRouter(
        bus,
        policies=[WebuiTurnRoutePolicy(), CliDeliveryPolicy(), DefaultChannelDeliveryPolicy()],
    )
    with router.connected():
        msg = InboundMessage(channel="websocket", sender_id="user", chat_id="c1", content="hi")
        turn1 = TurnEventEmitter.for_turn(bus, msg, msg.session_key)
        await turn1.complete(
            turn1.failure_response(TurnFailureNotice("model", "billing")),
            publish_completion=True,
        )
        assert bus.outbound.empty()

        # Standalone notice (publish_completion=False) must still reach websocket.
        turn2 = TurnEventEmitter.for_turn(bus, msg, msg.session_key)
        await turn2.complete(
            turn2.failure_response(TurnFailureNotice("model", "billing")),
            publish_completion=False,
        )
        out = bus.outbound.get_nowait()
        assert isinstance(out.event, TurnFailureNotice)
        assert out.event.failure_error_kind == "billing"


@pytest.mark.asyncio
async def test_legacy_compaction_route_fallback_from_old_session_metadata() -> None:
    bus = MessageBus()
    legacy = {
        "feishu:chat-9": {
            "_compaction_route": {
                "channel": "feishu",
                "chat_id": "chat-9",
                "metadata": {"thread_id": "thr-1", "chat_type": "group"},
            }
        }
    }
    router = SessionDeliveryRouter(
        bus,
        legacy_session_metadata=legacy.get,
    )
    with router.connected():
        sink = session_event_sink(bus, "feishu:chat-9", generation="gen-old")
        await sink.emit(ContextCompactionEvent("cmp-legacy", "succeeded"))
        out = bus.outbound.get_nowait()
        assert (out.channel, out.chat_id) == ("feishu", "chat-9")
        assert out.metadata == {"thread_id": "thr-1", "chat_type": "group"}


@pytest.mark.asyncio
async def test_session_addressed_internal_input_resolves_channel_thread_from_route_store(
    tmp_path: Path,
) -> None:
    """Session-addressed subagent_result/session_message routes via SessionRouteStore without channel:chat_id."""
    store = SessionRouteStore(tmp_path / "delivery" / "routes.sqlite3")
    bus = MessageBus()
    router = SessionDeliveryRouter(
        bus,
        route_store=store,
        policies=[WebuiTurnRoutePolicy(), CliDeliveryPolicy(), DefaultChannelDeliveryPolicy()],
    )
    session_key = "telegram:-100123:topic:42"
    with router.connected():
        # First, a user turn records the session's durable route (including topic metadata).
        user_turn = TurnEventEmitter.for_turn(
            bus,
            InboundMessage(
                channel="telegram",
                sender_id="alice",
                chat_id="-100123",
                content="run background job",
                session_key_override=session_key,
                metadata={"message_thread_id": 42, "sender_name": "Alice"},
            ),
            session_key,
        )
        user_turn.remember_session_route()
        user_turn.release()

        # Later, a purely session-addressed subagent result carries zero channel/chat_id.
        internal = InboundMessage.for_session(
            session_key=session_key,
            content="Subagent finished",
            input_kind="subagent_result",
            sender_id="subagent",
            metadata={"injected_event": "subagent_result", "origin_message_id": "orig-9"},
        )
        assert internal.channel == ""
        assert internal.chat_id == ""
        assert internal.is_internal_input
        assert not internal.is_user_input

        bg_turn = TurnEventEmitter.for_turn(bus, internal, session_key)
        await bg_turn.complete(
            bg_turn.background_response("Report ready", streamed=False, latency_ms=10),
            publish_completion=True,
        )
        out = bus.outbound.get_nowait()
        assert (out.channel, out.chat_id, out.content) == ("telegram", "-100123", "Report ready")
        assert out.metadata["message_thread_id"] == 42
        assert out.metadata["origin_message_id"] == "orig-9"
        assert "sender_name" not in out.metadata
        await bg_turn.idle()
