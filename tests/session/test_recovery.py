from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from agent.session_helpers import append_session_history

from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import RecoveryStateEvent, SessionUpdatedEvent
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import ProviderConversationState
from nanobot.session.display_history import HistoryFact, HistoryKind
from nanobot.session.manager import Session, SessionManager
from nanobot.session.recovery import (
    PENDING_FOLLOWUPS_KEY,
    PENDING_USER_TURN_KEY,
    RECOVERY_METADATA_KEY,
    RUNTIME_CHECKPOINT_KEY,
    acknowledge_pending_followups,
    pending_followups,
    record_pending_followup,
    recovery_state_from_metadata,
)
from nanobot.session.session_messages import SESSION_MESSAGE_METADATA_KEY
from nanobot.webui import history as history_module
from nanobot.webui.recovery import RecoveryActionError, RecoveryCoordinator
from nanobot.webui.session_projection import WebUISessionProjection


def _case_dir(tmp_path: Path, name: str) -> Path:
    path = tmp_path / name
    path.mkdir(parents=True, exist_ok=True)
    return path


def _persist(manager: SessionManager, session: Session) -> None:
    session.metadata["webui"] = True
    manager.save(session)


def _sessions(case_dir: Path) -> SessionManager:
    return SessionManager(case_dir / "workspace", sessions_root=case_dir / "sessions")


def _coordinator(case_dir: Path) -> tuple[RecoveryCoordinator, MessageBus, SessionManager]:
    bus = MessageBus()
    sessions = _sessions(case_dir)
    return RecoveryCoordinator(sessions, bus), bus, sessions


def _drain_outbound(bus: MessageBus) -> list:
    items = []
    while not bus.outbound.empty():
        items.append(bus.outbound.get_nowait())
    return items


def _drain_inbound(bus: MessageBus) -> list:
    items = []
    while not bus.inbound.empty():
        items.append(bus.inbound.get_nowait())
    return items


@pytest.mark.asyncio
async def test_startup_scan_preserves_retired_settled_and_recovered_sessions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    preserve_dir = _case_dir(tmp_path, "preserve")
    seed_sessions = _sessions(preserve_dir)
    shared = seed_sessions.get_or_create("unified:default")
    shared.add_message("user", "Old shared request")
    shared.metadata.update(last_channel="websocket:chat", **{PENDING_USER_TURN_KEY: True})
    _persist(seed_sessions, shared)

    quiet = seed_sessions.get_or_create("websocket:quiet")
    quiet.metadata[RECOVERY_METADATA_KEY] = {
        "status": "recovered",
        "recovery_id": "done",
        "attempts": 1,
    }
    _persist(seed_sessions, quiet)

    committed = seed_sessions.get_or_create("websocket:committed")
    committed.messages.extend(
        [
            {"role": "user", "content": "work"},
            {"role": "assistant", "content": "done"},
        ]
    )
    committed.metadata[RECOVERY_METADATA_KEY] = {
        "status": "resuming",
        "recovery_id": "recovery",
        "attempts": 1,
        "resume_message_count": 1,
    }
    _persist(seed_sessions, committed)

    coordinator, bus, restarted = _coordinator(preserve_dir)
    try:
        await coordinator.scan()
        await asyncio.sleep(0)

        retained = await restarted.state.read(shared.key)
        assert retained is not None
        assert retained.messages == shared.messages
        assert retained.metadata == shared.metadata
        assert bus.inbound.empty()
        assert [m for m in _drain_outbound(bus) if m.chat_id != "committed"] == []
        state = restarted.get_or_create("websocket:committed").metadata[RECOVERY_METADATA_KEY]
        assert state["status"] == "recovered"
        assert state["reason"] == "committed"
    finally:
        await restarted.state.aclose()

    with monkeypatch.context() as mp:
        selective_dir = _case_dir(tmp_path, "selective")
        sessions = _sessions(selective_dir)
        for key in ("telegram:idle", "discord:pending", "websocket:idle"):
            session = sessions.get_or_create(key)
            if key == "discord:pending":
                session.metadata[PENDING_USER_TURN_KEY] = True
            _persist(sessions, session)
        append_session_history(sessions, "websocket:idle", [
            HistoryFact(HistoryKind.FILE_ACTIVITY, {"edits": [{"diff": "-old\n+new\n" * 4096}]}, turn_id="settled"),
            HistoryFact(HistoryKind.ANSWER, turn_id="settled"), HistoryFact(HistoryKind.FORK_BOUNDARY),
        ])
        pending = sessions.get_or_create("websocket:pending")
        pending.metadata[PENDING_USER_TURN_KEY] = True
        _persist(sessions, pending)
        active = Session(key="websocket:activity", updated_at=pending.updated_at)
        sessions.save(active)
        append_session_history(sessions, active.key, [HistoryFact(HistoryKind.REASONING)])

        coordinator, _, restarted = _coordinator(selective_dir)
        try:
            loaded: list[str] = []
            read = restarted.state.read

            async def tracked_read(key: str) -> Session | None:
                loaded.append(key)
                return await read(key)

            decode = HistoryFact.decode

            def decode_fact(record: str) -> HistoryFact:
                fact = decode(record)
                assert fact.turn_id != "settled", "startup must not materialize settled transcript bodies"
                return fact

            mp.setattr(restarted.state, "read", tracked_read)
            mp.setattr(HistoryFact, "decode", staticmethod(decode_fact))

            await coordinator.scan()
            assert loaded == [pending.key, active.key]
        finally:
            await restarted.state.aclose()


