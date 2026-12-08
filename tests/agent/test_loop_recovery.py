from __future__ import annotations

import asyncio
from copy import deepcopy
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop, run_session, save_completed_subagent
from nanobot.agent.automation_turns import AutomationTurnCoordinator
from nanobot.agent.loop import AgentLoop
from nanobot.agent.session_inbox import SessionInboxes
from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import GenerationSettings, LLMProvider, LLMResponse, ToolCallRequest
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.runtime_context import public_history_message
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import (
    PENDING_USER_TURN_KEY,
    RECOVERY_METADATA_KEY,
    REQUEST_ORIGIN_METADATA_KEY,
    RUNTIME_CHECKPOINT_KEY,
)
from nanobot.session.turn_continuation import INTERNAL_CONTINUATION_META
from nanobot.session.webui_turns import WebuiTurnCoordinator, WebuiTurnRoutePolicy
from nanobot.webui.recovery import RecoveryCoordinator
from nanobot.webui.transcript import WebUITranscriptRecorder


@pytest.mark.asyncio
async def test_committed_model_failure_continues_with_tool_results_without_resending(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = MessageBus()
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.metadata["title"] = "Saved recovery"
    sessions.save(session)
    recovery = RecoveryCoordinator(sessions, bus)
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.can_resume_conversation_state.return_value = False
    requests: list[dict] = []
    responses = iter([
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            "read-once", "read_file", {"path": str(tmp_path / "note.txt")},
        )]),
        LLMResponse(content="private failure", finish_reason="error", error_kind="connection"),
        LLMResponse(content="Finished from the saved result."),
    ])

    async def respond(**kwargs):
        requests.append(deepcopy({
            "messages": LLMProvider._sanitize_empty_content(kwargs["messages"]),
            "tools": kwargs["tools"],
        }))
        return next(responses)

    provider.chat_stream_with_retry = AsyncMock(side_effect=respond)
    (tmp_path / "note.txt").write_text("saved evidence", encoding="utf-8")
    loop = make_agent_loop(
        bus=bus, provider=provider, workspace=tmp_path, model="test-model",
        session_manager=sessions, recovery_admission=recovery,
    )
    loop.turn_delivery_factory = TurnDeliveryFactory(bus, WebuiTurnRoutePolicy(sessions))
    coordinator = WebuiTurnCoordinator(bus, sessions, recovery=recovery)
    read_tool = loop.tools.get("read_file")
    assert read_tool is not None
    execute = AsyncMock(wraps=read_tool.execute)
    monkeypatch.setattr(read_tool, "execute", execute)
    request = InboundMessage(
        channel="websocket", sender_id="user", chat_id="chat", content="Read the note and summarize it",
        metadata={"webui": True, "webui_turn_id": "request-1", "message_id": "original-input"},
    )
    try:
        with coordinator.connected():
            await loop._dispatch_one(request, asyncio.Queue())
            state = (await sessions.state.get(request.session_key)).metadata[RECOVERY_METADATA_KEY]
            assert state["status"] == "awaiting_user"
            assert bus.inbound.empty()
            await recovery.handle_action("continue", {"chat_id": "chat", "recovery_id": state["recovery_id"]})
            await loop._dispatch_one(bus.inbound.get_nowait(), asyncio.Queue())
        final = await sessions.state.get(request.session_key)
        assert final.metadata[RECOVERY_METADATA_KEY]["status"] == "recovered"
        answer = next(row for row in final.messages if row.get("content") == "Finished from the saved result.")
        user = next(row for row in final.messages if row.get("role") == "user")
        assert user["input_id"]
        assert answer["response_input_ids"] == [user["input_id"]]
        assert execute.await_count == 1
        assert sum(message.get("role") == "user" for message in final.messages) == 1
        assert any(message.get("role") == "tool" and "saved evidence" in message["content"] for message in requests[-1]["messages"])
        continuation = requests[-1]["messages"][-1]
        assert continuation["_hidden_history"] == {"kind": "internal_continuation"}
        # The marker is runner bookkeeping, not part of an OpenAI-compatible wire request.
        wire_messages = OpenAICompatProvider._sanitize_messages(
            OpenAICompatProvider(api_key="test"), requests[-1]["messages"], model="test-model",
        )
        assert all("_hidden_history" not in row for row in wire_messages)
        assert requests[0]["messages"][0] == requests[-1]["messages"][0]
        assert requests[0]["tools"] == requests[-1]["tools"]
        assert requests[-1]["messages"][:len(requests[1]["messages"])] == requests[1]["messages"]
        assert len(requests) == 3
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_recovery_continuation_runs_without_a_sustained_goal(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = MessageBus()
    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.metadata.update({
        "webui": True,
        RECOVERY_METADATA_KEY: {
            "status": "awaiting_user",
            "recovery_id": "recovery-1",
            "attempts": 0,
        },
    })
    sessions.save(session)
    recovery = RecoveryCoordinator(sessions, bus)

    loop = AgentLoop.__new__(AgentLoop)
    loop.sessions = sessions
    loop._recovery_admission = recovery
    loop._session_locks = {}
    loop._concurrency_gate = None
    loop._automation_turns = AutomationTurnCoordinator(enqueue=bus.publish_inbound)
    loop._pending_queues = MagicMock(spec=SessionInboxes)
    loop._preserve_inflight_turns_on_shutdown = False
    loop.turn_delivery_factory = TurnDeliveryFactory(bus)
    process_message = AsyncMock(return_value=OutboundMessage(
        channel="websocket",
        chat_id="chat",
        content="done",
    ))
    monkeypatch.setattr(loop, "_process_message", process_message)

    await recovery.handle_action(
        "continue",
        {"chat_id": "chat", "recovery_id": "recovery-1"},
    )
    continuation = bus.inbound.get_nowait()

    assert continuation.metadata[INTERNAL_CONTINUATION_META] is True
    await loop._dispatch_one(continuation, asyncio.Queue())

    process_message.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("late_result", [False, True], ids=["user_request", "late_subagent_result"])
async def test_recovery_preserves_turn_origin_until_the_next_user_turn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, late_result: bool,
) -> None:
    bus = MessageBus()
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.can_resume_conversation_state.return_value = False
    entered = asyncio.Event()
    model_calls = 0
    persisted_origin = None

    async def interrupted(**kwargs):
        nonlocal model_calls, persisted_origin
        model_calls += 1
        if model_calls == 1:
            persisted_origin = SessionManager(tmp_path).get_or_create(request.session_key).metadata[
                REQUEST_ORIGIN_METADATA_KEY
            ]
        if late_result and model_calls == 1:
            return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                "read-result", "read_file", {"path": str(tmp_path / "result.txt")},
            )])
        entered.set()
        await asyncio.Event().wait()

    loop = make_agent_loop(bus=bus, provider=provider, workspace=tmp_path, model="test-model")
    loop.turn_delivery_factory = TurnDeliveryFactory(bus, WebuiTurnRoutePolicy(loop.sessions))
    coordinator = WebuiTurnCoordinator(bus, loop.sessions)
    request = InboundMessage(
        channel="websocket", sender_id="user", chat_id="chat", content="Inspect configuration",
        metadata={"webui": True, "webui_turn_id": "user-request", "message_id": "user-message"},
    )
    await loop.sessions.state.get(request.session_key)
    await loop.sessions.state.update_metadata(request.session_key, {"title": "Configuration"})
    with coordinator.connected():
        if late_result:
            provider.chat_stream_with_retry = AsyncMock(side_effect=[
                LLMResponse(content="Background check started"), LLMResponse(content="New request answered"),
            ])
            await loop._dispatch_one(request, asyncio.Queue())
            await loop._dispatch_one(InboundMessage(
                channel="websocket", sender_id="user", chat_id="chat", content="New request B",
                metadata={"webui": True, "webui_turn_id": "request-b", "message_id": "message-b"},
            ), asyncio.Queue())
            await save_completed_subagent(loop, "task-a", request.session_key)
            request = InboundMessage(
                channel="system", sender_id="subagent", chat_id=request.session_key,
                content="Background check for the original request completed",
                session_key_override=request.session_key,
                metadata={
                    "injected_event": "subagent_result", "subagent_task_id": "task-a",
                    "origin_message_id": "user-message",
                },
            )
            (tmp_path / "result.txt").write_text("Configuration verified", encoding="utf-8")
        existing_tasks = set(loop.subagents.statuses_for_session(request.session_key))
        provider.chat_stream_with_retry = AsyncMock(side_effect=interrupted)
        delivery = loop.turn_delivery_factory.create(request, request.session_key)
        expected_origin = {
            "message_id": None if late_result else "user-message",
            "turn_id": delivery.route.turn_id,
        }
        recorder = WebUITranscriptRecorder(loop.sessions)

        async def record_progress(content, **kwargs):
            await recorder.prepare_and_append(
                "chat", {"event": "message", "chat_id": "chat", "text": content, "kind": "progress"},
                metadata=delivery.delivery_message.metadata, phase="activity",
            )

        task = asyncio.create_task(loop._process_message(
            request, delivery=delivery, on_progress=record_progress,
        ))
        try:
            await asyncio.wait_for(entered.wait(), 5)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await loop.aclose()

    bus = MessageBus()
    sessions = SessionManager(tmp_path)
    recovery = RecoveryCoordinator(sessions, bus)
    await recovery.scan()
    state = sessions.get_or_create(request.session_key).metadata[RECOVERY_METADATA_KEY]
    assert state["status"] == "awaiting_user"
    await recovery.handle_action("continue", {"chat_id": "chat", "recovery_id": state["recovery_id"]})
    continuation = bus.inbound.get_nowait()

    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            "delegate", "subagent", {"action": "create", "task": "Inspect configuration", "wait": True},
        )]),
        LLMResponse(content="Configuration verified"),
        LLMResponse(content="Inspection complete"),
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            "delegate-next", "subagent", {"action": "create", "task": "Inspect logs", "wait": True},
        )]),
        LLMResponse(content="Logs verified"),
        LLMResponse(content="Log inspection complete"),
    ])
    loop = make_agent_loop(
        bus=bus, provider=provider, workspace=tmp_path, model="test-model",
        session_manager=sessions, recovery_admission=recovery,
    )
    loop.turn_delivery_factory = TurnDeliveryFactory(bus, WebuiTurnRoutePolicy(sessions))
    coordinator = WebuiTurnCoordinator(bus, sessions, recovery=recovery)
    try:
        with coordinator.connected():
            await loop._dispatch_one(continuation, asyncio.Queue())
        statuses = loop.subagents.statuses_for_session(request.session_key)
        children = [status for task_id, status in statuses.items() if task_id not in existing_tasks]
        assert len(children) == 1
        child = children[0]
        assert child.state == "done"
        assert child.origin_message_id == expected_origin["message_id"]
        assert child.origin_turn_id == expected_origin["turn_id"]
        assert persisted_origin == expected_origin
        assert continuation.metadata["webui_turn_id"] == f"recovery:{state['recovery_id']}"
        assert sessions.get_or_create(request.session_key).metadata[RECOVERY_METADATA_KEY]["status"] == "recovered"
        with coordinator.connected():
            await loop._dispatch_one(InboundMessage(
                channel="websocket", sender_id="user", chat_id="chat", content="Inspect logs",
                metadata={"webui": True, "webui_turn_id": "next-request", "message_id": "next-message"},
            ), asyncio.Queue())
        statuses = loop.subagents.statuses_for_session(request.session_key)
        assert {
            (status.origin_message_id, status.origin_turn_id)
            for task_id, status in statuses.items() if task_id not in existing_tasks
        } == {
            (expected_origin["message_id"], expected_origin["turn_id"]), ("next-message", "next-request"),
        }
    finally:
        await loop.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("with_tools", [False, True], ids=["before_response", "after_tools"])
