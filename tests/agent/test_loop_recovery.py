from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop, mock_session_manager, run_session
from nanobot.agent.loop import AgentLoop
from nanobot.agent.session_inbox import SessionInboxes
from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import GenerationSettings, LLMProvider, LLMResponse, ToolCallRequest
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.runtime_context import public_history_message
from nanobot.session.manager import Session, SessionManager
from nanobot.session.recovery import (
    PENDING_USER_TURN_KEY,
    RECOVERY_METADATA_KEY,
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

        startup = RecoveryCoordinator(restarted, MessageBus())
        await startup.scan()
        restored = await restarted.state.get(request.session_key)
        if gateway_shutdown:
            assert restored.metadata[RECOVERY_METADATA_KEY]["status"] == "resuming"
            continuation = startup.bus.inbound.get_nowait()
            assert continuation.session_key == request.session_key
            assert await startup.admit(continuation)
        else:
            assert RECOVERY_METADATA_KEY not in restored.metadata
        assert startup.bus.inbound.empty()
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


@pytest.mark.parametrize("archived", [False, True], ids=["full", "archived"])
async def test_cold_webui_turn_loads_one_replay_window(tmp_path, monkeypatch, archived):
    from nanobot.session import sqlite_store

    message = InboundMessage(
        channel="websocket", sender_id="user", chat_id="long-chat", content="Continue the chat",
        metadata={"webui": True, "webui_turn_id": "next-turn"},
    )
    seed = SessionManager(tmp_path)
    session = seed.get_or_create(message.session_key)
    for i in range(100):
        session.add_message("user", f"older question {i}")
        session.add_message("assistant", f"older answer {i}")
    if archived:
        session.commit_summary_checkpoint("Earlier conversation summary.")
    session.add_message("user", "Recent question")
    session.add_message("assistant", "Recent answer")
    seed.save(session)
    expected = session.messages[session.last_archived:]

    provider = MagicMock(aclose=AsyncMock(), generation=GenerationSettings())
    provider.can_resume_conversation_state.return_value = False
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Chat resumed."))
    loop, recovery = _recovery_loop(tmp_path, provider)
    coordinator = WebuiTurnCoordinator(loop.bus, loop.sessions, recovery=recovery)
    draft_sizes = []
    draft = loop.sessions.state._draft
    decoded = []
    decode = sqlite_store._object

    def track_decode(value):
        row = decode(value)
        if "role" in row and "content" in row:
            decoded.append(row)
        return row

    def track_draft(session, **kwargs):
        if session.key == message.session_key and session.messages and kwargs.get("previous") is None:
            draft_sizes.append(len(session.messages))
        return draft(session, **kwargs)

    monkeypatch.setattr(loop.sessions.state, "_draft", track_draft)
    try:
        with monkeypatch.context() as probe, coordinator.connected():
            probe.setattr(sqlite_store, "_object", track_decode)
            await run_session(loop, message)
        assert decoded == expected
        assert draft_sizes == [len(expected)]
        prompt = str(provider.chat_stream_with_retry.await_args.kwargs["messages"])
        assert "Recent question" in prompt and "Recent answer" in prompt
        if archived:
            assert "Earlier conversation summary." in prompt and "older question 0" not in prompt
        saved = loop.sessions.read_session_snapshot(message.session_key)
        assert saved is not None and saved.last_archived == session.last_archived
        assert saved.messages[:-2] == session.messages
        assert [(row["role"], public_history_message(row)["content"]) for row in saved.messages[-2:]] == [
            ("user", message.content), ("assistant", "Chat resumed."),
        ]
    finally:
        await loop.aclose()


@pytest.mark.parametrize(("boundary", "gateway_shutdown", "second_id"), [
    ("awaiting_tools", False, "B"), ("tools_completed", False, "B"), ("final_response", False, "B"),
    ("awaiting_tools", True, "B"), ("tools_completed", True, "B"), ("final_response", True, "B"),
    ("completed", False, "B"), ("completed", False, "A"), ("final_response", False, "A"),
])
async def test_multiround_recovery_keeps_completed_work_and_consumed_followup(
    tmp_path, monkeypatch, boundary, gateway_shutdown, second_id,
):
    from nanobot.session.recovery import pending_followups

    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.can_resume_conversation_state.return_value = False
    requests = []
    responses = iter([
        LLMResponse(content=None, tool_calls=[ToolCallRequest("A", "read_file", {"path": "A.txt"})]),
        LLMResponse(content=None, tool_calls=[ToolCallRequest(second_id, "read_file", {"path": "B.txt"})]),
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
            assert [(row["tool_call_id"], row["content"]) for row in requests[2] if row["role"] == "tool"] == [
                ("A", "result for A.txt"), (second_id, "result for B.txt"),
            ]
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
        assert [row["tool_call_id"] for row in tools] == ["A", second_id]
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
        assert resumed.bus.inbound.qsize() == int(gateway_shutdown and boundary == "tools_completed")
        calls = [call["id"] for row in stored.messages for call in row.get("tool_calls", [])]
        assert calls == ["A", second_id]
        if boundary in {"final_response", "completed"}:
            assert stored.messages[-1]["content"] == "Both results received."
        if gateway_shutdown and boundary in {"awaiting_tools", "tools_completed"}:
            state = stored.metadata[RECOVERY_METADATA_KEY]
            if boundary == "tools_completed":
                assert state["status"] == "resuming"
                coordinator = WebuiTurnCoordinator(resumed.bus, sessions, recovery=recovery)
                with coordinator.connected(), monkeypatch.context() as probe:
                    probe.setattr(resumed, "_run_turn", AsyncMock(side_effect=RuntimeError("internal failure")))
                    await resumed._dispatch_one(resumed.bus.inbound.get_nowait(), asyncio.Queue())
                state = (await sessions.state.get(request.session_key)).metadata[RECOVERY_METADATA_KEY]
            assert state["status"] == "awaiting_user"
            await recovery.handle_action("continue", {"chat_id": "chat", "recovery_id": state["recovery_id"]})
            with WebuiTurnCoordinator(resumed.bus, sessions, recovery=recovery).connected():
                await resumed._dispatch_one(resumed.bus.inbound.get_nowait(), asyncio.Queue())
            assert (await sessions.state.get(request.session_key)).metadata[RECOVERY_METADATA_KEY]["status"] == "recovered"
            history = requests[-1]
            assert [row["tool_call_id"] for row in history if row["role"] == "tool"] == ["A", second_id]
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


def _make_stop_preserve_loop(tmp_path: Path) -> AgentLoop:
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    provider.generation = SimpleNamespace(max_tokens=4096, temperature=0.1, reasoning_effort=None)
    provider.estimate_prompt_tokens.return_value = (10_000, "test")
    return make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=tmp_path,
        context_builder=MagicMock(workspace=tmp_path), session_manager=mock_session_manager(),
    )


@pytest.mark.asyncio
async def test_dispatch_cancellation_restores_checkpoint():
    bus = MessageBus()
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    workspace = MagicMock()
    workspace.__truediv__ = MagicMock(return_value=MagicMock())

    loop = make_agent_loop(
        bus=bus, provider=provider, workspace=workspace,
        context_builder=MagicMock(workspace=workspace), session_manager=mock_session_manager(),
    )

    checkpoint_key = RUNTIME_CHECKPOINT_KEY
    session = SimpleNamespace(
        key="test:c1",
        metadata={
            checkpoint_key: {
                "phase": "awaiting_tools",
                "iteration": 0,
                "assistant_message": {
                    "role": "assistant",
                    "content": "Let me search.",
                    "tool_calls": [
                        {
                            "id": "tc_1",
                            "type": "function",
                            "function": {"name": "web_search", "arguments": "{}"},
                        }
                    ],
                },
                "completed_tool_results": [
                    {"role": "tool", "tool_call_id": "tc_1", "content": "Search hit."},
                ],
                "pending_tool_calls": [],
            }
        },
        messages=[{"role": "user", "content": "Search for something"}],
    )

    loop.sessions.get_or_create = MagicMock(return_value=session)
    loop.sessions.state.read = AsyncMock(return_value=session)
    loop.sessions.state.read_replay = AsyncMock(return_value=session)
    loop.sessions.save = MagicMock()

    async def _cancel(*_args, **_kwargs):
        raise asyncio.CancelledError()

    loop._process_message = _cancel

    msg = InboundMessage(channel="test", sender_id="u1", chat_id="c1", content="work")

    with pytest.raises(asyncio.CancelledError):
        await run_session(loop, msg)

    roles = [m.get("role") for m in session.messages]
    assert roles == ["user", "assistant", "tool"], (
        "Expected the assistant message and completed tool result from the "
        f"interrupted turn to be materialized into session.messages; got {roles}"
    )
    assert checkpoint_key not in session.metadata, \
        "Checkpoint metadata should be cleared after restore"
    assert loop.sessions.state.finish_turn.await_count == 1, \
        "Session should be persisted so the restored state survives process restart"


@pytest.mark.asyncio
async def test_dispatch_cancellation_keeps_checkpoint_for_gateway_shutdown(tmp_path: Path) -> None:
    loop = _make_stop_preserve_loop(tmp_path)
    loop.preserve_inflight_turns_on_shutdown()
    checkpoint_key = RUNTIME_CHECKPOINT_KEY
    checkpoint = {
        "phase": "final_response",
        "assistant_message": {"role": "assistant", "content": "finished"},
        "completed_tool_results": [],
        "pending_tool_calls": [],
    }
    session = SimpleNamespace(
        metadata={checkpoint_key: checkpoint},
        messages=[],
        provider_state=None,
    )
    loop.sessions.get_or_create.return_value = session

    async def _cancel(*_args: object, **_kwargs: object) -> None:
        raise asyncio.CancelledError()

    loop._process_message = _cancel  # type: ignore[method-assign]

    with pytest.raises(asyncio.CancelledError):
        await run_session(
            loop,
            InboundMessage(channel="test", sender_id="u1", chat_id="c1", content="work"),
        )

    assert session.metadata[checkpoint_key] == checkpoint
    assert session.messages == []


def _make_replay_loop(tmp_path: Path, context_window_tokens: int = 200_000) -> AgentLoop:
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    provider.generation.max_tokens = 4096
    return make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=tmp_path,
        model="test-model",
        context_window_tokens=context_window_tokens,
    )


def _populated_replay_session(turns: int) -> Session:
    session = Session(key="test:populated")
    for index in range(turns):
        session.add_message("user", f"msg-{index}")
        session.add_message("assistant", f"reply-{index}")
    return session


def _replay_tool_round(call_id: str) -> list[dict]:
    return [
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {"id": call_id, "type": "function", "function": {"name": "x", "arguments": "{}"}}
            ],
        },
        {"role": "tool", "tool_call_id": call_id, "name": "x", "content": "ok"},
    ]