@pytest.mark.asyncio
async def test_startup_scan_interrupted_turns_and_transcript_discovery(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    interrupted_dir = _case_dir(tmp_path, "interrupted")
    sessions = _sessions(interrupted_dir)

    before_model = sessions.get_or_create("websocket:before-model")
    before_model.messages.append({"role": "user", "content": "finish this"})
    before_model.metadata[PENDING_USER_TURN_KEY] = True
    _persist(sessions, before_model)

    stale = sessions.get_or_create("websocket:stale-incomplete")
    _persist(sessions, stale)
    incomplete = HistoryFact(HistoryKind.COMPLETION, {"transcript_incomplete": True}, turn_id="failed-persistence")
    append_session_history(sessions, stale.key, [incomplete])

    materialized = sessions.get_or_create("websocket:materialized")
    materialized.messages.extend(
        [
            {"role": "user", "content": "research this"},
            {"role": "assistant", "content": "I will check."},
            {"role": "tool", "tool_call_id": "search-1", "content": "saved result"},
        ]
    )
    _persist(sessions, materialized)
    append_session_history(sessions, materialized.key, [
        HistoryFact(HistoryKind.TOOL_ACTIVITY, {"text": "search"}, turn_id="work", sequence=3),
        HistoryFact(HistoryKind.MODEL_REQUEST, {"request_id": "next"}, turn_id="work", sequence=4),
    ])

    coordinator, bus, restarted = _coordinator(interrupted_dir)
    try:
        await coordinator.scan()
        assert [msg.chat_id for msg in _drain_inbound(bus)] == ["before-model"]
        outbound_by_chat: dict[str, list] = {}
        for msg in _drain_outbound(bus):
            outbound_by_chat.setdefault(msg.chat_id, []).append(msg.event)

        restored_before = restarted.get_or_create("websocket:before-model")
        assert restored_before.metadata[PENDING_USER_TURN_KEY] is True
        assert restored_before.metadata[RECOVERY_METADATA_KEY]["status"] == "resuming"
        assert restored_before.metadata[RECOVERY_METADATA_KEY]["reason"] == "auto_resumed"

        stale_state = restarted.get_or_create("websocket:stale-incomplete").metadata[RECOVERY_METADATA_KEY]
        assert stale_state["status"] == "awaiting_user"
        assert stale_state["reason"] == "interrupted_without_checkpoint"
        assert await restarted.state.project_history(stale.key, lambda history: history.all_facts()) == [incomplete]
        stale_event = outbound_by_chat["stale-incomplete"][0]
        assert isinstance(stale_event, RecoveryStateEvent)
        assert stale_event.status == "awaiting_user"

        mat_state = restarted.get_or_create("websocket:materialized").metadata[RECOVERY_METADATA_KEY]
        assert mat_state["status"] == "awaiting_user"
        assert mat_state["reason"] == "interrupted_with_saved_context"
        assert "can_continue" not in mat_state
        last = await restarted.state.project_history(materialized.key, lambda history: history.all_facts()[-1])
        assert (last.kind, last.turn_id, last.sequence) == (HistoryKind.COMPLETION, "work", 5)
        mat_event = outbound_by_chat["materialized"][0]
        assert isinstance(mat_event, RecoveryStateEvent)
        assert mat_event.can_continue is None

        await coordinator.handle_action(
            "continue",
            {"chat_id": "materialized", "recovery_id": mat_state["recovery_id"]},
        )
        continuation = bus.inbound.get_nowait()
        assert continuation.session_key_override == "websocket:materialized"
    finally:
        await restarted.state.aclose()

    for case_id, tail in (
        ("open-activity", [{"event": "message", "kind": "progress", "text": "Working"}]),
        ("earlier-incomplete-marker", [
            {"event": "stream_end", "text": "partial", "transcript_incomplete": True},
            {"event": "turn_end"},
        ]),
    ):
        case_root = _case_dir(tmp_path, f"transcript_{case_id}")
        stored = _sessions(case_root)
        unfinished_key = "websocket:unfinished"
        completed_key = "websocket:completed"
        for key, records in (
            (unfinished_key, [{"event": "user", "text": "keep going"}, *tail]),
            (completed_key, [{"event": "user", "text": "done"}, {"event": "message", "text": "finished"},
                             {"event": "turn_end"}]),
        ):
            append_session_history(stored, key, [history_module.fact_from_record(row) for row in records])
        coordinator, bus, sessions = _coordinator(case_root)
        try:
            await coordinator.scan()

            restored = sessions.get_or_create(unfinished_key)
            assert restored.metadata[RECOVERY_METADATA_KEY]["status"] == "awaiting_user", case_id
            assert restored.metadata[RECOVERY_METADATA_KEY]["reason"] == "interrupted_without_checkpoint", case_id
            assert restored.metadata[RECOVERY_METADATA_KEY]["can_continue"] is False, case_id
            completed = sessions.read_session_snapshot(completed_key)
            assert completed is not None and completed.messages == [], case_id
            assert RECOVERY_METADATA_KEY not in completed.metadata, case_id
            event = bus.outbound.get_nowait().event
            assert isinstance(event, RecoveryStateEvent), case_id
            assert event.status == "awaiting_user", case_id
            assert event.can_continue is False, case_id
            assert bus.outbound.get_nowait().event.scope == "thread", case_id
            assert bus.outbound.empty(), case_id

            with pytest.raises(RecoveryActionError, match="context is unavailable"):
                await coordinator.handle_action(
                    "continue",
                    {"chat_id": "unfinished", "recovery_id": event.recovery_id},
                )
        finally:
            await sessions.state.aclose()


@pytest.mark.asyncio
async def test_followup_journal_and_restart_requeue(tmp_path: Path) -> None:
    requeue_dir = _case_dir(tmp_path, "requeue_all")
    seed_sessions = _sessions(requeue_dir)
    requeue_cases = [
        (0, "original", False),
        (1, "original", True),
        (2, "recovery:previous", True),
    ]
    for index, interrupted_turn, activity in requeue_cases:
        chat_id = f"requeue-{index}"
        session = seed_sessions.get_or_create(f"websocket:{chat_id}")
        session.messages.append({"role": "user", "content": "old request"})
        session.metadata[PENDING_USER_TURN_KEY] = True
        record_pending_followup(session, InboundMessage(
            channel="websocket", sender_id="user", chat_id=chat_id, content="new request",
            metadata={"webui": True, "webui_turn_id": "queued"},
        ))
        _persist(seed_sessions, session)
        facts = [HistoryFact(HistoryKind.INPUT, {"text": "old request"}, turn_id="original", phase="user")]
        if interrupted_turn != "original":
            facts.append(HistoryFact(HistoryKind.COMPLETION, {"outcome": "interrupted"}, turn_id="original", phase="complete"))
        if activity:
            facts.append(HistoryFact(HistoryKind.TOOL_ACTIVITY, {"text": "waiting"}, turn_id=interrupted_turn, phase="activity", sequence=7))
        facts.append(HistoryFact(HistoryKind.INPUT, {"text": "new request"}, turn_id="queued", phase="user"))
        append_session_history(seed_sessions, session.key, facts)

    live_messages = {}
    for cross_session in (False, True):
        chat_id = f"live-{cross_session}"
        session = seed_sessions.get_or_create(f"websocket:{chat_id}")
        _persist(seed_sessions, session)
        metadata = {SESSION_MESSAGE_METADATA_KEY: {
            "message_id": "source-message", "created_at_ms": 1, "expect_reply": False,
            "source_handle": "luma", "source_session_key": "websocket:source", "target_session_key": session.key,
        }} if cross_session else {"webui": True}
        message = InboundMessage(
            channel="system" if cross_session else "websocket", sender_id="session" if cross_session else "user",
            chat_id=session.key if cross_session else chat_id, content="/stop" if cross_session else "also check the logs", metadata=metadata,
            session_key_override=session.key, input_role="user" if cross_session else None,
        )
        followup_id = record_pending_followup(session, message)
        assert followup_id is not None
        seed_sessions.save(session)
        live_messages[cross_session] = (session.key, message, metadata, followup_id)

    many_session = seed_sessions.get_or_create("websocket:many")
    followup_ids = [
        record_pending_followup(
            many_session,
            InboundMessage(
                channel="websocket",
                sender_id="user",
                chat_id="many",
                content=f"follow-up-{index}",
                metadata={"webui": True},
            ),
        )
        for index in range(21)
    ]
    assert all(followup_ids)
    seed_sessions.save(many_session)

    coordinator, bus, restarted = _coordinator(requeue_dir)
    try:
        assert [message.content for message in pending_followups(restarted.get_or_create("websocket:many"))] == [
            f"follow-up-{index}" for index in range(21)
        ]

        await coordinator.scan()
        queued_messages = _drain_inbound(bus)
        assert all(msg.sender_id != "system:recovery" for msg in queued_messages)
        queued_by_key = {msg.session_key: msg for msg in queued_messages}

        def completions(history):
            return [fact for fact in history.all_facts() if fact.kind is HistoryKind.COMPLETION]

        ended_by_index = {}
        for index, interrupted_turn, activity in requeue_cases:
            key = f"websocket:requeue-{index}"
            ended = await restarted.state.project_history(key, completions)
            ended_by_index[index] = ended
            assert interrupted_turn in {fact.turn_id for fact in ended}, (interrupted_turn, activity)
            assert "queued" not in {fact.turn_id for fact in ended}, (interrupted_turn, activity)
            assert all(fact.content["outcome"] == "interrupted" for fact in ended), (interrupted_turn, activity)
            queued = queued_by_key[key]
            assert queued.metadata["webui_turn_id"] == "queued"
            assert await coordinator.admit(queued)
            assert (await restarted.state.get(key)).metadata[RECOVERY_METADATA_KEY]["reason"] == "superseded"

        await coordinator.scan()
        for index, _interrupted_turn, _activity in requeue_cases:
            key = f"websocket:requeue-{index}"
            assert await restarted.state.project_history(key, completions) == ended_by_index[index]
            assert len(pending_followups(await restarted.state.get(key))) == 1

        for cross_session, (key, message, metadata, followup_id) in live_messages.items():
            queued = queued_by_key[key]
            assert (queued.channel, queued.content, queued.input_role, queued.timestamp) == (
                message.channel, message.content, message.input_role, message.timestamp,
            ), cross_session
            assert queued.session_key == key
            assert queued.require_existing_session
            if cross_session:
                assert queued.metadata[SESSION_MESSAGE_METADATA_KEY] == metadata[SESSION_MESSAGE_METADATA_KEY]
            assert queued.metadata["_recovery_followup_id"] == followup_id
            restored = restarted.get_or_create(key)
            assert record_pending_followup(restored, queued) == followup_id
            assert len(pending_followups(restored)) == 1

            acknowledge_pending_followups(restored, [followup_id])
            assert PENDING_FOLLOWUPS_KEY not in restored.metadata
    finally:
        await restarted.state.aclose()

    id_session = seed_sessions.get_or_create("websocket:journal-id")
    original_id = record_pending_followup(
        id_session,
        InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="journal-id",
            content="also check the logs",
            metadata={"webui": True},
        ),
    )
    assert original_id is not None
    recovered = pending_followups(id_session)[0]
    assert record_pending_followup(id_session, recovered) == original_id
    assert [record["id"] for record in id_session.metadata[PENDING_FOLLOWUPS_KEY]] == [
        original_id
    ]


