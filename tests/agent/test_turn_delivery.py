from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.session_helpers import attach_delivery_router
from nanobot.agent.turn_events import TurnEventEmitter, session_event_sink
from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import ContextCompactionEvent
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnCompleted
from nanobot.channels.delivery_router import TurnRoute
from nanobot.events import RetryStatusEvent
from nanobot.providers.base import LLMProvider, LLMResponse, ProviderCallContext
from nanobot.session.keys import HEARTBEAT_SESSION_KEY
from nanobot.session.manager import SessionManager
from nanobot.session.webui_turns import WebuiTurnRoutePolicy
from nanobot.webui.metadata import (
    WEBSOCKET_TURN_OWNER_METADATA_KEY,
    WEBUI_TURN_METADATA_KEY,
)


async def test_internal_compaction_suppression_and_legacy_websocket_delivery() -> None:
    for key in (HEARTBEAT_SESSION_KEY, "dream:20260602-155256"):
        for legacy_route in (False, True):
            for channel in ("telegram", "discord", "websocket", "cli", "custom"):
                bus = MessageBus()
                legacy_meta = (
                    {"_compaction_route": {"channel": channel, "chat_id": "chat"}}
                    if legacy_route else {}
                )
                router = attach_delivery_router(bus)
                router._legacy_session_metadata = lambda _k, m=legacy_meta: m
                msg = InboundMessage(channel=channel, sender_id="user", chat_id="chat", content="check")
                delivery = TurnEventEmitter.for_turn(bus, msg, key)
                idle_events = session_event_sink(bus, key, generation="generation")
                for sink in (delivery.events, idle_events):
                    assert not sink.accepts(ContextCompactionEvent), (channel, legacy_route, key)
                    for phase in ("started", "succeeded", "failed", "cancelled"):
                        await sink.emit(ContextCompactionEvent("internal-compact", phase))
                assert bus.outbound.empty(), (channel, legacy_route, key)

                delivery.remember_session_route()
                assert router.route_store.list_routes(key) == [], (channel, legacy_route, key)

                user_delivery = TurnEventEmitter.for_turn(bus, msg, f"{channel}:chat")
                user_delivery.remember_session_route()
                for sink in (
                    user_delivery.events,
                    session_event_sink(bus, f"{channel}:chat", generation="generation"),
                ):
                    await sink.emit(ContextCompactionEvent("user-compact", "succeeded"))
                    assert bus.outbound.get_nowait().event == ContextCompactionEvent(
                        "user-compact", "succeeded",
                    )

    # Automatic compaction reaches a legacy websocket session without saved route metadata
    legacy_bus = MessageBus()
    attach_delivery_router(legacy_bus)
    event = ContextCompactionEvent(compaction_id="compact-1", phase="succeeded")
    sink = session_event_sink(legacy_bus, "websocket:chat", generation="generation")
    assert sink.publish is not None
    await sink.emit(event)
    assert legacy_bus.outbound.get_nowait().event is event