def test_default_history_has_no_message_count_limit() -> None:
    session = _populated_replay_session(1_001)

    history = session.get_history()

    assert len(history) == 2_002
    assert history[0]["content"] == "msg-0"
    assert history[-1]["content"] == "reply-1000"


def test_explicit_message_limit_still_starts_at_user_turn() -> None:
    history = _populated_replay_session(30).get_history(max_messages=25)

    assert len(history) <= 25
    assert history[0]["role"] == "user"


@pytest.mark.asyncio
async def test_process_message_hands_complete_replay_to_runner(tmp_path: Path) -> None:
    loop = _make_replay_loop(tmp_path, context_window_tokens=32_768)
    loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
        return_value=LLMResponse(content="ok", tool_calls=[], usage=None)
    )
    loop.tools.get_definitions = MagicMock(return_value=[])

    session = await loop.sessions.state.import_messages("cli:test", _populated_replay_session(30).messages)
    expected_history = session.get_history()
    loop.runtime_resolver.runtime.provider.aclose = AsyncMock()
    result = await loop.process_direct("hello", session_key="cli:test")

    assert result is not None
    sent = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args.kwargs["messages"]
    assert sent[1:-1] == expected_history
    assert sent[-1]["content"].startswith("hello\n\n")
    await loop.aclose()