@pytest.mark.asyncio
async def test_runtime_checkpoint_recovery_phases(tmp_path: Path) -> None:
    phases_dir = _case_dir(tmp_path, "phases")
    sessions = _sessions(phases_dir)

    tools_session = sessions.get_or_create("websocket:tools-completed")
    tools_session.messages.append({"role": "user", "content": "inspect"})
    tools_session.metadata[PENDING_USER_TURN_KEY] = True
    tools_session.metadata[RUNTIME_CHECKPOINT_KEY] = {
        "phase": "tools_completed",
        "assistant_message": {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "call-1", "function": {"name": "read_file"}}],
        },
        "completed_tool_results": [
            {
                "role": "tool",
                "tool_call_id": "call-1",
                "name": "read_file",
                "content": "saved result",
            }
        ],
        "pending_tool_calls": [],
    }
    _persist(sessions, tools_session)

    uncertain = sessions.get_or_create("websocket:awaiting-tools")
    uncertain.messages.append({"role": "user", "content": "send it"})
    uncertain.metadata[PENDING_USER_TURN_KEY] = True
    uncertain.metadata[RUNTIME_CHECKPOINT_KEY] = {
        "phase": "awaiting_tools",
        "assistant_message": {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "call-1", "function": {"name": "send_email"}}],
        },
        "completed_tool_results": [],
        "pending_tool_calls": [
            {"id": "call-1", "function": {"name": "send_email"}}
        ],
    }
    _persist(sessions, uncertain)

    for pending in (True, False):
        final_session = sessions.get_or_create(f"websocket:final-{pending}")
        final_session.messages.append({"role": "user", "content": "answer"})
        if pending:
            final_session.metadata[PENDING_USER_TURN_KEY] = True
        final_session.metadata[RUNTIME_CHECKPOINT_KEY] = {
            "phase": "final_response",
            "assistant_message": {"role": "assistant", "content": "already finished"},
            "completed_tool_results": [],
            "pending_tool_calls": [],
        }
        _persist(sessions, final_session)

    for chat_id in ("input", "child"):
        pending = sessions.get_or_create(f"websocket:{chat_id}")
        pending.add_message("user", "continue writing")
        pending.metadata[PENDING_USER_TURN_KEY] = True
        if chat_id == "child":
            pending.metadata["session_type"] = "subagent"
        _persist(sessions, pending)

    partial = sessions.get_or_create("websocket:partial")
    partial.add_message("user", "inspect")
    checkpoint = tools_session.metadata[RUNTIME_CHECKPOINT_KEY]
    background = sessions.get_or_create("websocket:background")
    background.add_message("user", "older request")
    background.metadata[RUNTIME_CHECKPOINT_KEY] = checkpoint
    _persist(sessions, background)
    partial.metadata[PENDING_USER_TURN_KEY] = True
    partial.metadata[RUNTIME_CHECKPOINT_KEY] = {
        **checkpoint,
        "completed_tool_results": [{**checkpoint["completed_tool_results"][0], "_recovery_interrupted": True}],
    }
    _persist(sessions, partial)

    failed = sessions.get_or_create("websocket:failed")
    failed.add_message("user", "failed request")
    failed.metadata[PENDING_USER_TURN_KEY] = True
    _persist(sessions, failed)

    coordinator, bus, restarted = _coordinator(phases_dir)
    try:
        await coordinator.turn_completed(failed.key, failure_kind="internal")
        await coordinator.scan()
        queued = _drain_inbound(bus)
        assert sorted(msg.chat_id for msg in queued) == ["input", "tools-completed"]
        notice = coordinator.startup_notice()
        assert notice and notice["count"] == 2 and notice["id"]
        assert restarted.get_or_create(partial.key).metadata[RECOVERY_METADATA_KEY]["reason"] == "tool_state_unknown"
        events_by_chat: dict[str, list] = {}
        for msg in _drain_outbound(bus):
            events_by_chat.setdefault(msg.chat_id, []).append(msg.event)

        restored_tools = restarted.get_or_create("websocket:tools-completed")
        assert restored_tools.messages[-1]["content"] == "saved result"
        assert RUNTIME_CHECKPOINT_KEY not in restored_tools.metadata
        assert restored_tools.metadata[RECOVERY_METADATA_KEY]["status"] == "resuming"

        restored_uncertain = restarted.get_or_create("websocket:awaiting-tools")
        assert restored_uncertain.metadata[RECOVERY_METADATA_KEY]["status"] == "awaiting_user"
        assert restored_uncertain.metadata[RECOVERY_METADATA_KEY]["reason"] == "tool_state_unknown"
        assert restored_uncertain.messages[-1]["_recovery_interrupted"] is True
        uncertain_event = events_by_chat["awaiting-tools"][0]
        assert isinstance(uncertain_event, RecoveryStateEvent)
        assert uncertain_event.status == "awaiting_user"

        for pending in (True, False):
            chat_id = f"final-{pending}"
            restored_final = restarted.get_or_create(f"websocket:{chat_id}")
            assert restored_final.messages[-1]["content"] == "already finished", pending
            first, second = events_by_chat[chat_id][:2]
            assert isinstance(first, RecoveryStateEvent) and first.status == "recovered", pending
            assert isinstance(second, SessionUpdatedEvent), pending

        await coordinator.scan()
        assert coordinator.startup_notice() is None and bus.inbound.empty()
        for msg in queued:
            assert not await coordinator.admit(msg)
            assert restarted.get_or_create(msg.session_key).metadata[RECOVERY_METADATA_KEY]["reason"] == "loop_guard"
    finally:
        await restarted.state.aclose()