async def test_session_route_compaction_delivery_and_route_stickiness() -> None:
    route_cases = [
        ("slack:C123:1700000000.000100", "slack", "C123",
         {"slack": {"thread_ts": "1700000000.000100"}}),
        ("telegram:-100123:topic:42", "telegram", "-100123", {"message_thread_id": 42}),
        ("discord:456:thread:777", "discord", "777", {}),
        ("mattermost:channel:root", "mattermost", "channel", {"mattermost": {"root_id": "root"}}),
        ("matrix:!room:example.org:thread:$root", "matrix", "!room:example.org",
         {"thread_root_event_id": "$root", "thread_reply_to_event_id": "$reply"}),
        ("feishu:chat:thread:root", "feishu", "chat",
         {"message_id": "reply", "thread_id": "root", "chat_type": "group"}),
        ("dingtalk:group:conversation:user", "dingtalk", "group:conversation", {}),
    ]
    for key, channel, chat_id, metadata in route_cases:
        bus = MessageBus()
        attach_delivery_router(bus)
        automatic = ContextCompactionEvent(compaction_id="auto-1", phase="started")
        notified = ContextCompactionEvent(compaction_id="notified-1", phase="started", notify=True)
        msg = InboundMessage(
            channel=channel, sender_id="user", chat_id=chat_id, content="hello",
            metadata={
                "webui_turn_id": "turn-1", "sender_name": "User",
                "message_id": "received-1", "thread_id": "received-thread", **metadata,
            },
        )
        delivery = TurnEventEmitter.for_turn(bus, msg, key)
        delivery.remember_session_route()

        sink = session_event_sink(bus, key, generation="generation")
        assert sink.publish is not None, key
        await sink.emit(automatic)
        await sink.emit(notified)

        outbounds = [bus.outbound.get_nowait() for _ in range(2)]
        assert [(outbound.channel, outbound.chat_id, outbound.metadata) for outbound in outbounds] == [
            (channel, chat_id, metadata),
        ] * 2, key
        assert [outbound.event for outbound in outbounds] == [automatic, notified], key

    # Idle compaction keeps its original route even when the saved session route changes
    sticky_bus = MessageBus()
    attach_delivery_router(sticky_bus)
    sticky_key = "sdk:workflow"
    original = InboundMessage(
        channel="slack", sender_id="user", chat_id="C123", content="hello",
        metadata={"slack": {"thread_ts": "1700000000.000100"}},
    )
    TurnEventEmitter.for_turn(sticky_bus, original, sticky_key).remember_session_route()
    sticky_sink = session_event_sink(sticky_bus, sticky_key, generation="generation")
    assert sticky_sink.publish is not None
    await sticky_sink.emit(ContextCompactionEvent("compact-1", "started", notify=True))

    latest = InboundMessage(
        channel="telegram", sender_id="user", chat_id="42", content="next question",
    )
    TurnEventEmitter.for_turn(sticky_bus, latest, sticky_key).remember_session_route()
    await sticky_sink.emit(ContextCompactionEvent("compact-1", "succeeded", notify=True))

    events = [sticky_bus.outbound.get_nowait() for _ in range(2)]
    assert [(msg.channel, msg.chat_id, msg.metadata) for msg in events] == [
        ("slack", "C123", {"slack": {"thread_ts": "1700000000.000100"}}),
    ] * 2