@pytest.mark.parametrize("gateway_shutdown", [False, True], ids=["explicit_stop", "gateway_shutdown"])
async def test_recovery_distinguishes_explicit_stop_from_gateway_shutdown(
    tmp_path: Path, with_tools: bool, gateway_shutdown: bool,
) -> None:
    bus = MessageBus()
    sessions = SessionManager(tmp_path)
    recovery = RecoveryCoordinator(sessions, bus)
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.can_resume_conversation_state.return_value = False
    entered = asyncio.Event()
    requests = 0
    note = tmp_path / "note.txt"
    note.write_text("saved evidence", encoding="utf-8")

    async def respond(**kwargs):
        nonlocal requests
        requests += 1
        if with_tools and requests == 1:
            return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                "read-once", "read_file", {"path": str(note)},
            )])
        entered.set()
        await asyncio.Event().wait()

    provider.chat_stream_with_retry = AsyncMock(side_effect=respond)
    loop = make_agent_loop(
        bus=bus, provider=provider, workspace=tmp_path, model="test-model",
        session_manager=sessions, recovery_admission=recovery,
        turn_delivery_factory=TurnDeliveryFactory(bus, WebuiTurnRoutePolicy(sessions)),
    )
    coordinator = WebuiTurnCoordinator(bus, sessions, recovery=recovery)
    request = InboundMessage(
        channel="websocket", sender_id="user", chat_id="chat", content="Read the note and summarize",
        metadata={"webui": True, "webui_turn_id": "request-1"},
    )
    try:
        with coordinator.connected():
            await loop._dispatch_inbound(request)
            await asyncio.wait_for(entered.wait(), 5)
            if gateway_shutdown:
                loop.preserve_inflight_turns_on_shutdown()
            else:
                await loop._dispatch_inbound(InboundMessage(
                    channel="websocket", sender_id="user", chat_id="chat", content="/stop",
                    metadata={"webui": True},
                ))
                outbound = [bus.outbound.get_nowait() for _ in range(bus.outbound.qsize())]
                assert any(getattr(message.event, "command", None) == "/stop" for message in outbound)
    finally:
        await loop.aclose()

    restarted = SessionManager(tmp_path)
    try:
        saved = await restarted.state.get(request.session_key)
        assert bool(saved.metadata.get(PENDING_USER_TURN_KEY)) is gateway_shutdown
        assert (RUNTIME_CHECKPOINT_KEY in saved.metadata) is (gateway_shutdown and with_tools)
        if with_tools and not gateway_shutdown:
            assert any(
                row.get("role") == "tool" and "saved evidence" in row["content"]
                for row in saved.messages
            )

        await RecoveryCoordinator(restarted, MessageBus()).scan()
        restored = await restarted.state.get(request.session_key)
        if gateway_shutdown:
            assert restored.metadata[RECOVERY_METADATA_KEY]["status"] == "awaiting_user"
            assert restored.metadata[RECOVERY_METADATA_KEY]["reason"] == "restart_requires_confirmation"
        else:
            assert RECOVERY_METADATA_KEY not in restored.metadata
    finally:
        await restarted.state.aclose()