@pytest.mark.asyncio
async def test_unknown_and_malformed_checkpoints_block_continue_and_allow_dismiss(
    tmp_path: Path,
) -> None:
    malformed_dir = _case_dir(tmp_path, "malformed_all")
    sessions = _sessions(malformed_dir)

    def seed(chat_id: str, user_text: str, checkpoint: dict) -> None:
        s = sessions.get_or_create(f"websocket:{chat_id}")
        s.messages.append({"role": "user", "content": user_text})
        s.metadata[PENDING_USER_TURN_KEY] = True
        s.metadata[RUNTIME_CHECKPOINT_KEY] = checkpoint
        _persist(sessions, s)

    seed("unknown-phase", "deploy it", {"phase": "future_phase"})
    seed("malformed-unknown", "deploy it", {
        "phase": "future_phase",
        "assistant_message": "invalid",
        "completed_tool_results": 3,
        "pending_tool_calls": [{"id": "call-1", "function": "invalid"}],
    })
    seed("malformed-known", "send it", {
        "phase": "tools_completed",
        "assistant_message": {"role": "assistant", "content": "working"},
        "completed_tool_results": "missing durable results",
        "pending_tool_calls": [],
    })
    seed("malformed-final", "answer", {
        "phase": "final_response",
        "assistant_message": "not an answer row",
        "completed_tool_results": [],
        "pending_tool_calls": [],
    })
    for earlier_round in (False, True):
        cp: dict = {
            "phase": "tools_completed",
            "assistant_message": {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"id": "call-1", "function": {"name": "send_email"}},
                    {"id": "call-2", "function": {"name": "send_email"}},
                ],
            },
            "completed_tool_results": [
                {
                    "role": "tool",
                    "tool_call_id": "call-1",
                    "name": "send_email",
                    "content": "sent",
                }
            ],
            "pending_tool_calls": [],
        }
        if earlier_round:
            cp = {
                "phase": "final_response",
                "assistant_message": {"role": "assistant", "content": "finished"},
                "completed_tool_results": [],
                "pending_tool_calls": [],
                "preceding_messages": [cp["assistant_message"], *cp["completed_tool_results"]],
            }
        seed(f"missing-tool-{earlier_round}", "send both", cp)
    seed("empty-final", "answer", {
        "phase": "final_response",
        "assistant_message": {"role": "assistant", "content": ""},
        "completed_tool_results": [],
        "pending_tool_calls": [],
    })

    coordinator, bus, restarted = _coordinator(malformed_dir)
    try:
        await coordinator.scan()
        assert bus.inbound.empty()

        restored = restarted.get_or_create("websocket:unknown-phase")
        assert restored.metadata[RECOVERY_METADATA_KEY]["status"] == "awaiting_user"
        assert restored.metadata[RECOVERY_METADATA_KEY]["reason"] == "checkpoint_unknown"
        assert restored.metadata[RECOVERY_METADATA_KEY]["can_continue"] is False
        assert RUNTIME_CHECKPOINT_KEY not in restored.metadata
        assert PENDING_USER_TURN_KEY not in restored.metadata
        assert [message["role"] for message in restored.messages] == ["user", "assistant"]
        assert restored.messages[-1]["_recovery_interrupted"] is True
        with pytest.raises(RecoveryActionError, match="context is unavailable"):
            await coordinator.handle_action(
                "continue",
                {"chat_id": "unknown-phase", "recovery_id": restored.metadata[RECOVERY_METADATA_KEY]["recovery_id"]},
            )
        dismissed = await coordinator.handle_action(
            "dismiss",
            {"chat_id": "unknown-phase", "recovery_id": restored.metadata[RECOVERY_METADATA_KEY]["recovery_id"]},
        )
        assert dismissed["status"] == "recovered"

        mu = restarted.get_or_create("websocket:malformed-unknown")
        mu_state = mu.metadata[RECOVERY_METADATA_KEY]
        result = await coordinator.handle_action(
            "dismiss",
            {"chat_id": "malformed-unknown", "recovery_id": mu_state["recovery_id"]},
        )
        assert result["status"] == "recovered"
        assert RUNTIME_CHECKPOINT_KEY not in mu.metadata

        mk = restarted.get_or_create("websocket:malformed-known")
        mk_state = mk.metadata[RECOVERY_METADATA_KEY]
        assert mk_state["status"] == "awaiting_user"
        assert mk_state["reason"] == "checkpoint_invalid"
        assert mk_state["can_continue"] is False
        with pytest.raises(RecoveryActionError, match="context is unavailable"):
            await coordinator.handle_action(
                "continue",
                {"chat_id": "malformed-known", "recovery_id": mk_state["recovery_id"]},
            )

        mf = restarted.get_or_create("websocket:malformed-final")
        mf_state = mf.metadata[RECOVERY_METADATA_KEY]
        assert mf_state["status"] == "awaiting_user"
        assert mf_state["reason"] == "checkpoint_invalid"
        assert mf_state["can_continue"] is False
        assert RUNTIME_CHECKPOINT_KEY not in mf.metadata
        assert PENDING_USER_TURN_KEY not in mf.metadata
        assert [message["role"] for message in mf.messages] == ["user", "assistant"]
        assert mf.messages[-1]["_recovery_interrupted"] is True
        assert all("tool_calls" not in message for message in mf.messages)

        for earlier_round in (False, True):
            mt = restarted.get_or_create(f"websocket:missing-tool-{earlier_round}")
            mt_state = mt.metadata[RECOVERY_METADATA_KEY]
            assert mt_state["status"] == "awaiting_user", earlier_round
            assert mt_state["reason"] == "checkpoint_invalid", earlier_round
            assert mt_state["can_continue"] is False, earlier_round
            assert RUNTIME_CHECKPOINT_KEY not in mt.metadata, earlier_round
            assert PENDING_USER_TURN_KEY not in mt.metadata, earlier_round
            assert [message["role"] for message in mt.messages] == ["user", "assistant"], earlier_round
            assert mt.messages[-1]["_recovery_interrupted"] is True, earlier_round
            assert all("tool_calls" not in message for message in mt.messages), earlier_round

        ef_state = restarted.get_or_create("websocket:empty-final").metadata[RECOVERY_METADATA_KEY]
        assert ef_state["status"] == "awaiting_user"
        assert ef_state["reason"] == "checkpoint_invalid"
        assert ef_state["can_continue"] is False
    finally:
        await restarted.state.aclose()


