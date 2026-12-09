import sqlite3
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import attach_delivery_router

from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.turn_events import TurnEventEmitter
from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import (
    GoalStatusEvent,
    RetryStatusEvent,
    TurnEndEvent,
    TurnModelUpdatedEvent,
    UserInputEvent,
)
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import (
    RuntimeEventContext,
    RuntimeModelChanged,
    TurnRuntimeAdmitted,
    UserInputAccepted,
)
from nanobot.providers.base import GenerationSettings, LLMUsage
from nanobot.providers.fallback_provider import FallbackModelSelection
from nanobot.session import webui_turns as wth
from nanobot.session.manager import SessionManager
from nanobot.session.session_handles import session_handle_for_name
from nanobot.session.session_messages import SESSION_MESSAGE_METADATA_KEY
from nanobot.utils.llm_runtime import LLMRuntime
from nanobot.webui.metadata import WEBSOCKET_TURN_OWNER_METADATA_KEY


def _reset_turn_registry() -> None:
    wth._WEBSOCKET_ACTIVE_TURNS.clear()
    wth._WEBSOCKET_TURN_WALL_STARTED_AT.clear()
    wth._WEBSOCKET_TURN_IDS.clear()
    wth._WEBSOCKET_TURN_OWNERS.clear()


@pytest.fixture(autouse=True)
def _clear_turn_wall_clock() -> None:
    _reset_turn_registry()
    yield
    _reset_turn_registry()


@pytest.mark.asyncio
async def test_publish_turn_run_status_wall_clock_and_ownership() -> None:
    # Running records wall clock & turn id and emits GoalStatusEvent.
    bus = MessageBus()
    bus.publish_outbound = AsyncMock()
    msg_a = InboundMessage(
        channel="websocket",
        sender_id="u",
        chat_id="chat-a",
        content="hi",
        metadata={"webui_turn_id": "turn-a"},
    )
    await wth.publish_turn_run_status(bus, msg_a, "running")
    assert "chat-a" in wth._WEBSOCKET_TURN_WALL_STARTED_AT
    t0 = wth.websocket_turn_wall_started_at("chat-a")
    assert isinstance(t0, float)
    assert wth.websocket_turn_id("chat-a") == "turn-a"
    call = bus.publish_outbound.await_args[0][0]
    assert call.chat_id == "chat-a"
    assert isinstance(call.event, GoalStatusEvent)
    assert call.event.started_at == t0

    # Explicit started_at is reused.
    _reset_turn_registry()
    bus.publish_outbound.reset_mock()
    msg_explicit = InboundMessage(channel="websocket", sender_id="u", chat_id="chat-a", content="hi")
    await wth.publish_turn_run_status(bus, msg_explicit, "running", started_at=1234.5)
    assert wth.websocket_turn_wall_started_at("chat-a") == 1234.5
    call = bus.publish_outbound.await_args[0][0]
    assert isinstance(call.event, GoalStatusEvent)
    assert call.event.started_at == 1234.5

    # Idle retains registry until delivery.
    _reset_turn_registry()
    msg_b = InboundMessage(
        channel="websocket",
        sender_id="u",
        chat_id="chat-b",
        content="hi",
        metadata={"webui_turn_id": "turn-b"},
    )
    await wth.publish_turn_run_status(bus, msg_b, "running")
    assert wth.websocket_turn_wall_started_at("chat-b") is not None
    assert wth.websocket_turn_id("chat-b") == "turn-b"
    await wth.publish_turn_run_status(bus, msg_b, "idle")
    assert wth.websocket_turn_wall_started_at("chat-b") is not None
    assert wth.websocket_turn_id("chat-b") == "turn-b"

    # clear_websocket_turn_if_current only clears matching owner.
    _reset_turn_registry()
    owned_msg = InboundMessage(
        channel="websocket", sender_id="u", chat_id="chat-b", content="hi",
        metadata={"webui_turn_id": "turn-new", WEBSOCKET_TURN_OWNER_METADATA_KEY: "owner-new"},
    )
    await wth.publish_turn_run_status(MessageBus(), owned_msg, "running", started_at=1234.5)
    assert wth.clear_websocket_turn_if_current("chat-b", "owner-old") is False
    assert wth.websocket_turn_wall_started_at("chat-b") == 1234.5
    assert wth.websocket_turn_id("chat-b") == "turn-new"
    assert wth.clear_websocket_turn_if_current("chat-b", "owner-new") is True
    assert wth.websocket_turn_wall_started_at("chat-b") is None
    assert wth.websocket_turn_id("chat-b") is None

    # Ownerless turns receive distinct internal owners; clearing first preserves second.
    _reset_turn_registry()
    first = InboundMessage(channel="websocket", sender_id="u", chat_id="chat-ownerless", content="first")
    second = InboundMessage(channel="websocket", sender_id="u", chat_id="chat-ownerless", content="second")
    await wth.publish_turn_run_status(bus, first, "running")
    first_owner = first.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    await wth.publish_turn_run_status(bus, second, "running")
    second_owner = second.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY]
    assert first_owner != second_owner
    assert wth.clear_websocket_turn_if_current("chat-ownerless", first_owner) is True
    assert wth._WEBSOCKET_TURN_OWNERS["chat-ownerless"] == second_owner
    assert wth.websocket_turn_wall_started_at("chat-ownerless") is not None
    assert wth.clear_websocket_turn_if_current("chat-ownerless", second_owner) is True

    # Non-websocket channel does not touch websocket registry.
    _reset_turn_registry()
    tg_msg = InboundMessage(channel="telegram", sender_id="u", chat_id="1", content="hi")
    await wth.publish_turn_run_status(bus, tg_msg, "running")
    assert wth._WEBSOCKET_TURN_WALL_STARTED_AT == {}
    assert wth._WEBSOCKET_TURN_IDS == {}