def _recovery_loop(tmp_path, provider, sessions=None):
    bus = MessageBus()
    sessions = sessions or SessionManager(tmp_path)
    recovery = RecoveryCoordinator(sessions, bus)
    loop = make_agent_loop(
        bus=bus, provider=provider, workspace=tmp_path, model="test-model",
        session_manager=sessions, recovery_admission=recovery,
        turn_delivery_factory=TurnDeliveryFactory(bus, WebuiTurnRoutePolicy(sessions)),
    )
    return loop, recovery


async def test_queued_webui_turn_resumes_long_history_with_one_full_draft(tmp_path, monkeypatch):
    message = InboundMessage(
        channel="websocket", sender_id="user", chat_id="long-chat", content="Continue the chat",
        metadata={"webui": True, "webui_turn_id": "next-turn"},
    )
    history = [
        {"role": role, "content": f"{role} {i}"}
        for i in range(100) for role in ("user", "assistant")
    ]
    seed = SessionManager(tmp_path)
    await seed.state.import_messages(message.session_key, history)
    await seed.state.aclose()

    provider = MagicMock(aclose=AsyncMock(), generation=GenerationSettings())
    provider.can_resume_conversation_state.return_value = False
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Chat resumed."))
    loop, recovery = _recovery_loop(tmp_path, provider)
    coordinator = WebuiTurnCoordinator(loop.bus, loop.sessions, recovery=recovery)
    full_draft_sizes = []
    draft = loop.sessions.state._draft

    def track_draft(session, **kwargs):
        if session.key == message.session_key and session.messages and kwargs.get("previous") is None:
            full_draft_sizes.append(len(session.messages))
        return draft(session, **kwargs)

    monkeypatch.setattr(loop.sessions.state, "_draft", track_draft)
    try:
        with coordinator.connected():
            await run_session(loop, message)
        assert full_draft_sizes == [len(history)]
        saved = loop.sessions.read_session_snapshot(message.session_key)
        assert saved is not None
        assert saved.messages[:-2] == history
        assert [(row["role"], public_history_message(row)["content"]) for row in saved.messages[-2:]] == [
            ("user", message.content), ("assistant", "Chat resumed."),
        ]
    finally:
        await loop.aclose()