@pytest.mark.asyncio
async def test_retry_status_delivery_and_turn_completion_isolation() -> None:
    # Scoped channel retry event delivery
    scoped_bus = MessageBus()
    attach_delivery_router(scoped_bus)
    scoped_msg = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat-a",
        content="hello",
        metadata={WEBUI_TURN_METADATA_KEY: "turn-1"},
    )
    scoped_delivery = TurnEventEmitter.for_turn(scoped_bus, scoped_msg, scoped_msg.session_key)
    await scoped_delivery.events.emit(RetryStatusEvent(
        state="waiting",
        attempt=1,
        max_attempts=4,
        error_kind="connection",
        next_retry_at=123.5,
    ))
    assert scoped_bus.outbound_size == 1
    outbound = scoped_bus.outbound.get_nowait()
    assert isinstance(outbound.event, RetryStatusEvent)
    assert outbound.event.error_kind == "connection"
    assert outbound.event.next_retry_at == 123.5
    assert outbound.metadata[WEBUI_TURN_METADATA_KEY] == "turn-1"

    # Background retry status is suppressed across channels
    for channel in ("telegram", "cli", "websocket"):
        bg_bus = MessageBus()
        attach_delivery_router(bg_bus)
        bg_delivery = TurnEventEmitter.for_turn(
            bg_bus,
            InboundMessage(channel="system", sender_id="job", chat_id=f"{channel}:chat", content=""),
            f"{channel}:chat",
        )
        assert not bg_delivery.events.accepts(RetryStatusEvent), channel
        await bg_delivery.events.emit(RetryStatusEvent("waiting", 1, 4, "connection"))
        assert bg_bus.outbound.empty(), channel

    # Model error maps to failed TurnCompleted without outbound message
    err_bus = MessageBus()
    attach_delivery_router(err_bus)
    err_seen: list[TurnCompleted] = []
    err_bus.subscribe(err_seen.append, TurnCompleted)
    err_msg = InboundMessage(channel="websocket", sender_id="user", chat_id="chat-a", content="hello")
    err_delivery = TurnEventEmitter.for_turn(err_bus, err_msg, err_msg.session_key)
    err_delivery.record_stop_reason("error", failure_error_kind="billing")
    await err_delivery.complete(None, publish_completion=True)
    assert len(err_seen) == 1
    assert err_seen[0].outcome == "failed"
    assert err_seen[0].failure_kind == "model"
    assert err_seen[0].failure_error_kind == "billing"
    assert err_bus.outbound_size == 0

    # Retry exhaustion completion is isolated between turns in one session
    iso_bus = MessageBus()
    attach_delivery_router(iso_bus)
    iso_seen: list[TurnCompleted] = []
    iso_bus.subscribe(iso_seen.append, TurnCompleted)
    deliveries = [
        TurnEventEmitter.for_turn(
            iso_bus,
            InboundMessage(
                channel="websocket", sender_id="user", chat_id="chat", content="",
                metadata={WEBUI_TURN_METADATA_KEY: turn},
            ),
            "websocket:chat",
        )
        for turn in ("first", "second")
    ]
    await deliveries[0].events.emit(RetryStatusEvent("exhausted", 4, 4, "connection"))
    for delivery in reversed(deliveries):
        delivery.record_stop_reason("error")
        await delivery.complete(None, publish_completion=True)
    assert [
        (event.context.metadata[WEBUI_TURN_METADATA_KEY], event.failure_attempts)
        for event in iso_seen
    ] == [("second", None), ("first", 4)]

    # Next model request clears prior retry exhaustion within the same turn
    class Provider(LLMProvider):
        async def chat(self, **kwargs):
            return LLMResponse(content="payment required", finish_reason="error", error_status_code=402)

        def get_default_model(self):
            return "test"

    clear_bus = MessageBus()
    attach_delivery_router(clear_bus)
    completed: list[TurnCompleted] = []
    clear_bus.subscribe(completed.append, TurnCompleted)
    clear_msg = InboundMessage(channel="websocket", sender_id="user", chat_id="chat", content="")
    clear_delivery = TurnEventEmitter.for_turn(clear_bus, clear_msg, clear_msg.session_key)
    await clear_delivery.events.emit(RetryStatusEvent("exhausted", 4, 4, "connection"))
    with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
        response = await Provider(provider_name="test").chat_stream_with_retry(
            [{"role": "user", "content": "continue"}],
            provider_context=ProviderCallContext(events=clear_delivery.events),
        )
    clear_delivery.record_stop_reason("error", failure_error_kind=LLMProvider.public_error_kind(response))
    await clear_delivery.complete(None, publish_completion=True)
    assert completed[0].failure_error_kind == "billing"
    assert completed[0].failure_attempts is None


