from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import ContextCompactionEvent
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnCompleted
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
                factory = TurnDeliveryFactory(MessageBus())
                msg = InboundMessage(channel=channel, sender_id="user", chat_id="chat", content="check")
                delivery = factory.create(msg, key)
                metadata = (
                    {"_compaction_route": {"channel": channel, "chat_id": "chat"}}
                    if legacy_route else {}
                )
                idle_events = factory.session_events(key, metadata, generation="generation")
                for sink in (delivery.events, idle_events):
                    assert not sink.accepts(ContextCompactionEvent), (channel, legacy_route, key)
                    for phase in ("started", "succeeded", "failed", "cancelled"):
                        await sink.emit(ContextCompactionEvent("internal-compact", phase))
                assert factory.bus.outbound.empty(), (channel, legacy_route, key)

                delivery.remember_session_route(metadata)
                assert "_compaction_route" not in metadata, (channel, legacy_route, key)

                user_delivery = factory.create(msg, f"{channel}:chat")
                user_delivery.remember_session_route(metadata)
                for sink in (
                    user_delivery.events,
                    factory.session_events(f"{channel}:chat", metadata, generation="generation"),
                ):
                    await sink.emit(ContextCompactionEvent("user-compact", "succeeded"))
                    assert factory.bus.outbound.get_nowait().event == ContextCompactionEvent(
                        "user-compact", "succeeded",
                    )

    # Automatic compaction reaches a legacy websocket session without saved route metadata
    legacy_factory = TurnDeliveryFactory(MessageBus())
    event = ContextCompactionEvent(compaction_id="compact-1", phase="succeeded")
    sink = legacy_factory.session_events("websocket:chat", {}, generation="generation")
    assert sink.publish is not None
    await sink.emit(event)
    assert legacy_factory.bus.outbound.get_nowait().event is event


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
        factory = TurnDeliveryFactory(MessageBus())
        automatic = ContextCompactionEvent(compaction_id="auto-1", phase="started")
        notified = ContextCompactionEvent(compaction_id="notified-1", phase="started", notify=True)
        msg = InboundMessage(
            channel=channel, sender_id="user", chat_id=chat_id, content="hello",
            metadata={
                "webui_turn_id": "turn-1", "sender_name": "User",
                "message_id": "received-1", "thread_id": "received-thread", **metadata,
            },
        )
        delivery = factory.create(msg, key)
        session_metadata: dict = {}
        delivery.remember_session_route(session_metadata)

        sink = factory.session_events(key, session_metadata, generation="generation")
        assert sink.publish is not None, key
        await sink.emit(automatic)
        await sink.emit(notified)

        outbounds = [factory.bus.outbound.get_nowait() for _ in range(2)]
        assert [(outbound.channel, outbound.chat_id, outbound.metadata) for outbound in outbounds] == [
            (channel, chat_id, metadata),
        ] * 2, key
        assert [outbound.event for outbound in outbounds] == [automatic, notified], key

    # Idle compaction keeps its original route even when the saved session route changes
    sticky_factory = TurnDeliveryFactory(MessageBus())
    sticky_key = "sdk:workflow"
    sticky_metadata: dict = {}
    original = InboundMessage(
        channel="slack", sender_id="user", chat_id="C123", content="hello",
        metadata={"slack": {"thread_ts": "1700000000.000100"}},
    )
    sticky_factory.create(original, sticky_key).remember_session_route(sticky_metadata)
    sticky_sink = sticky_factory.session_events(sticky_key, sticky_metadata, generation="generation")
    assert sticky_sink.publish is not None
    await sticky_sink.emit(ContextCompactionEvent("compact-1", "started", notify=True))

    latest = InboundMessage(
        channel="telegram", sender_id="user", chat_id="42", content="next question",
    )
    sticky_factory.create(latest, sticky_key).remember_session_route(sticky_metadata)
    await sticky_sink.emit(ContextCompactionEvent("compact-1", "succeeded", notify=True))

    events = [sticky_factory.bus.outbound.get_nowait() for _ in range(2)]
    assert [(msg.channel, msg.chat_id, msg.metadata) for msg in events] == [
        ("slack", "C123", {"slack": {"thread_ts": "1700000000.000100"}}),
    ] * 2