async def test_cold_archived_webui_turn_skips_archived_prefix_and_preserves_full_operations(
    tmp_path, monkeypatch,
):
    import sqlite3

    from nanobot.session import sqlite_store
    from nanobot.session.manager import Session
    from nanobot.session.summary import SessionSummaryCheckpoint

    key = "websocket:archived-long-chat"
    archived = [
        {"role": role, "content": f"archived {role} {i}"}
        for i in range(100) for role in ("user", "assistant")
    ]
    seed = SessionManager(tmp_path)
    seeded = Session(key=key, messages=list(archived), metadata={"webui": True})
    seeded.commit_summary_checkpoint("Earlier conversation summary.")
    seeded.add_message("user", "Recent question")
    seeded.add_message("assistant", "Recent answer")
    seed.save(seeded)
    original_snapshot = seed.read_session_snapshot(key)
    assert original_snapshot is not None
    original_preview = seed.list_sessions()[0]["preview"]
    assert original_preview == "archived user 0"
    assert original_snapshot.last_archived == len(archived)
    assert len(original_snapshot.messages) == len(archived) + 3

    with sqlite3.connect(seed._store.path) as db:
        db.execute(f"""CREATE TRIGGER reject_archived_insert BEFORE INSERT ON messages
                       WHEN NEW.session_key = '{key}' AND NEW.position < {len(original_snapshot.messages)}
                       BEGIN SELECT RAISE(ABORT, 'prefix_insert'); END""")
        db.execute(f"""CREATE TRIGGER reject_archived_update BEFORE UPDATE ON messages
                       WHEN OLD.session_key = '{key}' AND OLD.position < {len(original_snapshot.messages)}
                       BEGIN SELECT RAISE(ABORT, 'prefix_update'); END""")
        db.execute(f"""CREATE TRIGGER reject_archived_delete BEFORE DELETE ON messages
                       WHEN OLD.session_key = '{key}' AND OLD.position < {len(original_snapshot.messages)}
                       BEGIN SELECT RAISE(ABORT, 'prefix_delete'); END""")

    decoded_messages = []
    original_object = sqlite_store._object

    def track_object(value):
        parsed = original_object(value)
        if isinstance(parsed, dict) and "role" in parsed and "content" in parsed:
            decoded_messages.append(parsed)
        return parsed

    seen_prompts = []

    async def chat_stream(*args, **kwargs):
        seen_prompts.append(list(kwargs.get("messages") or (args[0] if args else [])))
        return LLMResponse(content="Fresh archived continuation.")

    provider = MagicMock(aclose=AsyncMock(), generation=GenerationSettings())
    provider.can_resume_conversation_state.return_value = False
    provider.chat_stream_with_retry = AsyncMock(side_effect=chat_stream)
    loop, recovery = _recovery_loop(tmp_path, provider)
    coordinator = WebuiTurnCoordinator(loop.bus, loop.sessions, recovery=recovery)
    message = InboundMessage(
        channel="websocket", sender_id="user", chat_id="archived-long-chat",
        content="Continue after restart",
        metadata={"webui": True, "webui_turn_id": "turn-after-archive"},
    )
    try:
        with monkeypatch.context() as mp:
            mp.setattr(sqlite_store, "_object", track_object)
            with coordinator.connected():
                await run_session(loop, message)

        # Only the 3 unarchived suffix rows (summary boundary + 2 recent messages) were decoded.
        assert len(decoded_messages) == 3
        assert not any(
            isinstance(m.get("content"), str) and m["content"].startswith("archived ")
            for m in decoded_messages
        )
        prompt_text = "\n".join(str(m.get("content") or "") for m in seen_prompts[0])
        assert "Earlier conversation summary." in prompt_text
        assert "Recent question" in prompt_text
        assert "Recent answer" in prompt_text
        assert "archived user 0" not in prompt_text

        saved = loop.sessions.read_session_snapshot(key)
        assert saved is not None
        assert saved.last_archived == len(archived)
        assert saved.messages[:len(original_snapshot.messages)] == original_snapshot.messages
        assert [(row["role"], public_history_message(row)["content"]) for row in saved.messages[-2:]] == [
            ("user", message.content), ("assistant", "Fresh archived continuation."),
        ]
        assert loop.sessions.list_sessions()[0]["preview"] == original_preview

        # Full-history consumers (state.read, fork) still see the complete archived transcript.
        full_read = await loop.sessions.state.read(key)
        assert full_read is not None
        assert full_read.message_offset == 0
        assert full_read.messages == saved.messages

        forked = await loop.sessions.state.fork(key, "websocket:archived-fork", 2)
        assert forked is not None
        assert [m["content"] for m in forked.messages] == [m["content"] for m in archived[:4]]

        # Tool validation and mid-turn checkpoint insertion work on replay drafts.
        replay = await loop.sessions.state.read_replay(key)
        assert replay is not None and replay.message_offset == len(archived)
        before_total = replay.total_message_count
        replay.add_message("user", "trigger")
        loop._save_turn(
            replay,
            [
                {"role": "user", "content": "trigger"},
                {"role": "assistant", "content": "", "tool_calls": [{"id": "call-new", "function": {"name": "read_file"}}]},
                {"role": "tool", "tool_call_id": "call-new", "name": "read_file", "content": "ok"},
                {"role": "tool", "tool_call_id": "call-new", "name": "read_file", "content": "dup"},
                {"role": "tool", "tool_call_id": "undeclared", "name": "read_file", "content": "bad"},
                {"role": "assistant", "content": "tool done"},
            ],
            skip=1,
            summary_checkpoint=SessionSummaryCheckpoint(summary="Second summary.", transcript_boundary=0),
            input_persisted_early=True,
        )
        assert replay.last_archived == before_total
        await loop.sessions.state.finish_turn(replay)
        after_tool_turn = loop.sessions.read_session_snapshot(key)
        assert after_tool_turn is not None
        assert after_tool_turn.last_archived == before_total
        assert [(m["role"], m.get("tool_call_id")) for m in after_tool_turn.messages[-4:]] == [
            ("user", None),
            ("assistant", None),
            ("tool", "call-new"),
            ("assistant", None),
        ]
    finally:
        await loop.aclose()