@pytest.mark.asyncio
async def test_recovery_actions_continue_dismiss_and_stale_rejection(tmp_path: Path) -> None:
    actions_dir = _case_dir(tmp_path, "actions")
    seed_sessions = _sessions(actions_dir)

    cont = seed_sessions.get_or_create("websocket:continue")
    cont.messages.append({"role": "user", "content": "continue"})
    cont.metadata[PENDING_USER_TURN_KEY] = True
    cont.metadata[RECOVERY_METADATA_KEY] = {"status": "awaiting_user", "recovery_id": "interrupted"}
    _persist(seed_sessions, cont)

    stale = seed_sessions.get_or_create("websocket:stale")
    stale.metadata[RECOVERY_METADATA_KEY] = {
        "status": "awaiting_user",
        "recovery_id": "current",
        "attempts": 0,
    }
    _persist(seed_sessions, stale)

    dismiss = seed_sessions.get_or_create("websocket:dismiss")
    dismiss.metadata[RECOVERY_METADATA_KEY] = {
        "status": "awaiting_user",
        "recovery_id": "current",
        "attempts": 0,
    }
    _persist(seed_sessions, dismiss)

    coordinator, bus, restarted = _coordinator(actions_dir)
    try:
        await coordinator.scan()
        assert bus.inbound.empty()

        def check_continue_order(message: OutboundMessage) -> OutboundMessage:
            saved = restarted.read_session_snapshot(cont.key)
            assert saved is not None
            assert saved.metadata[RECOVERY_METADATA_KEY]["status"] == "resuming"
            assert bus.inbound.empty()
            return message

        _drain_outbound(bus)
        bus.prepare_outbound = check_continue_order
        state = restarted.get_or_create("websocket:continue").metadata[RECOVERY_METADATA_KEY]
        result = await coordinator.handle_action(
            "continue",
            {"chat_id": "continue", "recovery_id": state["recovery_id"]},
        )
        bus.prepare_outbound = None
        assert result["status"] == "resuming"
        first, second = _drain_outbound(bus)
        assert isinstance(first.event, RecoveryStateEvent) and first.event.status == "resuming"
        assert isinstance(second.event, SessionUpdatedEvent) and second.event.scope == "thread"
        assert bus.inbound.get_nowait().metadata["_webui_recovery_id"] == state["recovery_id"]

        with pytest.raises(RecoveryActionError, match="stale"):
            await coordinator.handle_action(
                "continue",
                {"chat_id": "stale", "recovery_id": "old"},
            )
        result = await coordinator.handle_action(
            "continue",
            {"chat_id": "stale", "recovery_id": "current"},
        )
        assert result["status"] == "resuming"
        assert bus.inbound.get_nowait().metadata["_webui_recovery_id"] == "current"

        result = await coordinator.handle_action(
            "dismiss",
            {"chat_id": "dismiss", "recovery_id": "current"},
        )
        assert result["status"] == "recovered"
        assert bus.inbound.empty()
    finally:
        await restarted.state.aclose()