@pytest.mark.asyncio
async def test_fallback_model_observer_and_coordinator_lifecycle(tmp_path) -> None:
    # Fallback model observer scopes to websocket chats and ignores non-websocket channels.
    bus = MessageBus()
    bus.publish_outbound = AsyncMock()
    observer = wth.build_webui_fallback_model_observer(bus)
    runtime = LLMRuntime(
        provider=MagicMock(),
        model="openai/gpt-4.1",
        generation=GenerationSettings(),
        context_window_tokens=16_000,
        model_preset="Deep Research",
    )
    with request_context(
        RequestContext(
            channel="websocket",
            chat_id="chat-model",
            runtime=runtime,
            metadata={"webui": True},
        )
    ):
        await observer(FallbackModelSelection("deepseek/deepseek-chat", "openai_codex"))

    outbound = bus.publish_outbound.await_args.args[0]
    assert outbound.channel == "websocket"
    assert outbound.chat_id == "chat-model"
    assert outbound.metadata == {"webui": True}
    assert isinstance(outbound.event, TurnModelUpdatedEvent)
    assert outbound.event.model == "deepseek/deepseek-chat"
    assert outbound.event.model_preset == "Deep Research"
    assert outbound.event.reauth_provider == "openai_codex"

    bus.publish_outbound.reset_mock()
    with request_context(RequestContext(channel="telegram", chat_id="chat-model")):
        await observer(FallbackModelSelection("fallback", "openai_codex"))
    bus.publish_outbound.assert_not_awaited()

    # Coordinator connections disconnect on scope exit and reconnect cleanly.
    conn_bus = MessageBus()
    conn_bus.publish_outbound = AsyncMock()
    coordinator = wth.WebuiTurnCoordinator(bus=conn_bus, sessions=SessionManager(tmp_path / "conn"))
    event = RuntimeModelChanged("model", None)
    with pytest.raises(RuntimeError, match="shutdown"):
        with coordinator.connected():
            await conn_bus.publish(event)
            raise RuntimeError("shutdown")
    conn_bus.publish_outbound.assert_awaited_once()
    await conn_bus.publish(event)
    conn_bus.publish_outbound.assert_awaited_once()
    with coordinator.connected():
        conn_bus.publish_nowait(event)
        await conn_bus.drain()
    assert conn_bus.publish_outbound.await_count == 2

    # TurnRuntimeAdmitted publishes chat-scoped model and preset.
    admit_bus = MessageBus()
    admit_bus.publish_outbound = AsyncMock()
    admit_coord = wth.WebuiTurnCoordinator(bus=admit_bus, sessions=SessionManager(tmp_path / "admit"))
    admit_coord.subscribe()
    codex_runtime = LLMRuntime(
        provider=MagicMock(),
        model="openai-codex/gpt-5.6",
        generation=GenerationSettings(),
        context_window_tokens=262_144,
        model_preset="Codex",
    )
    await admit_bus.publish(
        TurnRuntimeAdmitted(
            context=RuntimeEventContext(
                channel="websocket",
                chat_id="chat-model",
                session_key="websocket:chat-model",
                metadata={"webui": True},
            ),
            runtime=codex_runtime,
        )
    )
    admit_out = admit_bus.publish_outbound.await_args.args[0]
    assert admit_out.channel == "websocket"
    assert admit_out.chat_id == "chat-model"
    assert isinstance(admit_out.event, TurnModelUpdatedEvent)
    assert admit_out.event.model == "openai-codex/gpt-5.6"
    assert admit_out.event.model_preset == "Codex"