@pytest.mark.parametrize(("boundary", "gateway_shutdown"), [
    ("awaiting_tools", False), ("tools_completed", False), ("final_response", False),
    ("awaiting_tools", True), ("tools_completed", True), ("final_response", True),
    ("completed", False),
])
async def test_multiround_recovery_keeps_completed_work_and_consumed_followup(
    tmp_path, monkeypatch, boundary, gateway_shutdown,
):
    from nanobot.session.recovery import pending_followups

    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.can_resume_conversation_state.return_value = False
    requests = []
    responses = iter([
        LLMResponse(content=None, tool_calls=[ToolCallRequest("A", "read_file", {"path": "A.txt"})]),
        LLMResponse(content=None, tool_calls=[ToolCallRequest("B", "read_file", {"path": "B.txt"})]),
        LLMResponse(content="Both results received."),
        LLMResponse(content="Continued without repeating work."),
    ])

    async def respond(**kwargs):
        requests.append(deepcopy(kwargs["messages"]))
        return next(responses)

    provider.chat_stream_with_retry = AsyncMock(side_effect=respond)
    loop, recovery = _recovery_loop(tmp_path, provider)
    first_tool = asyncio.Event()
    release_first = asyncio.Event()
    reached = asyncio.Event()
    attempts = []
    tool = loop.tools.get("read_file")

    async def read(path, **kwargs):
        attempts.append(path)
        if path == "A.txt":
            first_tool.set()
            await release_first.wait()
        elif boundary == "awaiting_tools":
            reached.set()
            await asyncio.Event().wait()
        return f"result for {path}"

    monkeypatch.setattr(tool, "execute", read)
    checkpoint = loop._set_runtime_checkpoint

    async def save_checkpoint(session, payload):
        await checkpoint(session, payload)
        if payload["iteration"] > 0 and payload["phase"] == boundary and boundary != "awaiting_tools":
            reached.set()
            await asyncio.Event().wait()

    monkeypatch.setattr(loop, "_set_runtime_checkpoint", save_checkpoint)
    request = InboundMessage(
        channel="websocket", sender_id="user", chat_id="chat", content="Read two notes",
        metadata={"webui": True, "webui_turn_id": "initial"},
    )
    try:
        await loop._dispatch_inbound(request)
        await asyncio.wait_for(first_tool.wait(), 5)
        await loop._dispatch_inbound(InboundMessage(
            channel="websocket", sender_id="user", chat_id="chat", content="Keep both results",
            metadata={"webui": True, "webui_turn_id": "followup"},
        ))
        release_first.set()
        if boundary == "completed":
            await asyncio.gather(*loop._active_tasks[request.session_key])
        else:
            await asyncio.wait_for(reached.wait(), 5)
            if gateway_shutdown:
                loop.preserve_inflight_turns_on_shutdown()
            else:
                await loop._dispatch_inbound(InboundMessage(
                    channel="websocket", sender_id="user", chat_id="chat", content="/stop",
                ))
    finally:
        await loop.aclose()

    sessions = SessionManager(tmp_path)
    resumed, recovery = _recovery_loop(tmp_path, provider, sessions)
    try:
        await recovery.scan()
        stored = await sessions.state.get(request.session_key)
        tools = [row for row in stored.messages if row["role"] == "tool"]
        assert [row["tool_call_id"] for row in tools] == ["A", "B"]
        assert tools[0]["content"] == "result for A.txt"
        if boundary == "awaiting_tools":
            assert tools[1]["_recovery_interrupted"] is True
            assert "outcome is unknown" in tools[1]["content"]
        else:
            assert tools[1]["content"] == "result for B.txt"
        assert [public_history_message(row)["content"] for row in stored.messages if row["role"] == "user"] == [
            "Read two notes", "Keep both results",
        ]
        assert pending_followups(stored) == []
        assert resumed.bus.inbound.empty()
        calls = [call["id"] for row in stored.messages for call in row.get("tool_calls", [])]
        assert calls == ["A", "B"]
        if boundary in {"final_response", "completed"}:
            assert stored.messages[-1]["content"] == "Both results received."
        if gateway_shutdown and boundary in {"awaiting_tools", "tools_completed"}:
            state = stored.metadata[RECOVERY_METADATA_KEY]
            assert state["status"] == "awaiting_user"
            await recovery.handle_action("continue", {"chat_id": "chat", "recovery_id": state["recovery_id"]})
            await resumed._dispatch_one(resumed.bus.inbound.get_nowait(), asyncio.Queue())
            history = requests[-1]
            assert [row["tool_call_id"] for row in history if row["role"] == "tool"] == ["A", "B"]
        assert attempts == ["A.txt", "B.txt"]
    finally:
        await resumed.aclose()