@pytest.mark.asyncio
async def test_new_input_superseding_and_channel_isolation(tmp_path: Path) -> None:
    supersede_dir = _case_dir(tmp_path, "supersede")
    seed = _sessions(supersede_dir)

    waiting = seed.get_or_create("websocket:waiting")
    waiting.messages.append({"role": "user", "content": "old request"})
    waiting.metadata[PENDING_USER_TURN_KEY] = True
    _persist(seed, waiting)

    for channel in ("websocket", "discord"):
        ch = seed.get_or_create(f"websocket:channel-{channel}")
        ch.metadata[RECOVERY_METADATA_KEY] = {
            "status": "resuming",
            "recovery_id": "active",
            "attempts": 1,
        }
        _persist(seed, ch)

    mf = seed.get_or_create("websocket:after-model-failure")
    mf.messages = [{"role": "user", "content": "finish this"}]
    mf.provider_state = ProviderConversationState(
        kind="openai_responses", provider="openai_codex", model="test-model", version=1,
        payload={"response_id": "saved-response"},
    )
    _persist(seed, mf)

    coordinator, bus, sessions = _coordinator(supersede_dir)
    try:
        await coordinator.scan()
        _drain_outbound(bus)

        newer = InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="waiting",
            content="new request",
        )
        assert await coordinator.admit(newer) is True
        restored = sessions.get_or_create("websocket:waiting")
        assert restored.messages[-1]["_recovery_interrupted"] is True
        assert sum(
            message.get("_recovery_interrupted") is True
            for message in restored.messages
        ) == 1
        assert restored.metadata[RECOVERY_METADATA_KEY]["reason"] == "superseded"
        _drain_outbound(bus)

        for channel in ("websocket", "discord"):
            chat_id = f"channel-{channel}"
            key = f"websocket:{chat_id}"
            await sessions.state.update_metadata(key, {
                RECOVERY_METADATA_KEY: {
                    "status": "resuming",
                    "recovery_id": "active",
                    "attempts": 1,
                },
            })
            started = asyncio.Event()

            async def _active_recovery(_started: asyncio.Event = started) -> None:
                _started.set()
                await asyncio.Event().wait()

            task = asyncio.create_task(_active_recovery())
            await started.wait()
            coordinator.register_recovery_task(key, task)

            ch_newer = InboundMessage(
                channel=channel,
                sender_id="user",
                chat_id=chat_id,
                content="new request",
                session_key_override=key,
            )
            try:
                assert await coordinator.admit(ch_newer) is True, channel
                restored_ch = sessions.get_or_create(key)
                if channel == "websocket":
                    assert task.cancelled()
                    assert restored_ch.metadata[RECOVERY_METADATA_KEY]["reason"] == "superseded"
                    assert restored_ch.messages[-1]["_recovery_interrupted"] is True
                    first = bus.outbound.get_nowait().event
                    second = bus.outbound.get_nowait().event
                    assert isinstance(first, RecoveryStateEvent)
                    assert isinstance(second, SessionUpdatedEvent)
                else:
                    assert not task.done()
                    assert restored_ch.metadata[RECOVERY_METADATA_KEY] == {
                        "status": "resuming", "recovery_id": "active", "attempts": 1,
                    }
                assert bus.outbound.empty(), channel
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

        await coordinator.turn_completed("websocket:after-model-failure", failure_kind="model")
        before = sessions.get_or_create("websocket:after-model-failure")
        assert before.provider_state is not None
        await coordinator.admit(InboundMessage(
            channel="websocket", sender_id="user", chat_id="after-model-failure", content="new request",
        ))
        after = sessions.get_or_create("websocket:after-model-failure")
        assert after.messages == before.messages
        assert after.provider_state == before.provider_state
        assert after.metadata[RECOVERY_METADATA_KEY]["reason"] == "superseded"
    finally:
        await sessions.state.aclose()