@pytest.mark.asyncio
async def test_retry_status_delivery_and_turn_completion_isolation() -> None:
    # Scoped channel retry event delivery
    scoped_bus = MessageBus()
    scoped_msg = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat-a",
        content="hello",
        metadata={WEBUI_TURN_METADATA_KEY: "turn-1"},
    )
    scoped_delivery = TurnDeliveryFactory(scoped_bus).create(scoped_msg, scoped_msg.session_key)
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
        bg_factory = TurnDeliveryFactory(MessageBus())
        bg_delivery = bg_factory.create(
            InboundMessage(channel="system", sender_id="job", chat_id=f"{channel}:chat", content=""),
            f"{channel}:chat",
        )
        assert not bg_delivery.events.accepts(RetryStatusEvent), channel
        await bg_delivery.events.emit(RetryStatusEvent("waiting", 1, 4, "connection"))
        assert bg_factory.bus.outbound.empty(), channel

    # Model error maps to failed TurnCompleted without outbound message
    err_bus = MessageBus()
    err_seen: list[TurnCompleted] = []
    err_bus.subscribe(err_seen.append, TurnCompleted)
    err_msg = InboundMessage(channel="websocket", sender_id="user", chat_id="chat-a", content="hello")
    err_delivery = TurnDeliveryFactory(err_bus).create(err_msg, err_msg.session_key)
    err_delivery.record_stop_reason("error", failure_error_kind="billing")
    await err_delivery.complete(None, publish_completion=True)
    assert len(err_seen) == 1
    assert err_seen[0].outcome == "failed"
    assert err_seen[0].failure_kind == "model"
    assert err_seen[0].failure_error_kind == "billing"
    assert err_bus.outbound_size == 0

    # Retry exhaustion completion is isolated between turns in one session
    iso_bus = MessageBus()
    iso_seen: list[TurnCompleted] = []
    iso_bus.subscribe(iso_seen.append, TurnCompleted)
    iso_factory = TurnDeliveryFactory(iso_bus)
    deliveries = [
        iso_factory.create(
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
    completed: list[TurnCompleted] = []
    clear_bus.subscribe(completed.append, TurnCompleted)
    clear_msg = InboundMessage(channel="websocket", sender_id="user", chat_id="chat", content="")
    clear_delivery = TurnDeliveryFactory(clear_bus).create(clear_msg, clear_msg.session_key)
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
    distinct_factory = TurnDeliveryFactory(
        MessageBus(),
        route_policy=WebuiTurnRoutePolicy(SessionManager(tmp_path / "distinct" / "sessions")),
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
    first_del = distinct_factory.create(first_spoofed, first_spoofed.session_key)
    second_del = distinct_factory.create(second_spoofed, second_spoofed.session_key)
    first_owner = first_del.lifecycle_message.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    second_owner = second_del.lifecycle_message.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    assert first_owner == first_del.delivery_message.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    assert first_owner != second_owner
    assert first_owner != "attacker-reused-owner"
    assert second_owner != "attacker-reused-owner"
    assert WEBUI_TURN_METADATA_KEY not in first_del.lifecycle_message.metadata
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
    reused_factory = TurnDeliveryFactory(
        MessageBus(),
        route_policy=WebuiTurnRoutePolicy(SessionManager(tmp_path / "reused" / "sessions")),
    )
    try:
        reused_delivery = reused_factory.create(queued_msg, queued_msg.session_key)
        assert reused_delivery.lifecycle_message.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] == queued_owner
        assert queued_msg.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] == queued_owner
    finally:
        wth.clear_websocket_turn_if_current("chat-queued", queued_owner)

    # Same chat across different sessions restores previous active projection on pop
    proj_factory = TurnDeliveryFactory(
        MessageBus(),
        route_policy=WebuiTurnRoutePolicy(SessionManager(tmp_path / "projection" / "sessions")),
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
    first_proj = proj_factory.create(first_proj_msg, first_proj_msg.session_key)
    second_proj = proj_factory.create(second_proj_msg, second_proj_msg.session_key)
    proj_first_owner = first_proj.lifecycle_message.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    proj_second_owner = second_proj.lifecycle_message.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    mock_bus = MagicMock()
    mock_bus.publish_outbound = AsyncMock()
    try:
        await wth.publish_turn_run_status(
            mock_bus, first_proj.lifecycle_message, "running", started_at=100.0,
        )
        await wth.publish_turn_run_status(
            mock_bus, second_proj.lifecycle_message, "running", started_at=200.0,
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
    internal_factory = TurnDeliveryFactory(
        MessageBus(),
        route_policy=WebuiTurnRoutePolicy(internal_sessions),
    )
    internal_msg = InboundMessage(
        channel="system",
        sender_id="session",
        chat_id="websocket:target",
        content="Review this",
        session_key_override="websocket:target",
        input_role="user",
    )
    internal_delivery = internal_factory.create(internal_msg, internal_msg.session_key)
    assert (internal_delivery.route.channel, internal_delivery.route.chat_id) == ("websocket", "target")
    assert internal_delivery.route.publish_lifecycle
    assert internal_delivery.route.metadata["_wants_stream"] is True
    wth.clear_websocket_turn_if_current(
        "target", internal_delivery.route.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY],
    )
    await internal_sessions.state.aclose()

    # Late subagent route requires webui-owned session
    subagent_dir = tmp_path / "late_subagent"
    subagent_dir.mkdir()
    subagent_sessions = SessionManager(subagent_dir)
    subagent_factory = TurnDeliveryFactory(
        MessageBus(),
        route_policy=WebuiTurnRoutePolicy(subagent_sessions),
    )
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
    hidden_route = subagent_factory.create(sub_msg, session_key).route
    assert hidden_route.channel == "websocket"
    assert hidden_route.chat_id == "chat-a"
    assert hidden_route.metadata == {}
    assert hidden_route.publish_lifecycle is False

    owned_session = subagent_sessions.get_or_create(session_key)
    owned_session.metadata["webui"] = True
    subagent_sessions.save(owned_session)
    await subagent_sessions.state.read(session_key)
    first_visible_route = subagent_factory.create(sub_msg, session_key).route
    second_visible_route = subagent_factory.create(sub_msg, session_key).route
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
    stale_factory = TurnDeliveryFactory(
        MessageBus(), route_policy=policy, route_admission=policy.admit,
    )
    cron_msg = InboundMessage(channel="system", sender_id="cron", chat_id="websocket:chat", content="notice")
    cron_delivery = stale_factory.create(cron_msg, source.key)
    await cron_delivery.bind_session_generation(source.generation)
    assert cron_delivery.route.metadata[HISTORY_GENERATION_METADATA_KEY] == target.generation
    assert cron_delivery.delivery_message.session_generation == source.generation
    response = cron_delivery.background_response("done", streamed=False, latency_ms=1)
    assert response.metadata[HISTORY_GENERATION_METADATA_KEY] == target.generation
    await stale_sessions.state.reset(target.key)
    with pytest.raises(SessionConflictError):
        await policy.admit(cron_delivery.route, source.key, source.generation)
    await stale_sessions.state.aclose()
