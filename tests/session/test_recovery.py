from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from nanobot.bus.events import InboundMessage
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


@pytest.fixture(autouse=True)
def _isolate_webui_transcripts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Recovery scans must discover only test-owned transcripts, not active user chats."""
    webui_dir = tmp_path / "isolated-webui"
    webui_dir.mkdir()
    monkeypatch.setattr(history_module, "get_webui_dir", lambda: webui_dir)


def _persist(manager: SessionManager, session: Session) -> None:
    session.metadata["webui"] = True
    manager.save(session)


def _coordinator(workspace: Path) -> tuple[RecoveryCoordinator, MessageBus, SessionManager]:
    bus = MessageBus()
    sessions = SessionManager(workspace)
    return RecoveryCoordinator(sessions, bus), bus, sessions


@pytest.mark.asyncio
async def test_startup_preserves_interrupted_retired_session_without_resuming(tmp_path: Path):
    coordinator, bus, sessions = _coordinator(tmp_path)
    shared = sessions.get_or_create("unified:default")
    shared.add_message("user", "Old shared request")
    shared.metadata.update(last_channel="websocket:chat", **{PENDING_USER_TURN_KEY: True})
    _persist(sessions, shared)

    await coordinator.scan()

    retained = await sessions.state.read(shared.key)
    assert retained is not None
    assert retained.messages == shared.messages
    assert retained.metadata == shared.metadata
    assert bus.inbound.empty() and bus.outbound.empty()


@pytest.mark.asyncio
async def test_restart_before_model_call_waits_for_confirmation(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "finish this"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    _persist(sessions, session)

    coordinator, bus, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    assert bus.inbound.empty()
    restored = restarted.get_or_create("websocket:chat")
    assert restored.metadata[PENDING_USER_TURN_KEY] is True
    assert restored.metadata[RECOVERY_METADATA_KEY]["status"] == "awaiting_user"
    assert restored.metadata[RECOVERY_METADATA_KEY]["reason"] == "restart_requires_confirmation"


@pytest.mark.asyncio
async def test_stale_incomplete_transcript_waits_for_confirmation(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    _persist(sessions, session)
    incomplete = HistoryFact(HistoryKind.COMPLETION, {"transcript_incomplete": True}, turn_id="failed-persistence")
    sessions.append_history(session.key, [incomplete])

    coordinator, bus, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    assert bus.inbound.empty()
    state = restarted.get_or_create("websocket:chat").metadata[RECOVERY_METADATA_KEY]
    assert state["status"] == "awaiting_user"
    assert state["reason"] == "interrupted_without_checkpoint"
    assert await restarted.state.project_history(session.key, lambda history: history.all_facts()) == [incomplete]
    event = bus.outbound.get_nowait().event
    assert isinstance(event, RecoveryStateEvent)
    assert event.status == "awaiting_user"


@pytest.mark.asyncio
async def test_materialized_interruption_can_continue_from_saved_context(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.extend(
        [
            {"role": "user", "content": "research this"},
            {"role": "assistant", "content": "I will check."},
            {"role": "tool", "tool_call_id": "search-1", "content": "saved result"},
        ]
    )
    _persist(sessions, session)
    # A model request after a saved tool result is not a terminal reply. On
    # restart the last decisive display fact is still the earlier tool activity.
    sessions.append_history(session.key, [
        HistoryFact(HistoryKind.TOOL_ACTIVITY, {"text": "search"}, turn_id="work", sequence=3),
        HistoryFact(HistoryKind.MODEL_REQUEST, {"request_id": "next"}, turn_id="work", sequence=4),
    ])

    coordinator, bus, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    state = restarted.get_or_create("websocket:chat").metadata[RECOVERY_METADATA_KEY]
    assert state["status"] == "awaiting_user"
    assert state["reason"] == "interrupted_with_saved_context"
    assert "can_continue" not in state
    last = await restarted.state.project_history(session.key, lambda history: history.all_facts()[-1])
    assert (last.kind, last.turn_id, last.sequence) == (HistoryKind.COMPLETION, "work", 5)
    event = bus.outbound.get_nowait().event
    assert isinstance(event, RecoveryStateEvent)
    assert event.can_continue is None

    await coordinator.handle_action(
        "continue",
        {"chat_id": "chat", "recovery_id": state["recovery_id"]},
    )

    continuation = bus.inbound.get_nowait()
    assert continuation.session_key_override == "websocket:chat"


@pytest.mark.asyncio
@pytest.mark.parametrize("tail", [
    '{"event":"message","chat_id":"unfinished","kind":"progress","text":"Working"}\n',
    # The legacy importer retains incomplete markers on nonterminal facts too.
    '{"event":"stream_end","chat_id":"unfinished","text":"partial","transcript_incomplete":true}\n'
    '{"event":"turn_end","chat_id":"unfinished"}\n',
], ids=["open-activity", "earlier-incomplete-marker"])
async def test_transcript_only_interruption_is_discovered_without_materializing_completed_history(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    tail: str,
) -> None:
    webui_dir = tmp_path / "webui"
    webui_dir.mkdir()
    monkeypatch.setattr(history_module, "get_webui_dir", lambda: webui_dir)
    unfinished_key = "websocket:unfinished"
    completed_key = "websocket:completed"
    (webui_dir / f"{SessionManager.safe_key(unfinished_key)}.jsonl").write_text(
        '{"event":"user","chat_id":"unfinished","text":"keep going"}\n' + tail,
        encoding="utf-8",
    )
    (webui_dir / f"{SessionManager.safe_key(completed_key)}.jsonl").write_text(
        '{"event":"user","chat_id":"completed","text":"done"}\n'
        '{"event":"message","chat_id":"completed","text":"finished"}\n'
        '{"event":"turn_end","chat_id":"completed"}\n',
        encoding="utf-8",
    )
    coordinator, bus, sessions = _coordinator(tmp_path / "workspace")

    await coordinator.scan()

    restored = sessions.get_or_create(unfinished_key)
    assert restored.metadata[RECOVERY_METADATA_KEY]["status"] == "awaiting_user"
    assert restored.metadata[RECOVERY_METADATA_KEY]["reason"] == "interrupted_without_checkpoint"
    assert restored.metadata[RECOVERY_METADATA_KEY]["can_continue"] is False
    completed = sessions.get_existing(completed_key)
    assert completed is not None and completed.messages == []
    assert RECOVERY_METADATA_KEY not in completed.metadata
    event = bus.outbound.get_nowait().event
    assert isinstance(event, RecoveryStateEvent)
    assert event.status == "awaiting_user"
    assert event.can_continue is False
    assert bus.outbound.get_nowait().event.scope == "thread"
    assert bus.outbound.empty()

    with pytest.raises(RecoveryActionError, match="context is unavailable"):
        await coordinator.handle_action(
            "continue",
            {"chat_id": "unfinished", "recovery_id": event.recovery_id},
        )


@pytest.mark.asyncio
async def test_scan_loads_only_sessions_that_need_webui_recovery(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sessions = SessionManager(tmp_path)
    for key in ("telegram:idle", "discord:pending", "websocket:idle"):
        session = sessions.get_or_create(key)
        if key == "discord:pending":
            session.metadata[PENDING_USER_TURN_KEY] = True
        _persist(sessions, session)
    sessions.append_history("websocket:idle", [
        HistoryFact(HistoryKind.FILE_ACTIVITY, {"edits": [{"diff": "-old\n+new\n" * 4096}]}, turn_id="settled"),
        HistoryFact(HistoryKind.ANSWER, turn_id="settled"), HistoryFact(HistoryKind.FORK_BOUNDARY),
    ])
    pending = sessions.get_or_create("websocket:pending")
    pending.metadata[PENDING_USER_TURN_KEY] = True
    _persist(sessions, pending)
    # Identical timestamps from an import must retain list_sessions' order,
    # even when the two candidates are found via different kinds of evidence.
    active = Session(key="websocket:activity", updated_at=pending.updated_at)
    sessions.save(active)
    sessions.append_history(active.key, [HistoryFact(HistoryKind.REASONING)])

    coordinator, _, restarted = _coordinator(tmp_path)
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

    monkeypatch.setattr(restarted.state, "read", tracked_read)
    monkeypatch.setattr(HistoryFact, "decode", staticmethod(decode_fact))

    await coordinator.scan()

    assert loaded == [pending.key, active.key]


@pytest.mark.asyncio
@pytest.mark.parametrize("interrupted_turn, activity", [("original", False), ("original", True), ("recovery:previous", True)])
async def test_restart_closes_interrupted_turn_before_requeuing_followup(
    tmp_path: Path, interrupted_turn: str, activity: bool,
) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "old request"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    record_pending_followup(session, InboundMessage(
        channel="websocket", sender_id="user", chat_id="chat", content="new request",
        metadata={"webui": True, "webui_turn_id": "queued"},
    ))
    _persist(sessions, session)
    facts = [HistoryFact(HistoryKind.INPUT, {"text": "old request"}, turn_id="original", phase="user")]
    if interrupted_turn != "original":
        facts.append(HistoryFact(HistoryKind.COMPLETION, {"outcome": "interrupted"}, turn_id="original", phase="complete"))
    if activity:
        facts.append(HistoryFact(HistoryKind.TOOL_ACTIVITY, {"text": "waiting"}, turn_id=interrupted_turn, phase="activity", sequence=7))
    facts.append(HistoryFact(HistoryKind.INPUT, {"text": "new request"}, turn_id="queued", phase="user"))
    sessions.append_history(session.key, facts)

    coordinator, bus, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    def completions(history):
        return [fact for fact in history.all_facts() if fact.kind is HistoryKind.COMPLETION]

    ended = await restarted.state.project_history(session.key, completions)
    assert interrupted_turn in {fact.turn_id for fact in ended}
    assert "queued" not in {fact.turn_id for fact in ended}
    assert all(fact.content["outcome"] == "interrupted" for fact in ended)
    queued = bus.inbound.get_nowait()
    assert queued.metadata["webui_turn_id"] == "queued"
    assert await coordinator.admit(queued)
    assert (await restarted.state.get(session.key)).metadata[RECOVERY_METADATA_KEY]["reason"] == "superseded"

    # Repeated startup must not append another completion or lose the queued input.
    await coordinator.scan()
    assert await restarted.state.project_history(session.key, completions) == ended
    assert len(pending_followups(await restarted.state.get(session.key))) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("cross_session", [False, True])
async def test_live_turn_followup_survives_restart_until_it_is_committed(tmp_path: Path, cross_session: bool) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    _persist(sessions, session)
    metadata = {SESSION_MESSAGE_METADATA_KEY: {
        "message_id": "source-message", "created_at_ms": 1, "expect_reply": False,
        "source_handle": "luma", "source_session_key": "websocket:source", "target_session_key": session.key,
    }} if cross_session else {"webui": True}
    message = InboundMessage(
        channel="system" if cross_session else "websocket", sender_id="session" if cross_session else "user",
        chat_id=session.key if cross_session else "chat", content="/stop" if cross_session else "also check the logs", metadata=metadata,
        session_key_override=session.key, input_role="user" if cross_session else None,
    )
    followup_id = record_pending_followup(session, message)
    assert followup_id is not None
    sessions.save(session)

    coordinator, bus, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    queued = bus.inbound.get_nowait()
    assert (queued.channel, queued.content, queued.input_role, queued.timestamp) == (
        message.channel, message.content, message.input_role, message.timestamp,
    )
    assert queued.session_key == session.key
    assert queued.require_existing_session
    if cross_session:
        assert queued.metadata[SESSION_MESSAGE_METADATA_KEY] == metadata[SESSION_MESSAGE_METADATA_KEY]
    assert queued.metadata["_recovery_followup_id"] == followup_id
    restored = restarted.get_or_create("websocket:chat")
    assert record_pending_followup(restored, queued) == followup_id
    assert len(pending_followups(restored)) == 1

    acknowledge_pending_followups(restored, [followup_id])
    assert PENDING_FOLLOWUPS_KEY not in restored.metadata


def test_followup_journal_keeps_every_uncommitted_message(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    followup_ids = [
        record_pending_followup(
            session,
            InboundMessage(
                channel="websocket",
                sender_id="user",
                chat_id="chat",
                content=f"follow-up-{index}",
                metadata={"webui": True},
            ),
        )
        for index in range(21)
    ]

    assert all(followup_ids)
    sessions.save(session)
    restarted = SessionManager(tmp_path)
    restored = restarted.get_or_create("websocket:chat")
    assert [message.content for message in pending_followups(restored)] == [
        f"follow-up-{index}" for index in range(21)
    ]


def test_requeued_followup_preserves_its_journal_id(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    original_id = record_pending_followup(
        session,
        InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="chat",
            content="also check the logs",
            metadata={"webui": True},
        ),
    )
    assert original_id is not None

    recovered = pending_followups(session)[0]
    assert record_pending_followup(session, recovered) == original_id
    assert [record["id"] for record in session.metadata[PENDING_FOLLOWUPS_KEY]] == [
        original_id
    ]


@pytest.mark.asyncio
async def test_completed_tools_wait_for_confirmation_after_restart(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "inspect"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    session.metadata[RUNTIME_CHECKPOINT_KEY] = {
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
    _persist(sessions, session)

    coordinator, bus, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    assert bus.inbound.empty()
    restored = restarted.get_or_create("websocket:chat")
    assert restored.messages[-1]["content"] == "saved result"
    assert RUNTIME_CHECKPOINT_KEY not in restored.metadata
    assert restored.metadata[RECOVERY_METADATA_KEY]["status"] == "awaiting_user"


@pytest.mark.asyncio
async def test_uncertain_tool_is_never_replayed(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "send it"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    session.metadata[RUNTIME_CHECKPOINT_KEY] = {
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
    _persist(sessions, session)

    coordinator, bus, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    assert bus.inbound.empty()
    restored = restarted.get_or_create("websocket:chat")
    assert restored.metadata[RECOVERY_METADATA_KEY]["status"] == "awaiting_user"
    assert restored.metadata[RECOVERY_METADATA_KEY]["reason"] == "tool_state_unknown"
    assert restored.messages[-1]["_recovery_interrupted"] is True
    event = bus.outbound.get_nowait().event
    assert isinstance(event, RecoveryStateEvent)
    assert event.status == "awaiting_user"


@pytest.mark.asyncio
async def test_unknown_checkpoint_waits_for_confirmation(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "deploy it"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    session.metadata[RUNTIME_CHECKPOINT_KEY] = {"phase": "future_phase"}
    _persist(sessions, session)

    coordinator, bus, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    assert bus.inbound.empty()
    restored = restarted.get_or_create("websocket:chat")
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
            {
                "chat_id": "chat",
                "recovery_id": restored.metadata[RECOVERY_METADATA_KEY]["recovery_id"],
            },
        )

    dismissed = await coordinator.handle_action(
        "dismiss",
        {
            "chat_id": "chat",
            "recovery_id": restored.metadata[RECOVERY_METADATA_KEY]["recovery_id"],
        },
    )
    assert dismissed["status"] == "recovered"


@pytest.mark.asyncio
async def test_malformed_checkpoint_can_always_be_dismissed(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "deploy it"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    session.metadata[RUNTIME_CHECKPOINT_KEY] = {
        "phase": "future_phase",
        "assistant_message": "invalid",
        "completed_tool_results": 3,
        "pending_tool_calls": [{"id": "call-1", "function": "invalid"}],
    }
    _persist(sessions, session)

    coordinator, _, restarted = _coordinator(tmp_path)
    await coordinator.scan()
    restored = restarted.get_or_create("websocket:chat")
    state = restored.metadata[RECOVERY_METADATA_KEY]

    result = await coordinator.handle_action(
        "dismiss",
        {"chat_id": "chat", "recovery_id": state["recovery_id"]},
    )

    assert result["status"] == "recovered"
    assert RUNTIME_CHECKPOINT_KEY not in restored.metadata


@pytest.mark.asyncio
async def test_known_but_malformed_checkpoint_cannot_continue(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "send it"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    session.metadata[RUNTIME_CHECKPOINT_KEY] = {
        "phase": "tools_completed",
        "assistant_message": {"role": "assistant", "content": "working"},
        "completed_tool_results": "missing durable results",
        "pending_tool_calls": [],
    }
    _persist(sessions, session)

    coordinator, _, restarted = _coordinator(tmp_path)
    await coordinator.scan()
    restored = restarted.get_or_create("websocket:chat")
    state = restored.metadata[RECOVERY_METADATA_KEY]

    assert state["status"] == "awaiting_user"
    assert state["reason"] == "checkpoint_invalid"
    assert state["can_continue"] is False
    with pytest.raises(RecoveryActionError, match="context is unavailable"):
        await coordinator.handle_action(
            "continue",
            {"chat_id": "chat", "recovery_id": state["recovery_id"]},
        )


@pytest.mark.asyncio
async def test_malformed_final_response_is_not_reported_as_restored(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "answer"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    session.metadata[RUNTIME_CHECKPOINT_KEY] = {
        "phase": "final_response",
        "assistant_message": "not an answer row",
        "completed_tool_results": [],
        "pending_tool_calls": [],
    }
    _persist(sessions, session)

    coordinator, _, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    state = restarted.get_or_create("websocket:chat").metadata[RECOVERY_METADATA_KEY]
    assert state["status"] == "awaiting_user"
    assert state["reason"] == "checkpoint_invalid"
    assert state["can_continue"] is False
    restored = restarted.get_or_create("websocket:chat")
    assert RUNTIME_CHECKPOINT_KEY not in restored.metadata
    assert PENDING_USER_TURN_KEY not in restored.metadata
    assert [message["role"] for message in restored.messages] == ["user", "assistant"]
    assert restored.messages[-1]["_recovery_interrupted"] is True
    assert all("tool_calls" not in message for message in restored.messages)


@pytest.mark.asyncio
@pytest.mark.parametrize("earlier_round", [False, True])
async def test_checkpoint_with_missing_tool_result_cannot_continue(tmp_path: Path, earlier_round: bool) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "send both"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    session.metadata[RUNTIME_CHECKPOINT_KEY] = {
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
        checkpoint = session.metadata[RUNTIME_CHECKPOINT_KEY]
        session.metadata[RUNTIME_CHECKPOINT_KEY] = {
            "phase": "final_response",
            "assistant_message": {"role": "assistant", "content": "finished"},
            "completed_tool_results": [],
            "pending_tool_calls": [],
            "preceding_messages": [checkpoint["assistant_message"], *checkpoint["completed_tool_results"]],
        }
    _persist(sessions, session)

    coordinator, _, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    restored = restarted.get_or_create("websocket:chat")
    state = restored.metadata[RECOVERY_METADATA_KEY]
    assert state["status"] == "awaiting_user"
    assert state["reason"] == "checkpoint_invalid"
    assert state["can_continue"] is False
    assert RUNTIME_CHECKPOINT_KEY not in restored.metadata
    assert PENDING_USER_TURN_KEY not in restored.metadata
    assert [message["role"] for message in restored.messages] == ["user", "assistant"]
    assert restored.messages[-1]["_recovery_interrupted"] is True
    assert all("tool_calls" not in message for message in restored.messages)


@pytest.mark.asyncio
async def test_empty_final_response_is_not_reported_as_restored(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "answer"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    session.metadata[RUNTIME_CHECKPOINT_KEY] = {
        "phase": "final_response",
        "assistant_message": {"role": "assistant", "content": ""},
        "completed_tool_results": [],
        "pending_tool_calls": [],
    }
    _persist(sessions, session)

    coordinator, _, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    state = restarted.get_or_create("websocket:chat").metadata[RECOVERY_METADATA_KEY]
    assert state["status"] == "awaiting_user"
    assert state["reason"] == "checkpoint_invalid"
    assert state["can_continue"] is False


@pytest.mark.asyncio
@pytest.mark.parametrize("pending", [True, False])
async def test_final_answer_is_restored_without_model_call(tmp_path: Path, pending: bool) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "answer"})
    if pending:
        session.metadata[PENDING_USER_TURN_KEY] = True
    session.metadata[RUNTIME_CHECKPOINT_KEY] = {
        "phase": "final_response",
        "assistant_message": {"role": "assistant", "content": "already finished"},
        "completed_tool_results": [],
        "pending_tool_calls": [],
    }
    _persist(sessions, session)

    coordinator, bus, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    assert bus.inbound.empty()
    restored = restarted.get_or_create("websocket:chat")
    assert restored.messages[-1]["content"] == "already finished"
    first = bus.outbound.get_nowait().event
    second = bus.outbound.get_nowait().event
    assert isinstance(first, RecoveryStateEvent) and first.status == "recovered"
    assert isinstance(second, SessionUpdatedEvent)


@pytest.mark.asyncio
async def test_explicit_recovery_continue_queues_once(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "continue"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    _persist(sessions, session)

    coordinator, bus, restarted = _coordinator(tmp_path)
    await coordinator.scan()
    assert bus.inbound.empty()

    state = restarted.get_or_create("websocket:chat").metadata[RECOVERY_METADATA_KEY]
    result = await coordinator.handle_action(
        "continue",
        {"chat_id": "chat", "recovery_id": state["recovery_id"]},
    )
    assert result["status"] == "resuming"
    assert bus.inbound.get_nowait().metadata["_webui_recovery_id"] == state["recovery_id"]


@pytest.mark.asyncio
async def test_new_user_message_supersedes_waiting_recovery(tmp_path: Path) -> None:
    coordinator, bus, sessions = _coordinator(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.append({"role": "user", "content": "old request"})
    session.metadata[PENDING_USER_TURN_KEY] = True
    _persist(sessions, session)
    await coordinator.scan()

    newer = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat",
        content="new request",
    )
    assert await coordinator.admit(newer) is True
    restored = sessions.get_or_create("websocket:chat")
    assert restored.messages[-1]["_recovery_interrupted"] is True
    assert sum(
        message.get("_recovery_interrupted") is True
        for message in restored.messages
    ) == 1
    assert restored.metadata[RECOVERY_METADATA_KEY]["reason"] == "superseded"


@pytest.mark.asyncio
@pytest.mark.parametrize("channel", ["websocket", "discord"])
async def test_new_input_only_supersedes_recovery_for_websocket(tmp_path: Path, channel: str) -> None:
    coordinator, bus, sessions = _coordinator(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.metadata[RECOVERY_METADATA_KEY] = {
        "status": "resuming",
        "recovery_id": "active",
        "attempts": 1,
    }
    _persist(sessions, session)

    started = asyncio.Event()

    async def _active_recovery() -> None:
        started.set()
        await asyncio.Event().wait()

    task = asyncio.create_task(_active_recovery())
    await started.wait()
    coordinator.register_recovery_task(session.key, task)

    newer = InboundMessage(
        channel=channel,
        sender_id="user",
        chat_id="chat",
        content="new request",
        session_key_override=session.key,
    )
    try:
        assert await coordinator.admit(newer) is True
        restored = sessions.get_or_create(session.key)
        if channel == "websocket":
            assert task.cancelled()
            assert restored.metadata[RECOVERY_METADATA_KEY]["reason"] == "superseded"
            assert restored.messages[-1]["_recovery_interrupted"] is True
            first = bus.outbound.get_nowait().event
            second = bus.outbound.get_nowait().event
            assert isinstance(first, RecoveryStateEvent)
            assert isinstance(second, SessionUpdatedEvent)
        else:
            assert not task.done()
            assert restored.metadata[RECOVERY_METADATA_KEY] == {
                "status": "resuming", "recovery_id": "active", "attempts": 1,
            }
        assert bus.outbound.empty()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_recovery_action_rejects_stale_page_and_continues_current_state(
    tmp_path: Path,
) -> None:
    coordinator, bus, sessions = _coordinator(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.metadata[RECOVERY_METADATA_KEY] = {
        "status": "awaiting_user",
        "recovery_id": "current",
        "attempts": 0,
    }
    _persist(sessions, session)

    with pytest.raises(RecoveryActionError, match="stale"):
        await coordinator.handle_action(
            "continue",
            {"chat_id": "chat", "recovery_id": "old"},
        )

    result = await coordinator.handle_action(
        "continue",
        {"chat_id": "chat", "recovery_id": "current"},
    )
    assert result["status"] == "resuming"
    assert bus.inbound.get_nowait().metadata["_webui_recovery_id"] == "current"


@pytest.mark.asyncio
async def test_persisted_completion_wins_over_stale_resuming_marker(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages.extend(
        [
            {"role": "user", "content": "work"},
            {"role": "assistant", "content": "done"},
        ]
    )
    session.metadata[RECOVERY_METADATA_KEY] = {
        "status": "resuming",
        "recovery_id": "recovery",
        "attempts": 1,
        "resume_message_count": 1,
    }
    _persist(sessions, session)

    coordinator, bus, restarted = _coordinator(tmp_path)
    await coordinator.scan()

    assert bus.inbound.empty()
    state = restarted.get_or_create("websocket:chat").metadata[RECOVERY_METADATA_KEY]
    assert state["status"] == "recovered"
    assert state["reason"] == "committed"


@pytest.mark.asyncio
async def test_dismiss_does_not_queue_work(tmp_path: Path) -> None:
    coordinator, bus, sessions = _coordinator(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.metadata[RECOVERY_METADATA_KEY] = {
        "status": "awaiting_user",
        "recovery_id": "current",
        "attempts": 0,
    }
    _persist(sessions, session)

    result = await coordinator.handle_action(
        "dismiss",
        {"chat_id": "chat", "recovery_id": "current"},
    )

    assert result["status"] == "recovered"
    assert bus.inbound.empty()


@pytest.mark.asyncio
@pytest.mark.parametrize(("error_kind", "reply_preserved"), [
    ("connection", True), ("empty_final_response", False), ("empty_final_response_length", False),
])
async def test_model_failure_waits_across_restart_and_rejects_duplicate_continue(
    tmp_path: Path, error_kind: str, reply_preserved: bool,
) -> None:
    coordinator, bus, sessions = _coordinator(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages = [{"role": "user", "content": "finish this"}]
    if reply_preserved:
        session.messages.append({"role": "assistant", "content": "saved reply", "_interrupted": True})
    _persist(sessions, session)

    await coordinator.turn_completed("websocket:chat", failure_kind="model", failure_error_kind=error_kind)
    live = bus.outbound.get_nowait().event
    assert isinstance(live, RecoveryStateEvent)
    assert live.failure_error_kind == error_kind
    assert bus.inbound.empty()
    coordinator, bus, sessions = _coordinator(tmp_path)
    await coordinator.scan()
    assert bus.inbound.empty()
    attached = await WebUISessionProjection(sessions).attach_fields("websocket:chat")
    state = attached["recovery_state"]
    assert state["failure_error_kind"] == live.failure_error_kind
    assert state.get("reply_preserved", False) is reply_preserved
    assert state["status"] == "awaiting_user"
    payload = {"chat_id": "chat", "recovery_id": state["recovery_id"]}
    await coordinator.handle_action("continue", payload)
    with pytest.raises(RecoveryActionError):
        await coordinator.handle_action("continue", payload)
    continuation = bus.inbound.get_nowait()
    assert continuation.metadata["_skip_user_persist"] is True
    assert bus.inbound.empty()
    await coordinator.turn_completed("websocket:chat", failure_kind="model", failure_error_kind="authentication")
    failed_again = sessions.get_or_create("websocket:chat").metadata[RECOVERY_METADATA_KEY]
    assert failed_again["status"] == "awaiting_user"
    assert failed_again["failure_error_kind"] == "authentication"
    with pytest.raises(RecoveryActionError, match="stale"):
        await coordinator.handle_action("continue", payload)


@pytest.mark.asyncio
@pytest.mark.parametrize("progress", ["none", "reply", "tool"])
async def test_image_request_rejection_only_waits_for_recovery_when_work_is_saved(
    tmp_path: Path, progress: str,
) -> None:
    coordinator, bus, sessions = _coordinator(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages = [{"role": "user", "content": "read this image"}]
    if progress == "reply":
        session.messages.append({"role": "assistant", "content": "saved reply", "_interrupted": True})
    else:
        if progress == "tool":
            session.messages.extend([
                {"role": "assistant", "content": "", "tool_calls": [{"id": "call-1"}]},
                {"role": "tool", "content": "saved result", "tool_call_id": "call-1"},
                {"role": "user", "content": "continue", "_hidden_history": {"kind": "internal_continuation"}},
            ])
        session.messages.append({"role": "assistant", "content": "[Assistant reply unavailable due to model error.]"})
    _persist(sessions, session)

    await coordinator.turn_completed(
        session.key, failure_kind="model", failure_error_kind="image_request_rejected",
    )

    event = bus.outbound.get_nowait().event
    assert isinstance(event, RecoveryStateEvent)
    assert event.failure_error_kind == "image_request_rejected"
    saved = sessions.get_or_create(session.key)
    assert saved.messages == session.messages
    if progress == "none":
        assert (event.status, event.reason) == ("recovered", "input_rejected")
        assert saved.metadata[RECOVERY_METADATA_KEY]["status"] == "recovered"
    else:
        assert (event.status, event.reason) == ("awaiting_user", "model_request_failed")
        assert saved.metadata[RECOVERY_METADATA_KEY]["status"] == "awaiting_user"


@pytest.mark.asyncio
async def test_new_input_after_model_failure_does_not_change_saved_context(tmp_path: Path) -> None:
    coordinator, _, sessions = _coordinator(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages = [{"role": "user", "content": "finish this"}]
    session.provider_state = ProviderConversationState(
        kind="openai_responses", provider="openai_codex", model="test-model", version=1,
        payload={"response_id": "saved-response"},
    )
    _persist(sessions, session)
    await coordinator.turn_completed("websocket:chat", failure_kind="model")
    before = sessions.get_or_create("websocket:chat")
    assert before.provider_state is not None
    await coordinator.admit(InboundMessage(
        channel="websocket", sender_id="user", chat_id="chat", content="new request",
    ))
    after = sessions.get_or_create("websocket:chat")
    assert after.messages == before.messages
    assert after.provider_state == before.provider_state
    assert after.metadata[RECOVERY_METADATA_KEY]["reason"] == "superseded"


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
        assert healthy_state["status"] == "awaiting_user"
        assert healthy_state["reason"] == "restart_requires_confirmation"
        assert healthy.metadata[PENDING_USER_TURN_KEY] is True
        assert [message["content"] for message in healthy.messages] == [f"finish {healthy_key}"]
        assert bus.inbound.empty()
        messages = []
        while not bus.outbound.empty():
            messages.append(bus.outbound.get_nowait())
        recovery_messages = [message for message in messages if isinstance(message.event, RecoveryStateEvent)]
        assert [(message.channel, message.chat_id, message.event.status, message.event.recovery_id)
                for message in recovery_messages] == [
            ("websocket", failed_chat, "failed", state["recovery_id"]),
            ("websocket", healthy_chat, "awaiting_user", healthy_state["recovery_id"]),
        ]
        assert recovery_messages[0].event.can_continue is False
        assert recovery_messages[1].event.reason == "restart_requires_confirmation"

        with pytest.raises(RecoveryActionError, match="context is unavailable"):
            await coordinator.handle_action(
                "continue",
                {"chat_id": failed_chat, "recovery_id": state["recovery_id"]},
            )
    finally:
        await sessions.state.aclose()


@pytest.mark.asyncio
async def test_bus_remains_quiet_after_recovered_state(tmp_path: Path) -> None:
    coordinator, bus, sessions = _coordinator(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.metadata[RECOVERY_METADATA_KEY] = {
        "status": "recovered",
        "recovery_id": "done",
        "attempts": 1,
    }
    _persist(sessions, session)

    await coordinator.scan()

    await asyncio.sleep(0)
    assert bus.inbound.empty()
    assert bus.outbound.empty()


@pytest.mark.asyncio
async def test_model_failure_persists_sanitized_provider_model_and_error_detail(tmp_path: Path) -> None:
    coordinator, bus, sessions = _coordinator(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.messages = [{"role": "user", "content": "hello"}]
    _persist(sessions, session)

    await coordinator.turn_completed(
        session.key,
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

    saved_state = recovery_state_from_metadata(sessions.get_or_create(session.key).metadata)
    assert saved_state is not None
    assert saved_state["failure_provider"] == "openai"
    assert saved_state["failure_model"] == "openai/gpt-4o"
    assert saved_state["failure_detail"] == event.failure_detail