@pytest.mark.asyncio
async def test_model_failure_recovery_image_rejection_and_sanitization(tmp_path: Path) -> None:
    case = _case_dir(tmp_path, "model_failures")
    seed = _sessions(case)
    error_cases = [
        ("connection", True),
        ("empty_final_response", False),
        ("empty_final_response_length", False),
        ("context_window_exceeded", False),
    ]
    for error_kind, reply_preserved in error_cases:
        s = seed.get_or_create(f"websocket:fail-{error_kind}")
        s.messages = [{"role": "user", "content": "finish this"}]
        if reply_preserved:
            s.messages.append({"role": "assistant", "content": "saved reply", "_interrupted": True})
        _persist(seed, s)

    image_cases: dict[str, list[dict]] = {}
    for progress in ("none", "reply", "tool"):
        s = seed.get_or_create(f"websocket:img-{progress}")
        s.messages = [{"role": "user", "content": "read this image"}]
        if progress == "reply":
            s.messages.append({"role": "assistant", "content": "saved reply", "_interrupted": True})
        else:
            if progress == "tool":
                s.messages.extend([
                    {"role": "assistant", "content": "", "tool_calls": [{"id": "call-1"}]},
                    {"role": "tool", "content": "saved result", "tool_call_id": "call-1"},
                    {"role": "user", "content": "continue", "_hidden_history": {"kind": "internal_continuation"}},
                ])
            s.messages.append({"role": "assistant", "content": "[Assistant reply unavailable due to model error.]"})
        _persist(seed, s)
        image_cases[progress] = list(s.messages)

    san = seed.get_or_create("websocket:sanitize")
    san.messages = [{"role": "user", "content": "hello"}]
    _persist(seed, san)

    live_events: dict[str, RecoveryStateEvent] = {}
    coordinator, bus, sessions = _coordinator(case)
    try:
        for error_kind, _reply_preserved in error_cases:
            await coordinator.turn_completed(
                f"websocket:fail-{error_kind}", failure_kind="model", failure_error_kind=error_kind,
            )
            live = bus.outbound.get_nowait().event
            assert isinstance(live, RecoveryStateEvent), error_kind
            assert live.failure_error_kind == error_kind
            live_events[error_kind] = live
            _drain_outbound(bus)
        assert bus.inbound.empty()
    finally:
        await sessions.state.aclose()

    coordinator, bus, sessions = _coordinator(case)
    try:
        await coordinator.scan()
        assert bus.inbound.empty()
        _drain_outbound(bus)
        projection = WebUISessionProjection(sessions)
        for error_kind, reply_preserved in error_cases:
            chat_id = f"fail-{error_kind}"
            key = f"websocket:{chat_id}"
            attached = await projection.attach_fields(key)
            state = attached["recovery_state"]
            assert state["failure_error_kind"] == live_events[error_kind].failure_error_kind
            assert state.get("reply_preserved", False) is reply_preserved
            assert state["status"] == "awaiting_user"
            payload = {"chat_id": chat_id, "recovery_id": state["recovery_id"]}
            await coordinator.handle_action("continue", payload)
            with pytest.raises(RecoveryActionError):
                await coordinator.handle_action("continue", payload)
            continuation = bus.inbound.get_nowait()
            assert continuation.metadata["_skip_user_persist"] is True
            assert bus.inbound.empty()
            await coordinator.turn_completed(key, failure_kind="model", failure_error_kind="authentication")
            failed_again = sessions.get_or_create(key).metadata[RECOVERY_METADATA_KEY]
            assert failed_again["status"] == "awaiting_user"
            assert failed_again["failure_error_kind"] == "authentication"
            with pytest.raises(RecoveryActionError, match="stale"):
                await coordinator.handle_action("continue", payload)
            _drain_outbound(bus)

        for progress, expected_messages in image_cases.items():
            key = f"websocket:img-{progress}"
            await coordinator.turn_completed(
                key, failure_kind="model", failure_error_kind="image_request_rejected",
            )
            event = bus.outbound.get_nowait().event
            assert isinstance(event, RecoveryStateEvent), progress
            assert event.failure_error_kind == "image_request_rejected", progress
            saved = sessions.get_or_create(key)
            assert saved.messages == expected_messages, progress
            if progress == "none":
                assert (event.status, event.reason) == ("recovered", "input_rejected")
                assert saved.metadata[RECOVERY_METADATA_KEY]["status"] == "recovered"
            else:
                assert (event.status, event.reason) == ("awaiting_user", "model_request_failed")
                assert saved.metadata[RECOVERY_METADATA_KEY]["status"] == "awaiting_user"
            _drain_outbound(bus)

        await coordinator.turn_completed(
            "websocket:sanitize",
            failure_kind="model",
            failure_error_kind="authentication",
            failure_provider="openai",
            failure_model="openai/gpt-4o",
            failure_detail="401 Unauthorized: Bearer sk-secret-1234567890 failed on https://user:pw@api.example.com/v1?api_key=abc123",
        )
        event = bus.outbound.get_nowait().event
        assert isinstance(event, RecoveryStateEvent)
        assert event.failure_error_kind == "authentication"
        assert event.failure_provider == "openai"
        assert event.failure_model == "openai/gpt-4o"
        assert event.failure_detail is not None
        assert "401 Unauthorized" in event.failure_detail
        assert "sk-secret-1234567890" not in event.failure_detail
        assert "user:pw@" not in event.failure_detail
        assert "abc123" not in event.failure_detail
        assert "[redacted]" in event.failure_detail

        saved_state = recovery_state_from_metadata(sessions.get_or_create("websocket:sanitize").metadata)
        assert saved_state is not None
        assert saved_state["failure_provider"] == "openai"
        assert saved_state["failure_model"] == "openai/gpt-4o"
        assert saved_state["failure_detail"] == event.failure_detail
    finally:
        await sessions.state.aclose()