async def test_new_input_waits_for_real_recovery_cancellation_before_reading_draft(tmp_path, monkeypatch):
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.can_resume_conversation_state.return_value = False
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest("C", "read_file", {"path": "C.txt"})]),
        LLMResponse(content="New input answered."),
    ])
    loop, recovery = _recovery_loop(tmp_path, provider)
    session = await loop.sessions.state.get("websocket:chat")
    session.add_message("user", "Earlier request")
    session.metadata["title"] = "Recovery handoff"
    session.metadata[RECOVERY_METADATA_KEY] = {
        "status": "awaiting_user", "recovery_id": "recover", "attempts": 0,
    }
    await loop.sessions.state.prepare_input(session)
    entered = asyncio.Event()
    cancelled = asyncio.Event()

    async def read(**kwargs):
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    monkeypatch.setattr(loop.tools.get("read_file"), "execute", read)
    coordinator = WebuiTurnCoordinator(loop.bus, loop.sessions, recovery=recovery)
    try:
        with coordinator.connected():
            await recovery.handle_action("continue", {"chat_id": "chat", "recovery_id": "recover"})
            await loop._dispatch_inbound(loop.bus.inbound.get_nowait())
            await asyncio.wait_for(entered.wait(), 5)
            old_tasks = tuple(loop._active_tasks[session.key])
            await loop._dispatch_inbound(InboundMessage(
                channel="websocket", sender_id="user", chat_id="chat", content="Replace the old task",
                metadata={"webui": True, "webui_turn_id": "new-input"},
            ))
            assert cancelled.is_set()
            assert all(task.done() for task in old_tasks)
            await asyncio.gather(*loop._active_tasks[session.key])
    finally:
        await loop.aclose()

    reopened = SessionManager(tmp_path)
    try:
        saved = await reopened.state.get(session.key)
        assert [row["tool_call_id"] for row in saved.messages if row["role"] == "tool"] == ["C"]
        assert [call["id"] for row in saved.messages for call in row.get("tool_calls", [])] == ["C"]
        assert [public_history_message(row)["content"] for row in saved.messages if row["role"] == "user"] == [
            "Earlier request", "Replace the old task",
        ]
        assert saved.messages[-1]["content"] == "New input answered."
        assert provider.chat_stream_with_retry.await_count == 2
        assert RUNTIME_CHECKPOINT_KEY not in saved.metadata
    finally:
        await reopened.state.aclose()