@pytest.mark.asyncio
async def test_websocket_turn_ownership_and_active_projection_stack(tmp_path: Path) -> None:
    from nanobot.session import webui_turns as wth

    # Distinct internal owners replace spoofed metadata
    distinct_bus = MessageBus()
    distinct_router = attach_delivery_router(
        distinct_bus, sessions=SessionManager(tmp_path / "distinct" / "sessions"),
    )
    first_spoofed = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat-a",
        content="first",
        metadata={WEBSOCKET_TURN_OWNER_METADATA_KEY: "attacker-reused-owner"},
    )
    second_spoofed = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat-a",
        content="second",
        metadata={WEBSOCKET_TURN_OWNER_METADATA_KEY: "attacker-reused-owner"},
    )
    first_del = TurnEventEmitter.for_turn(distinct_bus, first_spoofed, first_spoofed.session_key)
    second_del = TurnEventEmitter.for_turn(distinct_bus, second_spoofed, second_spoofed.session_key)
    first_route = distinct_router.get_turn_route(first_del.run_id)
    second_route = distinct_router.get_turn_route(second_del.run_id)
    assert first_route is not None and second_route is not None
    first_owner = first_route.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    second_owner = second_route.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    assert first_owner != second_owner
    assert first_owner != "attacker-reused-owner"
    assert second_owner != "attacker-reused-owner"
    assert WEBUI_TURN_METADATA_KEY not in first_route.metadata
    assert first_spoofed.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] == first_owner
    assert second_spoofed.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] == second_owner

    # Registered ingress owner is reused
    queued_owner = wth.register_queued_websocket_turn_if_idle("chat-queued", "turn-queued")
    assert queued_owner is not None
    queued_msg = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat-queued",
        content="queued",
        metadata={
            WEBSOCKET_TURN_OWNER_METADATA_KEY: queued_owner,
            WEBUI_TURN_METADATA_KEY: "turn-queued",
        },
    )
    reused_bus = MessageBus()
    reused_router = attach_delivery_router(
        reused_bus, sessions=SessionManager(tmp_path / "reused" / "sessions"),
    )
    try:
        reused_delivery = TurnEventEmitter.for_turn(reused_bus, queued_msg, queued_msg.session_key)
        reused_route = reused_router.get_turn_route(reused_delivery.run_id)
        assert reused_route is not None
        assert reused_route.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] == queued_owner
        assert queued_msg.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] == queued_owner
    finally:
        wth.clear_websocket_turn_if_current("chat-queued", queued_owner)

    # Same chat across different sessions restores previous active projection on pop
    proj_bus = MessageBus()
    proj_router = attach_delivery_router(
        proj_bus, sessions=SessionManager(tmp_path / "projection" / "sessions"),
    )
    first_proj_msg = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="shared-chat",
        content="first",
        metadata={WEBUI_TURN_METADATA_KEY: "turn-first"},
        session_key_override="websocket:session-first",
    )
    second_proj_msg = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="shared-chat",
        content="second",
        metadata={WEBUI_TURN_METADATA_KEY: "turn-second"},
        session_key_override="websocket:session-second",
    )
    first_proj = TurnEventEmitter.for_turn(proj_bus, first_proj_msg, first_proj_msg.session_key)
    second_proj = TurnEventEmitter.for_turn(proj_bus, second_proj_msg, second_proj_msg.session_key)
    proj_first_route = proj_router.get_turn_route(first_proj.run_id)
    proj_second_route = proj_router.get_turn_route(second_proj.run_id)
    assert proj_first_route is not None and proj_second_route is not None
    proj_first_owner = proj_first_route.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    proj_second_owner = proj_second_route.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    mock_bus = MagicMock()
    mock_bus.publish_outbound = AsyncMock()
    try:
        await wth.publish_turn_run_status(
            mock_bus, first_proj_msg, "running", started_at=100.0,
        )
        await wth.publish_turn_run_status(
            mock_bus, second_proj_msg, "running", started_at=200.0,
        )
        assert wth.websocket_turn_wall_started_at("shared-chat") == 200.0
        assert wth.websocket_turn_id("shared-chat") == "turn-second"
        assert wth.clear_websocket_turn_if_current("shared-chat", proj_second_owner) is True
        assert wth.websocket_turn_wall_started_at("shared-chat") == 100.0
        assert wth.websocket_turn_id("shared-chat") == "turn-first"
        assert wth._WEBSOCKET_TURN_OWNERS["shared-chat"] == proj_first_owner
        assert wth.clear_websocket_turn_if_current("shared-chat", proj_first_owner) is True
        assert wth.websocket_turn_wall_started_at("shared-chat") is None
    finally:
        wth._WEBSOCKET_ACTIVE_TURNS.pop("shared-chat", None)
        wth._WEBSOCKET_TURN_WALL_STARTED_AT.pop("shared-chat", None)
        wth._WEBSOCKET_TURN_IDS.pop("shared-chat", None)
        wth._WEBSOCKET_TURN_OWNERS.pop("shared-chat", None)