@pytest.mark.asyncio
async def test_runner_checkpoint_keeps_current_user_as_replay_boundary(tmp_path: Path) -> None:
    loop = _make_replay_loop(tmp_path, context_window_tokens=8_000)
    loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.side_effect = (
        lambda messages, tools, model: (100 * len(messages), "test")
    )
    loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
        return_value=LLMResponse(content="ok", tool_calls=[], usage=None)
    )
    loop.runtime_resolver.runtime.provider.aclose = AsyncMock()
    loop.tools.get_definitions = MagicMock(return_value=[])

    session = loop.sessions.get_or_create("cli:test")
    session.add_message("user", "old")
    session.add_message("assistant", "old answer")
    session.add_message("user", "long older turn")
    for index in range(70):
        session.messages.extend(_replay_tool_round(f"older-{index}"))
    session.add_message("assistant", "older final")

    try:
        result = await loop._process_message(
            InboundMessage(
                channel="cli",
                sender_id="user",
                chat_id="test",
                content="new question",
            )
        )

        assert result is not None
        sent_messages = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args.kwargs["messages"]
        sent_text = "\n".join(str(message.get("content")) for message in sent_messages)
        assert "new question" in sent_text
        assert [message["role"] for message in sent_messages] == ["system", "user"]
        assert sent_messages[1]["content"].startswith("new question\n\n")
        assert f"Current project (JSON path): {json.dumps(str(tmp_path.resolve()), ensure_ascii=False)}" in sent_messages[1]["content"]
        assert any(message.get("content") == "long older turn" for message in session.messages)
    finally:
        await loop.aclose()