@pytest.mark.asyncio
async def test_length_recovery_retains_original_prompt_attribution(tmp_path: Path, history) -> None:
    bus = MessageBus()
    sessions = history.sessions
    session = sessions.get_or_create("websocket:chat")
    session.metadata["title"] = "Saved recovery"
    sessions.save(session)
    recovery = RecoveryCoordinator(sessions, bus)
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.can_resume_conversation_state.return_value = False
    requests = []
    responses = iter([
        LLMResponse(content=None, reasoning_content="thinking", finish_reason="length"),
        LLMResponse(content="network failure", finish_reason="error", error_kind="connection"),
        LLMResponse(content="Recovered answer"),
    ])

    async def respond(**kwargs):
        requests.append(deepcopy(kwargs["messages"]))
        return next(responses)

    provider.chat_stream_with_retry = AsyncMock(side_effect=respond)
    loop = make_agent_loop(bus=bus, provider=provider, workspace=tmp_path, model="test-model",
                     session_manager=sessions, recovery_admission=recovery)
    loop.turn_delivery_factory = TurnDeliveryFactory(bus, WebuiTurnRoutePolicy(sessions))
    coordinator = WebuiTurnCoordinator(bus, sessions, recovery=recovery)
    request = InboundMessage(channel="websocket", sender_id="user", chat_id="chat", content="Original question",
                             metadata={"webui": True, "webui_turn_id": "original", "message_id": "original"})
    recorder = WebUITranscriptRecorder(sessions)
    try:
        await recorder.prepare_and_append("chat", {"event": "user", "chat_id": "chat", "text": request.content},
                                          metadata=await history.metadata("chat", request.metadata))
        with coordinator.connected():
            await loop._dispatch_one(request, asyncio.Queue())
            state = (await sessions.state.get(request.session_key)).metadata[RECOVERY_METADATA_KEY]
            assert state["status"] == "awaiting_user"
            persisted = SessionManager(tmp_path).get_or_create(request.session_key)
            assert any(row.get("_hidden_history") == {"kind": "internal_continuation"} for row in persisted.messages)
            await recovery.handle_action("continue", {"chat_id": "chat", "recovery_id": state["recovery_id"]})
            await loop._dispatch_one(bus.inbound.get_nowait(), asyncio.Queue())
        final = SessionManager(tmp_path).get_or_create(request.session_key)
        answer = next(row for row in final.messages if row.get("content") == "Recovered answer")
        assert answer["response_input_ids"] == ["user:original"]
        outbound = [bus.outbound.get_nowait() for _ in range(bus.outbound.qsize())]
        delivered = next(row for row in outbound if row.content == "Recovered answer")
        await recorder.prepare_and_append("chat", {"event": "message", "chat_id": "chat", "text": delivered.content},
                                          metadata=await history.metadata("chat", delivered.metadata), include_source=True)
        assert history.prompts(request.session_key)[0]["answerPreview"] == "Recovered answer"
        wire = OpenAICompatProvider._sanitize_messages(OpenAICompatProvider(api_key="test"), requests[-1], model="test-model")
        assert all("_hidden_history" not in row for row in wire)
    finally:
        await loop.aclose()


def test_persisted_automation_input_blocks_prior_prompt_attribution(tmp_path: Path) -> None:
    from nanobot.agent.runner import AgentRunner
    from nanobot.session.automation_turns import AUTOMATION_HISTORY_META

    sessions = SessionManager(tmp_path)
    session = sessions.get_or_create("websocket:chat")
    session.add_message("user", "Original question", input_id="user:original")
    session.add_message("assistant", "Original answer")
    session.add_message("user", "Scheduled task", **{AUTOMATION_HISTORY_META: True})
    session.add_message("assistant", "Thinking", reasoning_content="thinking")
    session.add_message("user", "Continue", _hidden_history={"kind": "internal_continuation"})
    sessions.save(session)
    replay = SessionManager(tmp_path).get_or_create("websocket:chat").get_history()
    assert AgentRunner._response_input_ids(replay) == ()
    assert replay[-1]["_hidden_history"] == {"kind": "internal_continuation"}
    public = session.get_history(include_runtime_context=False)
    assert all("_hidden_history" not in row for row in public)
    wire = OpenAICompatProvider._sanitize_messages(OpenAICompatProvider(api_key="test"), replay, model="test-model")
    assert all("_hidden_history" not in row and AUTOMATION_HISTORY_META not in row for row in wire)