@pytest.mark.asyncio
async def test_turn_retry_cause_survives_only_actual_exhaustion(tmp_path) -> None:
    cases = [
        (("exhausted",), None, "connection", 4),
        (("waiting", "recovered"), None, None, None),
        (("waiting",), "billing", "billing", None),
        (("exhausted", "cleared"), "billing", "billing", None),
    ]
    for idx, (states, terminal_kind, expected_kind, attempts) in enumerate(cases):
        case_dir = tmp_path / f"case_{idx}"
        case_dir.mkdir()
        bus = MessageBus()
        attach_delivery_router(bus)
        coordinator = wth.WebuiTurnCoordinator(bus=bus, sessions=SessionManager(case_dir))
        with coordinator.connected():
            msg = InboundMessage(
                channel="websocket", sender_id="user", chat_id="chat-retry", content="hello",
                metadata={"webui": True, "webui_turn_id": "turn-1"},
            )
            delivery = TurnEventEmitter.for_turn(bus, msg, msg.session_key)
            for state in states:
                await delivery.events.emit(RetryStatusEvent(
                    state=state, attempt=4, max_attempts=4, error_kind="connection",
                ))
            delivery.record_stop_reason("error", failure_error_kind=terminal_kind)
            await delivery.complete(None, publish_completion=True)

        outbounds = [bus.outbound.get_nowait() for _ in range(bus.outbound_size)]
        retry_events = [out.event for out in outbounds if isinstance(out.event, RetryStatusEvent)]
        assert [event.state for event in retry_events] == list(states), states
        completed = next(out.event for out in outbounds if isinstance(out.event, TurnEndEvent))
        assert completed.failure_error_kind == expected_kind, states
        assert completed.failure_attempts == attempts, states