@pytest.mark.asyncio
async def test_scan_failure_is_visible_instead_of_aborting_other_sessions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    coordinator, bus, sessions = _coordinator(tmp_path)
    keys = {"websocket:first", "websocket:second"}
    for key in sorted(keys):
        session = sessions.get_or_create(key)
        session.add_message("user", f"finish {key}")
        session.metadata[PENDING_USER_TURN_KEY] = True
        _persist(sessions, session)
    recover_session = RecoveryCoordinator._recover_session
    attempted = []

    async def fail_first(self, session: Session, chat_id: str, *, unfinished: bool) -> None:
        attempted.append((session.key, chat_id))
        if len(attempted) == 1:
            raise RuntimeError("boom")
        await recover_session(self, session, chat_id, unfinished=unfinished)

    monkeypatch.setattr(RecoveryCoordinator, "_recover_session", fail_first)
    try:
        await coordinator.scan()

        assert len(attempted) == 2
        assert {key for key, _ in attempted} == keys
        failed_key, failed_chat = attempted[0]
        healthy_key, healthy_chat = attempted[1]
        state = sessions.read_session_snapshot(failed_key).metadata[RECOVERY_METADATA_KEY]
        assert state["status"] == "failed"
        assert state["reason"] == "recovery_failed"
        assert state["can_continue"] is False
        healthy = sessions.read_session_snapshot(healthy_key)
        healthy_state = healthy.metadata[RECOVERY_METADATA_KEY]
        assert healthy_state["status"] == "resuming"
        assert healthy_state["reason"] == "auto_resumed"
        assert healthy.metadata[PENDING_USER_TURN_KEY] is True
        assert [message["content"] for message in healthy.messages] == [f"finish {healthy_key}"]
        assert [msg.session_key for msg in _drain_inbound(bus)] == [healthy_key]
        messages = []
        while not bus.outbound.empty():
            messages.append(bus.outbound.get_nowait())
        recovery_messages = [message for message in messages if isinstance(message.event, RecoveryStateEvent)]
        assert [(message.channel, message.chat_id, message.event.status, message.event.recovery_id)
                for message in recovery_messages] == [
            ("websocket", failed_chat, "failed", state["recovery_id"]),
            ("websocket", healthy_chat, "resuming", healthy_state["recovery_id"]),
        ]
        assert recovery_messages[0].event.can_continue is False
        assert recovery_messages[1].event.reason == "auto_resumed"

        with pytest.raises(RecoveryActionError, match="context is unavailable"):
            await coordinator.handle_action(
                "continue",
                {"chat_id": failed_chat, "recovery_id": state["recovery_id"]},
            )
    finally:
        await sessions.state.aclose()