@pytest.mark.asyncio
async def test_webui_route_policy_internal_inputs_subagents_and_stale_generation(
    tmp_path: Path,
) -> None:
    from nanobot.session import webui_turns as wth
    from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY
    from nanobot.session.sqlite_store import SessionConflictError

    # Internal user input uses the persisted webui route
    internal_sessions = SessionManager(tmp_path / "internal_user" / "sessions")
    target_session = internal_sessions.get_or_create("websocket:target")
    target_session.metadata["webui"] = True
    internal_sessions.save(target_session)
    await internal_sessions.state.read(target_session.key)
    internal_bus = MessageBus()
    internal_router = attach_delivery_router(internal_bus, sessions=internal_sessions)
    internal_msg = InboundMessage(
        channel="system",
        sender_id="session",
        chat_id="websocket:target",
        content="Review this",
        session_key_override="websocket:target",
        input_role="user",
    )
    internal_delivery = TurnEventEmitter.for_turn(internal_bus, internal_msg, internal_msg.session_key)
    internal_route = internal_router.get_turn_route(internal_delivery.run_id)
    assert internal_route is not None
    assert (internal_route.channel, internal_route.chat_id) == ("websocket", "target")
    assert internal_route.publish_lifecycle
    assert internal_route.metadata["_wants_stream"] is True
    wth.clear_websocket_turn_if_current(
        "target", internal_route.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY],
    )
    await internal_sessions.state.aclose()

    # Late subagent route requires webui-owned session
    subagent_dir = tmp_path / "late_subagent"
    subagent_dir.mkdir()
    subagent_sessions = SessionManager(subagent_dir)
    subagent_bus = MessageBus()
    subagent_router = attach_delivery_router(subagent_bus, sessions=subagent_sessions)
    session_key = "websocket:chat-a"
    sub_msg = InboundMessage(
        channel="system",
        sender_id="subagent",
        chat_id=session_key,
        content="Background research completed",
        session_key_override=session_key,
        metadata={
            "injected_event": "subagent_result",
            "subagent_task_id": "sub-1",
        },
    )
    hidden_turn = TurnEventEmitter.for_turn(subagent_bus, sub_msg, session_key)
    hidden_route = subagent_router.get_turn_route(hidden_turn.run_id)
    assert hidden_route is not None
    assert hidden_route.channel == "websocket"
    assert hidden_route.chat_id == "chat-a"
    assert hidden_route.metadata == {}
    assert hidden_route.publish_lifecycle is False

    owned_session = subagent_sessions.get_or_create(session_key)
    owned_session.metadata["webui"] = True
    subagent_sessions.save(owned_session)
    await subagent_sessions.state.read(session_key)
    first_turn = TurnEventEmitter.for_turn(subagent_bus, sub_msg, session_key)
    second_turn = TurnEventEmitter.for_turn(subagent_bus, sub_msg, session_key)
    first_visible_route = subagent_router.get_turn_route(first_turn.run_id)
    second_visible_route = subagent_router.get_turn_route(second_turn.run_id)
    assert first_visible_route is not None and second_visible_route is not None
    assert first_visible_route.publish_lifecycle is True
    assert set(first_visible_route.metadata) == {
        "webui",
        "_wants_stream",
        WEBSOCKET_TURN_OWNER_METADATA_KEY,
        WEBUI_TURN_METADATA_KEY,
    }
    assert first_visible_route.metadata["webui"] is True
    assert first_visible_route.metadata["_wants_stream"] is True
    first_turn_id = first_visible_route.metadata[WEBUI_TURN_METADATA_KEY]
    second_turn_id = second_visible_route.metadata[WEBUI_TURN_METADATA_KEY]
    assert first_turn_id.startswith("subagent:")
    assert second_turn_id.startswith("subagent:")
    assert first_turn_id != second_turn_id
    assert (
        first_visible_route.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
        != second_visible_route.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    )
    assert sub_msg.metadata == {
        "injected_event": "subagent_result",
        "subagent_task_id": "sub-1",
    }
    await subagent_sessions.state.aclose()

    # Cross-session display route binds target history generation and rejects stale lifetime
    stale_dir = tmp_path / "stale_gen"
    stale_dir.mkdir()
    stale_sessions = SessionManager(stale_dir)
    target = await stale_sessions.state.get_header("websocket:chat")
    source = await stale_sessions.state.get_header("heartbeat")
    policy = WebuiTurnRoutePolicy(stale_sessions)
    stale_bus = MessageBus()
    stale_router = attach_delivery_router(stale_bus, sessions=stale_sessions)
    cron_msg = InboundMessage(channel="system", sender_id="cron", chat_id="websocket:chat", content="notice")
    cron_delivery = TurnEventEmitter.for_turn(stale_bus, cron_msg, source.key)
    await cron_delivery.bind_session_generation(source.generation)
    cron_route = stale_router.get_turn_route(cron_delivery.run_id)
    assert cron_route is not None
    assert cron_route.metadata[HISTORY_GENERATION_METADATA_KEY] == target.generation
    assert cron_delivery.session_generation == source.generation
    response = cron_delivery.background_response("done", streamed=False, latency_ms=1)
    assert response.metadata[HISTORY_GENERATION_METADATA_KEY] == target.generation
    await stale_sessions.state.reset(target.key)
    with pytest.raises(SessionConflictError):
        await policy.admit(
            TurnRoute(cron_route.channel, cron_route.chat_id, cron_route.metadata),
            source.key,
            source.generation,
        )
    await stale_sessions.state.aclose()