@pytest.mark.asyncio
async def test_session_input_projection_and_generation_guard(tmp_path, monkeypatch) -> None:
    for idx, write_succeeds in enumerate((True, False)):
        case_dir = tmp_path / f"proj_{idx}"
        case_dir.mkdir()
        bus = MessageBus()
        bus.publish_outbound = AsyncMock()
        sessions = SessionManager(case_dir)
        target_session = sessions.get_or_create("websocket:target")
        target_session.metadata["webui"] = True
        sessions.save(target_session)
        source = session_handle_for_name("websocket:source", "luma")
        envelope = {
            "message_id": "message-1",
            "created_at_ms": 123,
            "expect_reply": False,
            "source_handle": source.name,
            "source_session_key": "websocket:source",
            "target_session_key": "websocket:target",
        }
        append_input = AsyncMock(return_value=write_succeeds)
        with monkeypatch.context() as mp:
            mp.setattr(wth.WebUITranscriptRecorder, "append_user_message", append_input)
            coordinator = wth.WebuiTurnCoordinator(bus=bus, sessions=sessions)
            coordinator.subscribe()
            await bus.publish(UserInputAccepted(
                context=RuntimeEventContext(
                    channel="system",
                    chat_id="websocket:target",
                    session_key="websocket:target",
                    metadata={SESSION_MESSAGE_METADATA_KEY: envelope},
                ),
                content="Review this",
            ))

        append_input.assert_awaited_once()
        if not write_succeeds:
            bus.publish_outbound.assert_not_awaited()
        else:
            outbound = bus.publish_outbound.await_args.args[0]
            assert outbound.channel == "websocket"
            assert outbound.chat_id == "target"
            assert isinstance(outbound.event, UserInputEvent)
            assert outbound.event.content == "Review this"
            assert outbound.event.provenance["session_message"]["session"] == {
                "id": source.id,
                "name": source.name,
            }

    # Replaced target generation is rejected without outbound delivery or fact persistence.
    gen_dir = tmp_path / "replaced_gen"
    gen_dir.mkdir()
    bus = MessageBus()
    bus.publish_outbound = AsyncMock()
    sessions = SessionManager(gen_dir)
    target = sessions.get_or_create("websocket:target")
    target.metadata["webui"] = True
    sessions.save(target)
    source = session_handle_for_name("websocket:source", "luma")
    coordinator = wth.WebuiTurnCoordinator(bus=bus, sessions=sessions)
    coordinator.subscribe()
    await bus.publish(UserInputAccepted(
        context=RuntimeEventContext(
            channel="system", chat_id="websocket:target", session_key="websocket:target",
            session_generation="replaced-generation",
            metadata={SESSION_MESSAGE_METADATA_KEY: {
                "message_id": "message-1", "created_at_ms": 123, "expect_reply": False,
                "source_handle": source.name, "source_session_key": "websocket:source",
                "target_session_key": "websocket:target",
            }},
        ),
        content="Review this",
    ))
    bus.publish_outbound.assert_not_awaited()
    records = await sessions.state.project_history("websocket:target", lambda h: list(h.all_facts()))
    assert records == []


async def test_turn_end_reads_goal_without_loading_conversation_history(tmp_path, monkeypatch) -> None:
    for idx, (goal_status, outcome) in enumerate((("active", "completed"), ("blocked", "failed"))):
        case_dir = tmp_path / f"goal_{idx}"
        case_dir.mkdir()
        sessions = SessionManager(case_dir)
        key = "websocket:long-chat"
        messages = [{"role": "user", "content": f"message {i}"} for i in range(100)]
        await sessions.state.import_messages(key, messages)
        await sessions.state.update_metadata(key, {
            "goal_state": {"status": goal_status, "objective": "Finish the task"},
        })
        await sessions.state.aclose()

        sessions = SessionManager(case_dir)

        def deny_history(action, table, *_args):
            return (
                sqlite3.SQLITE_DENY
                if action == sqlite3.SQLITE_READ and table == "messages"
                else sqlite3.SQLITE_OK
            )

        open_connection = sessions._store._open_connection

        def protected_connection(*args, _open=open_connection, **kwargs):
            db = _open(*args, **kwargs)
            db.set_authorizer(deny_history)
            return db

        with monkeypatch.context() as mp:
            mp.setattr(sessions._store, "_open_connection", protected_connection)
            bus = MessageBus()
            coordinator = wth.WebuiTurnCoordinator(bus=bus, sessions=sessions)
            msg = InboundMessage(
                channel="websocket", sender_id="user", chat_id="long-chat", content="hello",
                metadata={"webui": True, "webui_turn_id": "turn-1"},
            )
            usage = LLMUsage.reported(input_tokens=100, output_tokens=20)
            failure_kind = "model" if outcome == "failed" else None
            try:
                await coordinator.handle_turn_end(
                    msg, session_key=key, latency_ms=123, usage=usage,
                    round_usages=(usage,), context_window_tokens=8192, outcome=outcome,
                    failure_kind=failure_kind,
                )
                outbound = bus.outbound.get_nowait()
                assert outbound.channel == "websocket"
                assert outbound.chat_id == "long-chat"
                assert outbound.metadata == msg.metadata
                event = outbound.event
                assert isinstance(event, TurnEndEvent)
                assert event.goal_state == {
                    "active": goal_status == "active", "status": goal_status,
                    "objective": "Finish the task",
                }
                assert event.latency_ms == 123
                assert event.usage == usage
                assert event.round_usages == (usage,)
                assert event.context_window_tokens == 8192
                assert event.outcome == outcome
                assert event.failure_kind == failure_kind
            finally:
                await sessions.state.aclose()
        assert sessions.read_session_snapshot(key).messages == messages
