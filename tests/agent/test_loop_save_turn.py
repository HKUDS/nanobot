import asyncio
import json
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from loguru import logger

from agent.session_helpers import (
    make_agent_loop,
    run_session,
    save_completed_subagent,
    visible_message,
)
from nanobot.agent.context import ContextBuilder, TranscriptInput
from nanobot.agent.dream import DreamResult
from nanobot.agent.loop import AgentLoop
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import (
    CommandResultEvent,
    GoalStatusEvent,
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
    TurnEndEvent,
)
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnCompleted, TurnRunStatusChanged
from nanobot.command.results import message_text
from nanobot.cron.session_turns import CRON_HISTORY_META, CRON_TRIGGER_META
from nanobot.goal.assembly import install_goal
from nanobot.providers.base import (
    GenerationSettings,
    LLMProvider,
    LLMResponse,
    LLMUsage,
    ProviderConversationState,
    ToolCallRequest,
)
from nanobot.providers.factory import ProviderSnapshot
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_HISTORY_META,
    RUNTIME_CONTEXT_MESSAGE_META,
    RUNTIME_CONTEXT_TAG,
    RuntimeContextBlock,
    append_runtime_context,
    public_history_message,
)
from nanobot.session.automation_turns import AUTOMATION_HISTORY_META
from nanobot.session.goal_state import GOAL_STATE_KEY
from nanobot.session.manager import Session
from nanobot.session.recovery import (
    PENDING_FOLLOWUP_ID_KEY,
    PENDING_FOLLOWUPS_KEY,
    PENDING_USER_TURN_KEY,
    PROVIDER_STATE_CHECKPOINT_VERSION,
    PROVIDER_STATE_CHECKPOINT_VERSION_KEY,
    RUNTIME_CHECKPOINT_KEY,
    restore_runtime_checkpoint,
)
from nanobot.session.summary import (
    SUMMARY_CONTINUATION_TEXT,
    SessionSummaryCheckpoint,
)
from nanobot.session.turn_continuation import INTERNAL_CONTINUATION_META
from nanobot.session.webui_turns import WebuiTurnCoordinator, clear_websocket_turns
from nanobot.triggers.local_session_turns import LOCAL_TRIGGER_META

_PNG_1X1 = (
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"
    b"\x00\x00\x00\nIDATx\x9cc\x00\x00\x00\x02\x00\x01"
    b"\x00\x00\x00\x00IEND\xaeB`\x82"
)


def _agent_run_result(
    final_content: str,
    messages: list[dict],
    *,
    stop_reason: str = "completed",
    usage: LLMUsage | None = None,
) -> AgentRunResult:
    return AgentRunResult(
        final_content=final_content,
        messages=messages,
        stop_reason=stop_reason,
        usage=usage,
    )


def _assembled_messages(builder: ContextBuilder, transcript_input: TranscriptInput) -> list[dict]:
    return builder.build_transcript(transcript_input, include_memory=False)


def _mk_loop() -> AgentLoop:
    return AgentLoop.__new__(AgentLoop)


def _provider_state() -> ProviderConversationState:
    return ProviderConversationState(
        kind="openai_responses",
        provider="openai:test",
        model="test-model",
        version=1,
        payload={"items": []},
    )


def _runtime_message(content, blocks: list[RuntimeContextBlock]) -> dict:
    merged, marker = append_runtime_context(content, blocks)
    assert marker is not None
    return {
        "role": "user",
        "content": merged,
        "_meta": {RUNTIME_CONTEXT_MESSAGE_META: marker},
    }


def _make_full_loop(tmp_path: Path) -> AgentLoop:
    tmp_path.mkdir(parents=True, exist_ok=True)
    provider = MagicMock(aclose=AsyncMock())
    provider.provider_name = "test"
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=4096)
    provider.estimate_prompt_tokens.return_value = (100, "test")
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Test title"))
    bus = MessageBus()
    loop = make_agent_loop(
        bus=bus, provider=provider, workspace=tmp_path, model="test-model",
        builtin_assembly=install_goal,
    )
    WebuiTurnCoordinator(bus=loop.bus, sessions=loop.sessions).subscribe()
    return loop


def _project_skill(project: Path, name: str, body: str, *, always: bool = False) -> Path:
    path = project / ".agents" / "skills" / name / "SKILL.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    flags = "always: true\n" if always else ""
    path.write_text(f"---\nname: {name}\ndescription: {project.name} {name}\n{flags}---\n{body}", encoding="utf-8")
    return path


async def test_llm_runtime_and_early_persistence_of_automation_and_followups(tmp_path: Path) -> None:
    # 1. llm_runtime reflects adopted provider snapshot
    loop = _make_full_loop(tmp_path / "runtime")
    try:
        runtime = loop.llm_runtime()
        assert runtime.provider is loop.provider and runtime.model == "test-model"
        next_provider = MagicMock(aclose=AsyncMock())
        next_provider.generation = SimpleNamespace(temperature=0.1, max_tokens=4096, reasoning_effort=None)
        loop.runtime_resolver._provider_snapshot_loader = lambda: ProviderSnapshot(
            provider=next_provider, model="next-model",
            context_window_tokens=runtime.context_window_tokens, signature=("next-model",),
        )
        loop.runtime_resolver.refresh()
        updated = loop.llm_runtime()
        assert updated.provider is next_provider and updated.model == "next-model"

        # 2. Cron turn uses distinct history marker
        session = await loop.sessions.state.get("websocket:auto")
        prompt_ref = {"id": "cron.agent_turn.reminder", "version": 1, "sha256": "abc"}
        persisted = await loop._persist_user_message_early(
            InboundMessage(
                channel="websocket", sender_id="cron", chat_id="auto",
                content="Cron job: internal prompt",
                metadata={CRON_TRIGGER_META: {
                    "job_id": "job-1", "job_name": "Daily check", "run_id": "job-1:1",
                    "prompt_ref": prompt_ref,
                    "persist_content": "Scheduled cron job triggered: Daily check",
                }},
            ),
            session,
        )
        assert persisted is True
        msg = session.messages[-1]
        assert msg["content"] == "Scheduled cron job triggered: Daily check"
        assert msg[AUTOMATION_HISTORY_META] == {
            "kind": "cron", "cron_job_id": "job-1", "cron_job_name": "Daily check",
            "cron_run_id": "job-1:1", "cron_prompt_ref": prompt_ref,
        }
        assert msg[CRON_HISTORY_META] is True and CRON_TRIGGER_META not in msg
        assert msg["cron_job_id"] == "job-1" and msg["cron_job_name"] == "Daily check"
        assert msg["cron_run_id"] == "job-1:1" and msg["cron_prompt_ref"] == prompt_ref

        # 3. Local trigger turn uses hidden automation marker
        persisted_trig = await loop._persist_user_message_early(
            InboundMessage(
                channel="websocket", sender_id="trigger", chat_id="auto",
                content="Review PR #4502",
                metadata={LOCAL_TRIGGER_META: {
                    "trigger_id": "trg_123", "trigger_name": "PR review", "delivery_id": "tdel_456",
                    "created_at_ms": 1_700_000_000_000,
                    "persist_content": "Local trigger received: PR review\n\nReview PR #4502",
                }},
            ),
            session,
        )
        assert persisted_trig is True
        tmsg = session.messages[-1]
        assert tmsg["content"] == "Local trigger received: PR review\n\nReview PR #4502"
        assert tmsg[AUTOMATION_HISTORY_META] == {
            "kind": "local_trigger", "trigger_id": "trg_123",
            "trigger_name": "PR review", "trigger_delivery_id": "tdel_456",
        }
        assert LOCAL_TRIGGER_META not in tmsg
        assert tmsg["trigger_id"] == "trg_123" and tmsg["trigger_name"] == "PR review"
        assert tmsg["trigger_delivery_id"] == "tdel_456"

        # 4. Early persistence acknowledges durable followup
        followup = InboundMessage(channel="websocket", sender_id="user", chat_id="chat", content="queued while busy")
        identifier = await loop.sessions.state.queue_followup(followup.session_key, followup)
        followup.metadata[PENDING_FOLLOWUP_ID_KEY] = identifier
        f_session = await loop.sessions.state.get(followup.session_key)
        assert await loop._persist_user_message_early(followup, f_session)
        assert PENDING_FOLLOWUPS_KEY not in f_session.metadata
        assert PENDING_FOLLOWUPS_KEY not in (await loop.sessions.state.get(f_session.key)).metadata
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_slash_commands_dream_dispatch_and_absolute_paths(tmp_path: Path, monkeypatch) -> None:
    # 1. Fast /dream finishes after command acknowledgement across queued, inline, direct dispatch
    for dispatch in ("queued", "inline", "direct"):
        loop = _make_full_loop(tmp_path / f"dream_{dispatch}")
        msg = InboundMessage("websocket", "user", "chat-1", "/dream")

        async def no_history(*_args, **_kwargs):
            return DreamResult(had_input=False)

        publish = loop.bus.publish_outbound

        async def slow_delivery(message, _pub=publish):
            await asyncio.sleep(0)
            await _pub(message)

        async def next_receipt(_bus=loop.bus):
            while True:
                m = await _bus.consume_outbound()
                if isinstance(m.event, CommandResultEvent):
                    return m

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.agent.dream.run_dream", no_history)
            mp.setattr(loop.bus, "publish_outbound", slow_delivery)
            try:
                if dispatch == "direct":
                    acknowledgement = await loop.process_direct("/dream")
                else:
                    if dispatch == "queued":
                        await run_session(loop, msg)
                    else:
                        await loop._dispatch_command_inline(msg, msg.content, loop.commands.dispatch)
                    acknowledgement = await asyncio.wait_for(next_receipt(), timeout=2)
                completion = await asyncio.wait_for(next_receipt(), timeout=2)
                assert acknowledgement.event.parts[0]["key"] == "dream.started"
                assert completion.event.parts[0]["key"] == "dream.no_input"
            finally:
                await loop.aclose()

    # 2. /new@bot does not persist command
    loop_new = _make_full_loop(tmp_path / "new_bot")
    try:
        resp = await loop_new._process_message(
            InboundMessage(channel="websocket", sender_id="user", chat_id="chat-1", content="/new@nanobot_bot")
        )
        assert resp is not None and message_text(resp) == "New session started."
        assert loop_new.sessions.get_or_create("websocket:chat-1").messages == []
    finally:
        await loop_new.aclose()

    # 3. Invalid slash commands rejected without calling provider
    for idx, (content, expected) in enumerate([
        ("/stop now", 'Command "/stop" does not accept arguments. Did you mean "/stop"?'),
        ("/status now", 'Command "/status" does not accept arguments. Did you mean "/status"?'),
    ]):
        loop_inv = _make_full_loop(tmp_path / f"invalid_cmd_{idx}")
        try:
            resp = await loop_inv._process_message(
                InboundMessage(channel="websocket", sender_id="user", chat_id="chat-1", content=content)
            )
            assert resp is not None and message_text(resp) == expected
            loop_inv.provider.chat_stream_with_retry.assert_not_awaited()
            persisted = [
                (m["role"], m["content"], m.get("_command"))
                for m in loop_inv.sessions.get_or_create("websocket:chat-1").messages
            ]
            assert persisted == [("user", content, True), ("assistant", expected, True)]
        finally:
            await loop_inv.aclose()

    # 4. Absolute paths reach provider as normal chat across channels
    for idx, (channel, content) in enumerate([
        ("websocket", "/tmp 看看这个目录"),
        ("weixin", "/home/user/project"),
        ("cli", "/new/file.txt"),
    ]):
        loop_path = _make_full_loop(tmp_path / f"abs_path_{idx}")
        try:
            resp = await loop_path._process_message(
                InboundMessage(channel=channel, sender_id="user", chat_id="path", content=content)
            )
            assert resp is not None and resp.content == "Test title"
            req = loop_path.provider.chat_stream_with_retry.await_args.kwargs
            assert any(m["role"] == "user" and content in m["content"] for m in req["messages"])
            session = loop_path.sessions.get_or_create(f"{channel}:path")
            assert session.get_history(include_runtime_context=False)[0]["content"] == content
            assert not session.messages[0].get("_command")
        finally:
            await loop_path.aclose()


@pytest.mark.asyncio
async def test_project_skill_catalog_isolation_snapshots_and_release(tmp_path: Path, monkeypatch) -> None:
    # 1. Separate project catalogs do not bleed across concurrent turns
    d1 = tmp_path / "isolated"
    projects = [d1 / name for name in ("alpha", "beta")]
    loop1 = _make_full_loop(d1 / "agent")
    inputs = []
    for project in projects:
        _project_skill(project, "policy", f"Policy for {project.name}", always=True)
        _project_skill(project, "review", f"Procedure for {project.name}")
        inputs.append(InboundMessage(
            "websocket", "user", project.name, "Use $review",
            metadata={"workspace_scope": {"project_path": str(project), "access_mode": "restricted"}},
        ))
    try:
        await asyncio.gather(*(loop1._process_message(msg) for msg in inputs))
        requests = [call.kwargs["messages"] for call in loop1.provider.chat_stream_with_retry.await_args_list]
        assert len(requests) == 2
        for project in projects:
            messages, = [rows for rows in requests if f"Policy for {project.name}" in rows[0]["content"]]
            assert f"{project.name} review" in messages[0]["content"]
            assert f"Procedure for {project.name}" in messages[-1]["content"]
            other, = (p for p in projects if p != project)
            assert f"Policy for {other.name}" not in messages[0]["content"]
            assert f"Procedure for {other.name}" not in messages[-1]["content"]
    finally:
        for msg in inputs:
            clear_websocket_turns(msg.chat_id)
        await loop1.aclose()

    # 2. Injected skill uses turn snapshot while next turn refreshes
    d2 = tmp_path / "snapshot"
    loop2 = _make_full_loop(d2 / "agent")
    project2 = d2 / "project"
    _project_skill(project2, "review", "Original procedure")
    metadata = {"workspace_scope": {"project_path": str(project2), "access_mode": "restricted"}}
    queue: asyncio.Queue = asyncio.Queue()
    reqs2 = []

    async def respond2(*, messages, **_kwargs):
        reqs2.append(messages)
        if len(reqs2) == 1:
            _project_skill(project2, "review", "Revised procedure")
            queue.put_nowait(InboundMessage("websocket", "user", "first", "Now use $review", metadata=metadata))
        return LLMResponse(content="ok")

    loop2.provider.chat_stream_with_retry = respond2
    try:
        await loop2._process_message(
            InboundMessage("websocket", "user", "first", "hello", metadata=metadata), pending_queue=queue,
        )
        assert len(reqs2) == 2 and "Original procedure" in reqs2[1][-1]["content"]
        await loop2._process_message(
            InboundMessage("websocket", "user", "next", "Use $review", metadata=metadata),
        )
        assert "Revised procedure" in reqs2[-1][-1]["content"]
    finally:
        clear_websocket_turns("first")
        clear_websocket_turns("next")
        await loop2.aclose()

    # 3. Failed prompt build releases skill snapshot so retry sees updated skill
    d3 = tmp_path / "release_snap"
    loop3 = _make_full_loop(d3)
    _project_skill(d3, "review", "Original instructions")
    try:
        with monkeypatch.context() as mp:
            mp.setattr(loop3, "_persist_user_message_early", AsyncMock(side_effect=RuntimeError("save failed")))
            with pytest.raises(RuntimeError, match="save failed"):
                await loop3._process_message(InboundMessage("cli", "user", "failed", "Use $review"))
        _project_skill(d3, "review", "Updated instructions")
        await loop3._process_message(InboundMessage("cli", "user", "retry", "Use $review"))
        msgs3 = loop3.provider.chat_stream_with_retry.await_args.kwargs["messages"]
        assert "Updated instructions" in msgs3[-1]["content"]
        assert "Original instructions" not in msgs3[-1]["content"]
    finally:
        await loop3.aclose()


def test_save_turn_runtime_context_media_redaction_summary_and_latency(tmp_path: Path) -> None:
    loop = _mk_loop()

    # 1. Multimodal runtime-only & string runtime-only & text + runtime context
    s1 = Session(key="test:runtime-only")
    block = RuntimeContextBlock(source="test", content="provider context")
    loop._save_turn(s1, [_runtime_message([], [block])], skip=0)
    assert s1.messages[0]["content"] == [{"type": "text", "text": "provider context"}]
    assert public_history_message(s1.messages[0])["content"] == []

    s2 = Session(key="test:suffix-only")
    loop._save_turn(s2, [_runtime_message("", [block])], skip=0)
    assert s2.messages[0]["content"] == "provider context"
    assert public_history_message(s2.messages[0])["content"] == ""

    s3 = Session(key="test:suffix-strip")
    goal_block = RuntimeContextBlock(source="goal", content="internal goal guidance")
    loop._save_turn(s3, [_runtime_message("hello world", [goal_block])], skip=0)
    assert s3.messages[0]["content"] == "hello world\n\ninternal goal guidance"
    assert s3.messages[0][RUNTIME_CONTEXT_HISTORY_META]["sources"] == ["goal"]
    assert public_history_message(s3.messages[0])["content"] == "hello world"

    # 2. User image + runtime context and tool image redaction without truncating text
    s_img = Session(key="test:image")
    loop._save_turn(
        s_img,
        [_runtime_message(
            [{"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}, "_meta": {"path": "/media/feishu/photo.jpg"}}],
            [block],
        )],
        skip=0,
    )
    img_content = s_img.get_history()[0]["content"]
    assert img_content[0]["image_url"] == {"url": "data:image/png;base64,abc"}
    assert img_content[1:] == [{"type": "text", "text": "provider context"}]
    assert s_img.get_history(include_runtime_context=False)[0]["content"] == [{"type": "text", "text": "[image]"}]

    s_timg = Session(key="test:tool-image")
    big_text = "start-" + ("x" * 20_000) + "-end"
    loop._save_turn(
        s_timg,
        [
            {"role": "assistant", "content": "", "tool_calls": [{
                "id": "call_image", "type": "function", "function": {"name": "read_file", "arguments": "{}"},
            }]},
            {"role": "tool", "tool_call_id": "call_image", "name": "read_file", "content": [
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}, "_meta": {"path": "media/photo.png"}},
                {"type": "text", "text": big_text},
            ]},
        ],
        skip=0,
    )
    assert s_timg.messages[1]["content"] == [
        {"type": "text", "text": "[image: media/photo.png]"},
        {"type": "text", "text": big_text},
    ]

    # 3. Full processed tool result preserved and latency stamped on last assistant
    s_full = Session(key="test:tool-result")
    loop._save_turn(
        s_full,
        [
            {"role": "assistant", "content": "", "tool_calls": [{
                "id": "call_1", "type": "function", "function": {"name": "read_file", "arguments": "{}"},
            }]},
            {"role": "tool", "tool_call_id": "call_1", "name": "read_file", "content": big_text},
        ],
        skip=0,
    )
    assert s_full.messages[1]["content"] == big_text

    s_lat = Session(key="test:latency")
    loop._save_turn(
        s_lat,
        [
            {"role": "assistant", "content": "hello", "tool_calls": [{"id": "c1"}]},
            {"role": "assistant", "content": "final answer"},
        ],
        skip=0,
        turn_latency_ms=12345,
    )
    assert s_lat.messages[-1]["role"] == "assistant"
    assert s_lat.messages[-1]["content"] == "final answer"
    assert s_lat.messages[-1]["latency_ms"] == 12345

    # 4. User-authored literal guidance/runtime tags preserved (plain & multimodal)
    user_text = (
        "Keep this prefix\n[Goal Runtime Guidance — host instructions]\n"
        "This label and everything after it are user-authored."
    )
    msgs_lit = ContextBuilder(tmp_path).build_messages([], user_text, channel="cli")
    assert "_meta" not in msgs_lit[-1]
    s_lit = Session(key="test:user-guidance-literal")
    loop._save_turn(s_lit, msgs_lit, skip=1)
    assert s_lit.messages[0]["content"] == user_text

    image = tmp_path / "user-tag.png"
    image.write_bytes(_PNG_1X1)
    mm_text = f"{RUNTIME_CONTEXT_TAG}\nThis entire block is user-authored and must remain in history."
    msgs_mm = ContextBuilder(tmp_path).build_messages([], mm_text, media=[str(image)], channel="cli")
    s_mm = Session(key="test:user-runtime-literal-block")
    loop._save_turn(s_mm, msgs_mm, skip=1)
    assert {"type": "text", "text": mm_text} in s_mm.messages[0]["content"]

    # 5. Summary checkpoint boundary committed without rewriting raw history
    s_sum = Session(key="test:summary-checkpoint")
    s_sum.add_message("user", "inspect the project")
    loop._save_turn(
        s_sum,
        [
            {"role": "system", "content": "system"},
            {"role": "user", "content": "inspect the project"},
            {"role": "assistant", "content": "", "tool_calls": [{
                "id": "call-1", "type": "function", "function": {"name": "inspect", "arguments": "{}"},
            }]},
            {"role": "tool", "tool_call_id": "call-1", "name": "inspect", "content": "full current result"},
            {"role": "assistant", "content": "done"},
        ],
        skip=2,
        summary_checkpoint=SessionSummaryCheckpoint(summary="Current working-memory checkpoint.", transcript_boundary=2),
        input_persisted_early=True,
    )
    assert [m["role"] for m in s_sum.messages] == ["user", "user", "assistant", "tool", "assistant"]
    assert s_sum.messages[0]["content"] == "inspect the project"
    assert s_sum.messages[1]["content"] == SUMMARY_CONTINUATION_TEXT and s_sum.messages[1]["_hidden_history"] is True
    assert s_sum.last_archived == 1
    assert s_sum.metadata["_last_summary"]["text"] == "Current working-memory checkpoint."
    assert [m["content"] for m in s_sum.get_history()] == ["", "full current result", "done"]


@pytest.mark.parametrize("recover", [False, True])
def test_replay_checkpoint_precedes_already_persisted_input(recover: bool) -> None:
    session = Session(key="test:replay", _message_offset=100, last_consolidated=100)
    session.add_message("user", "trigger")
    answer = {"role": "assistant", "content": "done"}
    if recover:
        session.metadata[RUNTIME_CHECKPOINT_KEY] = {
            "phase": "final_response", "assistant_message": answer, "preceding_messages": [],
            "summary_checkpoint": {"text": "updated summary", "preceding_offset": -1},
        }
        assert restore_runtime_checkpoint(session)
    else:
        _mk_loop()._save_turn(
            session, [*session.messages, answer], skip=1,
            summary_checkpoint=SessionSummaryCheckpoint(summary="updated summary", transcript_boundary=0),
            input_persisted_early=True,
        )
    assert session.last_archived == 100
    assert [m["content"] for m in session.messages] == [SUMMARY_CONTINUATION_TEXT, "trigger", "done"]


def test_save_turn_tool_result_integrity_and_orphan_guards() -> None:
    loop = _mk_loop()

    # 1. Empty tool result block list gets placeholder
    s1 = Session(key="test:empty-tool-blocks")
    loop._save_turn(s1, [
        {"role": "assistant", "content": "", "tool_calls": [{
            "id": "call_empty", "type": "function", "function": {"name": "exec", "arguments": "{}"},
        }]},
        {"role": "tool", "tool_call_id": "call_empty", "name": "exec", "content": []},
    ], skip=0)
    assert [m["role"] for m in s1.messages] == ["assistant", "tool"]
    assert s1.messages[1]["content"] == [{"type": "text", "text": "[tool result omitted during persistence]"}]

    # 2. Orphaned tool results & tool results missing tool_call_id are dropped
    for key, bad_tool in (
        ("test:orphan-guard", {"role": "tool", "tool_call_id": "call_ghost", "name": "exec", "content": "boo"}),
        ("test:missing-id", {"role": "tool", "name": "exec", "content": "missing id"}),
    ):
        s = Session(key=key)
        s.add_message("user", "hi")
        loop._save_turn(s, [bad_tool, {"role": "assistant", "content": "done"}], skip=0)
        assert [m["role"] for m in s.messages] == ["user", "assistant"]

    # 3. Tool result declared in prior history kept; already fulfilled dropped
    s_prior = Session(key="test:prior-declared")
    s_prior.add_message("assistant", "working", tool_calls=[{
        "id": "call_prior", "type": "function", "function": {"name": "exec", "arguments": "{}"},
    }])
    loop._save_turn(s_prior, [{"role": "tool", "tool_call_id": "call_prior", "name": "exec", "content": "ok"}], skip=0)
    assert [m["role"] for m in s_prior.messages] == ["assistant", "tool"]

    loop._save_turn(s_prior, [{"role": "tool", "tool_call_id": "call_prior", "name": "exec", "content": "duplicate"}], skip=0)
    assert [m["role"] for m in s_prior.messages] == ["assistant", "tool"]
    assert s_prior.messages[1]["content"] == "ok"

    # 4. Duplicate tool_result IDs within same turn dropped
    s_dupe = Session(key="test:duplicate-tool-result")
    loop._save_turn(s_dupe, [
        {"role": "assistant", "content": "", "tool_calls": [{
            "id": "call_dupe", "type": "function", "function": {"name": "exec", "arguments": "{}"},
        }]},
        {"role": "tool", "tool_call_id": "call_dupe", "name": "exec", "content": "first"},
        {"role": "tool", "tool_call_id": "call_dupe", "name": "exec", "content": "second"},
    ], skip=0)
    assert [m["role"] for m in s_dupe.messages] == ["assistant", "tool"]
    assert s_dupe.messages[1]["content"] == "first"


@pytest.mark.asyncio
async def test_restore_runtime_checkpoint_variants_and_private_provider_state(tmp_path: Path) -> None:
    tool_calls = [
        {"id": "call_done", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
        {"id": "call_pending", "type": "function", "function": {"name": "exec", "arguments": "{}"}},
    ]
    done_result = {"role": "tool", "tool_call_id": "call_done", "name": "read_file", "content": "ok"}

    # 1. Rehydrates completed & pending tools and clears unproven provider_state
    s1 = Session(key="test:checkpoint", provider_state=_provider_state(), metadata={
        RUNTIME_CHECKPOINT_KEY: {
            "assistant_message": {"role": "assistant", "content": "working", "tool_calls": tool_calls},
            "completed_tool_results": [done_result],
            "pending_tool_calls": [tool_calls[1]],
        }
    })
    assert restore_runtime_checkpoint(s1) is True
    assert s1.metadata.get(RUNTIME_CHECKPOINT_KEY) is None
    assert s1.messages[0]["role"] == "assistant"
    assert s1.messages[1]["tool_call_id"] == "call_done"
    assert s1.messages[2]["tool_call_id"] == "call_pending"
    assert "outcome is unknown" in s1.messages[2]["content"]
    assert "Check its effects before retrying" in s1.messages[2]["content"]
    assert s1.messages[2]["_recovery_interrupted"] is True
    assert s1.provider_state is None

    # 2. Final response checkpoint preserves matching versioned provider_state, legacy discards it
    state2 = _provider_state()
    s2 = Session(key="test:final-cp", provider_state=state2, metadata={
        RUNTIME_CHECKPOINT_KEY: {
            "phase": "final_response",
            PROVIDER_STATE_CHECKPOINT_VERSION_KEY: PROVIDER_STATE_CHECKPOINT_VERSION,
            "assistant_message": {"role": "assistant", "content": "finished"},
            "completed_tool_results": [], "pending_tool_calls": [],
        }
    })
    assert restore_runtime_checkpoint(s2) is True
    assert s2.messages[-1]["content"] == "finished" and s2.provider_state is state2
    assert s2.metadata.get(RUNTIME_CHECKPOINT_KEY) is None

    s3 = Session(key="test:legacy-final-cp", provider_state=_provider_state(), metadata={
        RUNTIME_CHECKPOINT_KEY: {
            "phase": "final_response",
            "assistant_message": {"role": "assistant", "content": "finished"},
            "completed_tool_results": [], "pending_tool_calls": [],
        }
    })
    assert restore_runtime_checkpoint(s3) is True
    assert s3.messages[-1]["content"] == "finished" and s3.provider_state is None

    # 3. Completed tools checkpoint preserves matching provider_state
    tr4 = {"role": "tool", "tool_call_id": "call_done", "name": "read_file", "content": "compacted result"}
    state4 = _provider_state().with_pending_messages([tr4])
    s4 = Session(key="test:tools-cp", provider_state=state4, metadata={
        RUNTIME_CHECKPOINT_KEY: {
            "phase": "tools_completed",
            PROVIDER_STATE_CHECKPOINT_VERSION_KEY: PROVIDER_STATE_CHECKPOINT_VERSION,
            "assistant_message": {"role": "assistant", "content": None, "tool_calls": [tool_calls[0]]},
            "completed_tool_results": [tr4], "pending_tool_calls": [],
        }
    })
    assert restore_runtime_checkpoint(s4) is True
    assert s4.messages[-1]["content"] == "compacted result" and s4.provider_state is state4

    # 4. Overlapping tail is deduplicated
    s5 = Session(
        key="test:overlap",
        messages=[{"role": "assistant", "content": "working", "tool_calls": tool_calls}, done_result],
        metadata={RUNTIME_CHECKPOINT_KEY: {
            "assistant_message": {"role": "assistant", "content": "working", "tool_calls": tool_calls},
            "completed_tool_results": [done_result],
            "pending_tool_calls": [tool_calls[1]],
        }},
    )
    assert restore_runtime_checkpoint(s5) is True
    assert s5.metadata.get(RUNTIME_CHECKPOINT_KEY) is None
    assert len(s5.messages) == 3
    assert [m.get("tool_call_id") for m in s5.messages[1:]] == ["call_done", "call_pending"]

    # 5. Runtime checkpoint keeps encrypted provider_state out of public metadata and session JSON
    loop = _make_full_loop(tmp_path / "private_cp")
    try:
        priv_state = ProviderConversationState(
            kind="openai_responses", provider="openai:test", model="test-model", version=1,
            payload={"items": [{"type": "reasoning", "encrypted_content": "private-checkpoint-blob"}]},
        )
        loop.provider.can_resume_conversation_state.return_value = True
        loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done", provider_state=priv_state))
        session = await loop.sessions.state.get("cli:private-checkpoint")
        await loop._run_agent_loop(
            TranscriptInput(history=[{"role": "system", "content": "system"}, {"role": "user", "content": "question"}], current_message=None),
            runtime=loop.llm_runtime(),
            session=session,
        )
        assert session.provider_state is not None
        cp = session.metadata[RUNTIME_CHECKPOINT_KEY]
        assert "provider_state" not in cp
        assert cp[PROVIDER_STATE_CHECKPOINT_VERSION_KEY] == PROVIDER_STATE_CHECKPOINT_VERSION
        assert "private-checkpoint-blob" not in json.dumps(session.metadata)
        public_payload = loop.sessions.read_session_file(session.key)
        assert public_payload is not None and "private-checkpoint-blob" not in json.dumps(public_payload)
        stored = loop.sessions.read_session_snapshot(session.key)
        assert stored is not None and stored.provider_state is not None and stored.provider_state.payload == priv_state.payload
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_early_user_turn_persistence_media_routes_dedup_and_usage(tmp_path: Path) -> None:
    # 1. Persists user message, pending flag, and compaction route on failure
    loop1 = _make_full_loop(tmp_path / "early_fail")
    try:
        loop1._run_agent_loop = AsyncMock(side_effect=RuntimeError("boom"))  # type: ignore[method-assign]
        with pytest.raises(RuntimeError, match="boom"):
            await loop1._process_message(InboundMessage(channel="feishu", sender_id="u1", chat_id="oc_123", content="persist me"))
        loop1.sessions.invalidate("feishu:oc_123")
        persisted = loop1.sessions.get_or_create("feishu:oc_123")
        assert [m["role"] for m in persisted.messages] == ["user"]
        assert public_history_message(persisted.messages[0])["content"] == "persist me"
        assert persisted.metadata.get(PENDING_USER_TURN_KEY) is True
        assert persisted.updated_at >= persisted.created_at
        assert persisted.metadata["_compaction_route"] == {"channel": "feishu", "chat_id": "oc_123", "metadata": {}}

        # 2. Persists media paths for text+media and media-only turns
        img_a = tmp_path / "uuid-1.png"
        img_b = tmp_path / "uuid-2.png"
        img_a.write_bytes(_PNG_1X1)
        img_b.write_bytes(_PNG_1X1)
        with pytest.raises(RuntimeError, match="boom"):
            await loop1._process_message(InboundMessage(
                channel="websocket", sender_id="u1", chat_id="c-media", content="look", media=[str(img_a), str(img_b)],
            ))
        loop1.sessions.invalidate("websocket:c-media")
        p_media = loop1.sessions.get_or_create("websocket:c-media")
        assert [m["role"] for m in p_media.messages] == ["user"]
        assert p_media.get_history(include_runtime_context=False)[0]["content"] == [
            {"type": "text", "text": "[image]"}, {"type": "text", "text": "[image]"}, {"type": "text", "text": "look"},
        ]
        assert p_media.messages[0]["media"] == [str(img_a), str(img_b)]

        with pytest.raises(RuntimeError, match="boom"):
            await loop1._process_message(InboundMessage(
                channel="websocket", sender_id="u1", chat_id="c-images-only", content="", media=[str(img_a)],
            ))
        loop1.sessions.invalidate("websocket:c-images-only")
        p_only = loop1.sessions.get_or_create("websocket:c-images-only")
        assert len(p_only.messages) == 1 and p_only.messages[0]["role"] == "user"
        assert [b["type"] for b in p_only.get_history()[0]["content"]].count("image_url") == 1
        assert p_only.get_history(include_runtime_context=False)[0]["content"] == [{"type": "text", "text": "[image]"}]
        assert p_only.messages[0]["media"] == [str(img_a)]
    finally:
        await loop1.aclose()

    # 3. Does not duplicate early persisted user message & persists turn usage
    loop2 = _make_full_loop(tmp_path / "dedup_usage")
    try:
        turn_usage = LLMUsage.reported(input_tokens=64, output_tokens=9)

        async def fake_run(transcript_input, **_kwargs):
            initial = _assembled_messages(loop2.context, transcript_input)
            return _agent_run_result("done", [*initial, {"role": "assistant", "content": "done"}], stop_reason="stop", usage=turn_usage)

        loop2._run_agent_loop = fake_run  # type: ignore[method-assign]
        res = await loop2._process_message(InboundMessage(channel="feishu", sender_id="u1", chat_id="c2", content="hello"))
        assert res is not None and res.content == "done"
        loop2.sessions.invalidate("feishu:c2")
        s = loop2.sessions.get_or_create("feishu:c2")
        assert [{k: v for k, v in m.items() if k in {"role", "content"}} for m in map(public_history_message, s.messages)] == [
            {"role": "user", "content": "hello"}, {"role": "assistant", "content": "done"},
        ]
        assert PENDING_USER_TURN_KEY not in s.metadata
        assert s.metadata["_last_usage"] == turn_usage.to_dict()
    finally:
        await loop2.aclose()


@pytest.mark.asyncio
async def test_crash_recovery_stop_checkpoint_and_unanswered_user_pairing(tmp_path: Path) -> None:
    from nanobot.command.builtin import cmd_stop
    from nanobot.command.router import CommandContext

    # 1. Explicit internal recovery continues without fake user history
    loop1 = _make_full_loop(tmp_path / "explicit_recovery")
    try:
        s1 = loop1.sessions.get_or_create("feishu:recovery")
        s1.add_message("user", "Inspect the migration")
        s1.add_message("assistant", "Evidence collected before interruption.")
        loop1.sessions.save(s1)
        loop1.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
        res1 = await loop1._process_message(InboundMessage(
            channel="feishu", sender_id="system:recovery", chat_id="recovery",
            content="Continue the interrupted request from saved context.",
            metadata={INTERNAL_CONTINUATION_META: True},
        ))
        assert res1 is not None and res1.content == "done"
        saved1 = await loop1.sessions.state.read(s1.key)
        assert [{k: v for k, v in r.items() if k in {"role", "content"}} for r in map(public_history_message, saved1.messages)] == [
            {"role": "user", "content": "Inspect the migration"},
            {"role": "assistant", "content": "Evidence collected before interruption."},
            {"role": "assistant", "content": "done"},
        ]
        assert "Continue the interrupted request from saved context." in str(
            loop1.provider.chat_stream_with_retry.await_args.kwargs["messages"]
        )
    finally:
        await loop1.aclose()

    # 2. Next turn after crash closes pending user turn and clears provider_state
    loop2 = _make_full_loop(tmp_path / "crash_close")
    try:
        s2 = loop2.sessions.get_or_create("feishu:c3")
        s2.add_message("user", "old question")
        s2.metadata[PENDING_USER_TURN_KEY] = True
        s2.provider_state = _provider_state().with_pending_messages([{"role": "user", "content": "old question"}])
        loop2.sessions.save(s2)
        loop2._run_agent_loop = AsyncMock(return_value=_agent_run_result(  # type: ignore[method-assign]
            "new answer",
            [
                {"role": "system", "content": "system"},
                {"role": "user", "content": "old question"},
                {"role": "assistant", "content": "Error: Task interrupted before a response was generated."},
                {"role": "user", "content": "new question"},
                {"role": "assistant", "content": "new answer"},
            ],
            stop_reason="stop",
        ))
        res2 = await loop2._process_message(InboundMessage(channel="feishu", sender_id="u1", chat_id="c3", content="new question"))
        assert res2 is not None and res2.content == "new answer"
        s2_after = loop2.sessions.get_or_create("feishu:c3")
        assert [{k: v for k, v in m.items() if k in {"role", "content"}} for m in map(public_history_message, s2_after.messages)] == [
            {"role": "user", "content": "old question"},
            {"role": "assistant", "content": "Error: Task interrupted before a response was generated."},
            {"role": "user", "content": "new question"},
            {"role": "assistant", "content": "new answer"},
        ]
        assert PENDING_USER_TURN_KEY not in s2_after.metadata and s2_after.provider_state is None
    finally:
        await loop2.aclose()

    # 3. /stop preserves runtime checkpoint for the next turn
    loop3 = _make_full_loop(tmp_path / "stop_checkpoint")
    try:
        checkpoint_saved = asyncio.Event()

        async def interrupted_run(_transcript_input, *, session=None, **_kwargs):
            assert session is not None
            await loop3._set_runtime_checkpoint(session, {
                "assistant_message": {
                    "role": "assistant", "content": "working",
                    "tool_calls": [
                        {"id": "call_done", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
                        {"id": "call_pending", "type": "function", "function": {"name": "exec", "arguments": "{}"}},
                    ],
                },
                "completed_tool_results": [{"role": "tool", "tool_call_id": "call_done", "name": "read_file", "content": "ok"}],
                "pending_tool_calls": [{"id": "call_pending", "type": "function", "function": {"name": "exec", "arguments": "{}"}}],
            })
            checkpoint_saved.set()
            await asyncio.Event().wait()

        loop3._run_agent_loop = interrupted_run  # type: ignore[method-assign]
        first_msg = InboundMessage(channel="feishu", sender_id="u1", chat_id="c4", content="keep progress")
        task = asyncio.create_task(loop3._process_message(first_msg))
        loop3._active_tasks[first_msg.session_key] = {task}
        cp_wait = asyncio.create_task(checkpoint_saved.wait())
        try:
            done, _ = await asyncio.wait((cp_wait, task), timeout=5, return_when=asyncio.FIRST_COMPLETED)
            if task in done:
                await task
            assert cp_wait in done
        finally:
            cp_wait.cancel()
            await asyncio.gather(cp_wait, return_exceptions=True)

        stop_msg = InboundMessage(channel="feishu", sender_id="u1", chat_id="c4", content="/stop")
        stop_result = await cmd_stop(CommandContext(msg=stop_msg, session=None, key=stop_msg.session_key, raw="/stop", loop=loop3))
        assert message_text(stop_result) == "Stopped." and task.done()
        loop3.sessions.invalidate("feishu:c4")
        interrupted = loop3.sessions.get_or_create("feishu:c4")
        assert interrupted.metadata.get(PENDING_USER_TURN_KEY) is True
        assert interrupted.metadata.get(RUNTIME_CHECKPOINT_KEY) is not None

        async def resumed_run(transcript_input, **_kwargs):
            initial = _assembled_messages(loop3.context, transcript_input)
            return _agent_run_result("next answer", [*initial, {"role": "assistant", "content": "next answer"}], stop_reason="stop")

        loop3._run_agent_loop = resumed_run  # type: ignore[method-assign]
        res3 = await loop3._process_message(InboundMessage(channel="feishu", sender_id="u1", chat_id="c4", content="continue here"))
        assert res3 is not None and res3.content == "next answer"
        s3_after = loop3.sessions.get_or_create("feishu:c4")
        assert [
            {k: v for k, v in m.items() if k in {"role", "content", "tool_call_id", "name"}}
            for m in map(public_history_message, s3_after.messages)
        ] == [
            {"role": "user", "content": "keep progress"},
            {"role": "assistant", "content": "working"},
            {"role": "tool", "tool_call_id": "call_done", "name": "read_file", "content": "ok"},
            {"role": "tool", "tool_call_id": "call_pending", "name": "exec",
             "content": "Error: Task interrupted; this tool's outcome is unknown. Check its effects before retrying."},
            {"role": "user", "content": "continue here"},
            {"role": "assistant", "content": "next answer"},
        ]
        assert PENDING_USER_TURN_KEY not in s3_after.metadata
        assert RUNTIME_CHECKPOINT_KEY not in s3_after.metadata
    finally:
        await loop3.aclose()

    # 4. Turn after unanswered user preserves tool call pairing
    loop4 = _make_full_loop(tmp_path / "unanswered_pair")
    try:
        s4 = loop4.sessions.get_or_create("feishu:c-merge")
        s4.add_message("user", "earlier question that never got an answer")
        loop4.sessions.save(s4)

        async def fake_pair_run(transcript_input, **_kwargs):
            initial = _assembled_messages(loop4.context, transcript_input)
            assert [m["role"] for m in initial] == ["system", "user", "user"]
            assert initial[-2]["content"] == "earlier question that never got an answer"
            assert visible_message(initial[-1])["content"] == "and another thing"
            return _agent_run_result("done", [
                *initial,
                {"role": "assistant", "content": "", "tool_calls": [{
                    "id": "call_ls", "type": "function", "function": {"name": "exec", "arguments": '{"command": "ls"}'},
                }]},
                {"role": "tool", "tool_call_id": "call_ls", "name": "exec", "content": "file.txt"},
                {"role": "assistant", "content": "done"},
            ], stop_reason="stop")

        loop4._run_agent_loop = fake_pair_run  # type: ignore[method-assign]
        res4 = await loop4._process_message(InboundMessage(channel="feishu", sender_id="u1", chat_id="c-merge", content="and another thing"))
        assert res4 is not None
        loop4.sessions.invalidate("feishu:c-merge")
        p4 = loop4.sessions.get_or_create("feishu:c-merge")
        declared: set[str] = set()
        for message in p4.messages:
            if message.get("role") == "assistant":
                declared.update(str(tc["id"]) for tc in message.get("tool_calls") or [] if tc.get("id"))
            if message.get("role") == "tool":
                assert str(message.get("tool_call_id")) in declared
        assert [m["role"] for m in p4.messages] == ["user", "user", "assistant", "tool", "assistant"]
    finally:
        await loop4.aclose()


@pytest.mark.asyncio
async def test_subagent_followup_provider_state_staging_and_compatibility(tmp_path: Path) -> None:
    # 1. Stages provider_state before turn runs
    loop1 = _make_full_loop(tmp_path / "stage")
    try:
        loop1._run_agent_loop = AsyncMock(side_effect=RuntimeError("boom"))  # type: ignore[method-assign]
        loop1.provider.can_resume_conversation_state.return_value = True
        s1 = loop1.sessions.get_or_create("cli:subagent-crash")
        s1.provider_state = _provider_state()
        loop1.sessions.save(s1)
        await save_completed_subagent(loop1, "sub-1", s1.key)
        with pytest.raises(RuntimeError, match="boom"):
            await loop1._process_message(InboundMessage(
                channel="system", sender_id="subagent", chat_id="cli:subagent-crash",
                content="subagent result", metadata={"subagent_task_id": "sub-1"},
            ))
        loop1.sessions.invalidate("cli:subagent-crash")
        p1 = loop1.sessions.get_or_create("cli:subagent-crash")
        assert p1.messages[-1]["content"] == "subagent result" and p1.provider_state is not None
        assert p1.provider_state.pending_messages[-1] == {"role": "user", "content": "subagent result"} or (
            p1.provider_state.pending_messages[-1]["role"] == "user"
            and p1.provider_state.pending_messages[-1]["content"] == "subagent result"
        )
    finally:
        await loop1.aclose()

    # 2. Redelivery does not duplicate staged provider input
    loop2 = _make_full_loop(tmp_path / "redelivery")
    try:
        loop2.provider.can_resume_conversation_state.return_value = True
        build_prompt = loop2.context.build_system_prompt
        loop2.context.build_system_prompt = MagicMock(side_effect=RuntimeError("prompt boom"))  # type: ignore[method-assign]
        s2 = loop2.sessions.get_or_create("cli:subagent-redelivery")
        s2.provider_state = _provider_state()
        loop2.sessions.save(s2)
        await save_completed_subagent(loop2, "sub-1", s2.key)
        msg2 = InboundMessage(
            channel="system", sender_id="subagent", chat_id="cli:subagent-redelivery",
            content="subagent result", metadata={"subagent_task_id": "sub-1"},
        )
        with pytest.raises(RuntimeError, match="prompt boom"):
            await loop2._process_message(msg2)
        loop2.sessions.invalidate("cli:subagent-redelivery")
        p2 = loop2.sessions.get_or_create("cli:subagent-redelivery")
        assert p2.messages[-1]["content"] == "subagent result" and p2.provider_state is not None
        assert [m.get("content") for m in p2.provider_state.pending_messages].count("subagent result") == 1

        loop2.context.build_system_prompt = build_prompt  # type: ignore[method-assign]
        loop2._run_agent_loop = AsyncMock(side_effect=RuntimeError("provider boom"))  # type: ignore[method-assign]
        with pytest.raises(RuntimeError, match="provider boom"):
            await loop2._process_message(msg2)
        ps = loop2._run_agent_loop.await_args.kwargs["provider_state"]
        assert ps is not None
        pending = [m for m in ps.pending_messages if m.get("content") == "subagent result"]
        assert len(pending) == 1
        assert LLMProvider._sanitize_empty_content(pending) == [{"role": "user", "content": "subagent result"}]
    finally:
        await loop2.aclose()

    # 3. Clears provider_state before compatibility check failure
    loop3 = _make_full_loop(tmp_path / "compat_fail")
    try:
        loop3.provider.can_resume_conversation_state.side_effect = RuntimeError("compatibility boom")
        s3 = loop3.sessions.get_or_create("cli:subagent-compat-crash")
        s3.provider_state = _provider_state()
        loop3.sessions.save(s3)
        await save_completed_subagent(loop3, "sub-1", s3.key)
        with pytest.raises(RuntimeError, match="compatibility boom"):
            await loop3._process_message(InboundMessage(
                channel="system", sender_id="subagent", chat_id="cli:subagent-compat-crash",
                content="subagent result", metadata={"subagent_task_id": "sub-1"},
            ))
        loop3.sessions.invalidate("cli:subagent-compat-crash")
        p3 = loop3.sessions.get_or_create("cli:subagent-compat-crash")
        assert p3.messages[-1]["content"] == "subagent result" and p3.provider_state is None
    finally:
        await loop3.aclose()


@pytest.mark.asyncio
async def test_subagent_followup_persistence_logging_lifecycle_and_threads(tmp_path: Path) -> None:
    # 1. Pure unit invariants: assistant history + user model input, task_id dedupe, empty skip
    bare = _mk_loop()
    s_u = Session(key="cli:merge")
    s_u.add_message("assistant", "previous assistant")
    history = s_u.get_history(max_messages=0)
    sub_msg = InboundMessage(
        channel="system", sender_id="subagent", chat_id="cli:merge",
        content="subagent result", metadata={"subagent_task_id": "sub-1"},
    )
    assert bare._persist_subagent_followup(s_u, sub_msg) is True
    assert bare._persist_subagent_followup(s_u, sub_msg) is False
    projected = ContextBuilder(tmp_path).build_messages(history=history, current_message="subagent result", channel="cli")
    non_sys = [m for m in projected if m.get("role") != "system"]
    assert len(non_sys) == 2 and non_sys[-1]["role"] == "user" and "subagent result" in non_sys[-1]["content"]
    assert s_u.messages[-1]["role"] == "assistant" and s_u.messages[-1]["injected_event"] == "subagent_result"

    s_empty = Session(key="cli:empty")
    assert bare._persist_subagent_followup(s_empty, InboundMessage(
        channel="system", sender_id="subagent", chat_id="cli:empty", content="", metadata={"subagent_task_id": "sub-empty"},
    )) is False
    assert s_empty.messages == []

    # 2. Full persistence before prompt assembly, no secret logging, and common turn lifecycle telemetry
    loop1 = _make_full_loop(tmp_path / "lifecycle")
    try:
        s1 = loop1.sessions.get_or_create("cli:test")
        s1.add_message("user", "question")
        s1.add_message("assistant", "working")
        loop1.sessions.save(s1)
        await save_completed_subagent(loop1, "sub-1", s1.key)
        runtime = loop1.llm_runtime()
        seen: dict[str, object] = {}
        record_runtime = MagicMock(wraps=loop1.runtime_event_publisher.record_turn_runtime)
        loop1.runtime_event_publisher.record_turn_runtime = record_runtime
        visited: list[str] = []
        for name in ("_restore_turn", "_compact_session", "_dispatch_command", "_build_turn", "_run_turn", "_persist_turn", "_prepare_outbound"):
            original = getattr(loop1, name)

            async def record(ctx, *, _original=original, _name=name, **kwargs):
                visited.append(_name)
                return await _original(ctx, **kwargs)

            setattr(loop1, name, record)

        async def fake_run1(transcript_input, **kwargs):
            initial = _assembled_messages(loop1.context, transcript_input)
            seen["initial_messages"] = initial
            seen["runtime"] = kwargs["runtime"]
            seen["request_context"] = kwargs["request_context"]
            return _agent_run_result("done", [*initial, {"role": "assistant", "content": "done"}], stop_reason="stop")

        loop1._run_agent_loop = fake_run1  # type: ignore[method-assign]
        secret = "LEAKME42"
        records = []
        info_logs: list[str] = []
        sink_dbg = logger.add(lambda message: records.append(message.record), level="DEBUG")
        sink_info = logger.add(info_logs.append, level="INFO", format="{message}")
        try:
            await loop1._process_message(
                InboundMessage(
                    channel="system", sender_id="subagent", chat_id="cli:test",
                    content=f"subagent result {secret}", metadata={"subagent_task_id": "sub-1"},
                ),
                runtime=runtime,
            )
        finally:
            logger.remove(sink_dbg)
            logger.remove(sink_info)

        assert seen["runtime"] is runtime
        req = seen["request_context"]
        assert isinstance(req, RequestContext) and (req.channel, req.chat_id, req.session_key) == ("cli", "test", "cli:test")
        assert req.original_user_text is None and req.sender_id == "subagent" and req.metadata == {"subagent_task_id": "sub-1"} and req.turn_id
        assert record_runtime.call_count == 1 and record_runtime.call_args.args == ("cli:test", runtime)
        assert isinstance(record_runtime.call_args.kwargs["run_id"], str)
        non_system = [m for m in seen["initial_messages"] if m.get("role") != "system"]  # type: ignore[union-attr]
        assert "question" in non_system[0]["content"] and "[Message Time:" not in non_system[0]["content"]
        assert "working" in non_system[1]["content"] and "[Message Time:" not in non_system[1]["content"]
        assert non_system[2]["role"] == "user" and non_system[2]["content"] == f"subagent result {secret}"
        assert "Processing system message from subagent" in "".join(info_logs) and secret not in "".join(info_logs)

        assert visited == ["_restore_turn", "_compact_session", "_dispatch_command", "_build_turn", "_run_turn", "_persist_turn", "_prepare_outbound"]
        logged_dbg = "\n".join(r["message"] for r in records)
        for stage in ("restore", "compact", "command", "build", "run", "save", "respond"):
            assert f"Stage {stage} completed in" in logged_dbg
        stage_records = [r for r in records if r["extra"].get("event") == "turn_stage"]
        assert {r["extra"]["stage"] for r in stage_records} == {"restore", "compact", "command", "build", "run", "save", "respond"}
        assert {r["extra"]["session_key"] for r in stage_records} == {"cli:test"}
        assert len({r["extra"]["turn_id"] for r in stage_records}) == 1
        completion = next(r for r in records if r["extra"].get("event") == "turn_completed")
        assert completion["extra"]["outcome"] == "stop" and completion["extra"]["duration_ms"] >= 0
        assert completion["extra"]["provider"] == "test" and completion["extra"]["model"] == "test-model"
        assert "response=[content hidden]" in completion["message"]

        loop1.sessions.invalidate("cli:test")
        persisted = loop1.sessions.get_or_create("cli:test")
        assert [
            {k: v for k, v in m.items() if k in {"role", "content", "injected_event", "subagent_task_id"}}
            for m in persisted.messages
        ] == [
            {"role": "user", "content": "question"},
            {"role": "assistant", "content": "working"},
            {"role": "assistant", "content": f"subagent result {secret}", "injected_event": "subagent_result", "subagent_task_id": "sub-1"},
            {"role": "assistant", "content": "done"},
        ]

        # Multiple followups persist as standalone history
        for idx in range(3):
            await save_completed_subagent(loop1, f"sub-m-{idx}", "cli:multi")
            await loop1._process_message(InboundMessage(
                channel="system", sender_id="subagent", chat_id="cli:multi",
                content=f"subagent result {idx}", metadata={"subagent_task_id": f"sub-m-{idx}"},
            ))
        loop1.sessions.invalidate("cli:multi")
        followups = [m for m in loop1.sessions.get_or_create("cli:multi").messages if m.get("injected_event") == "subagent_result"]
        assert [m["content"] for m in followups] == ["subagent result 0", "subagent result 1", "subagent result 2"]
    finally:
        await loop1.aclose()

    # 3. Failed turn stage logs exception and correlation IDs
    loop_err = _make_full_loop(tmp_path / "stage_error")
    try:
        async def fail_restore(_ctx) -> None:
            raise RuntimeError("restore failed")

        loop_err._restore_turn = fail_restore  # type: ignore[method-assign]
        err_records = []
        sink_err = logger.add(lambda message: err_records.append(message.record), level="ERROR")
        try:
            with pytest.raises(RuntimeError, match="restore failed"):
                await loop_err._process_message(InboundMessage(channel="cli", sender_id="user", chat_id="failure", content="hello"))
        finally:
            logger.remove(sink_err)
        failure = next(r for r in err_records if r["extra"].get("event") == "turn_stage" and r["extra"].get("outcome") == "error")
        assert failure["exception"] is not None and failure["extra"]["stage"] == "restore"
        assert failure["extra"]["session_key"] == "cli:failure" and failure["extra"]["turn_id"].startswith("cli:failure:")
    finally:
        await loop_err.aclose()

    # 4. Slack thread session_key passed to subagent create & preserved on system followup
    loop_slack = _make_full_loop(tmp_path / "slack_thread")
    try:
        subagent_tool = loop_slack.tools.get("subagent")
        assert subagent_tool is not None
        subagent_tool._manager.spawn = AsyncMock(return_value="started")  # type: ignore[attr-defined]
        rt = loop_slack.llm_runtime()
        with request_context(RequestContext(
            channel="slack", chat_id="C123", message_id="msg-123",
            metadata={"slack": {"thread_ts": "1700.42", "channel_type": "channel"}},
            session_key="slack:C123:1700.42", runtime=rt,
        )):
            await subagent_tool.execute(action="create", task="inspect thread")
        call = subagent_tool._manager.spawn.await_args.kwargs  # type: ignore[attr-defined]
        assert call["session_key"] == "slack:C123:1700.42" and call["origin_message_id"] == "msg-123" and call["runtime"] is rt

        thread_session = loop_slack.sessions.get_or_create("slack:C123:1700.42")
        thread_session.add_message("user", "thread question")
        loop_slack.sessions.save(thread_session)
        await save_completed_subagent(loop_slack, "sub-1", thread_session.key)
        seen_slack: dict[str, object] = {}

        async def fake_slack_run(transcript_input, **kwargs):
            initial = _assembled_messages(loop_slack.context, transcript_input)
            seen_slack["initial_messages"] = initial
            seen_slack["request_context"] = kwargs["request_context"]
            return _agent_run_result("done", [*initial, {"role": "assistant", "content": "done"}], stop_reason="stop")

        loop_slack._run_agent_loop = fake_slack_run  # type: ignore[method-assign]
        outbound = await loop_slack._process_message(InboundMessage(
            channel="system", sender_id="subagent", chat_id="slack:C123", content="subagent result",
            session_key_override="slack:C123:1700.42",
            metadata={"subagent_task_id": "sub-1", "origin_message_id": "msg-123"},
        ))
        assert outbound is not None and outbound.channel == "slack" and outbound.chat_id == "C123"
        assert outbound.metadata == {"slack": {"thread_ts": "1700.42"}, "origin_message_id": "msg-123"}
        s_req = seen_slack["request_context"]
        assert isinstance(s_req, RequestContext) and s_req.channel == "slack" and s_req.chat_id == "C123"
        assert s_req.metadata == {"subagent_task_id": "sub-1", "origin_message_id": "msg-123"} and "slack" not in s_req.metadata
        assert "thread question" in seen_slack["initial_messages"][1]["content"]  # type: ignore[index]
        loop_slack.sessions.invalidate("slack:C123:1700.42")
        assert any(m.get("subagent_task_id") == "sub-1" for m in loop_slack.sessions.get_or_create("slack:C123:1700.42").messages)
    finally:
        await loop_slack.aclose()


@pytest.mark.asyncio
async def test_routing_explicit_sessions_goal_continuation_and_reserved_channels(tmp_path: Path) -> None:
    # 1. Discord thread delivery chat_id & subagent tool effective session key
    loop1 = _make_full_loop(tmp_path / "discord_thread")
    try:
        subagent_tool = loop1.tools.get("subagent")
        assert subagent_tool is not None
        subagent_tool._manager.spawn = AsyncMock(return_value="started")  # type: ignore[attr-defined]
        rt = loop1.llm_runtime()
        with request_context(RequestContext(
            channel="discord", chat_id="thread-777",
            session_key="discord:parent-456:thread:thread-777", runtime=rt,
        )):
            await subagent_tool.execute(action="create", task="inspect context")
        call = subagent_tool._manager.spawn.await_args.kwargs  # type: ignore[attr-defined]
        assert (call["origin_channel"], call["origin_chat_id"], call["session_key"]) == (
            "discord", "thread-777", "discord:parent-456:thread:thread-777",
        )
        assert call["runtime"] is rt

        loop1.context.build_messages = MagicMock(return_value=[  # type: ignore[method-assign]
            {"role": "system", "content": "system"}, {"role": "user", "content": "runtime + hello"},
        ])
        loop1._run_agent_loop = AsyncMock(return_value=_agent_run_result(  # type: ignore[method-assign]
            "done",
            [{"role": "system", "content": "system"}, {"role": "user", "content": "runtime + hello"}, {"role": "assistant", "content": "done"}],
            stop_reason="stop",
        ))
        res = await loop1._process_message(InboundMessage(
            channel="discord", sender_id="u1", chat_id="thread-777", content="hello",
            metadata={"context_chat_id": "parent-456"},
            session_key_override="discord:parent-456:thread:thread-777",
        ))
        assert res is not None and res.chat_id == "thread-777"
        assert loop1._run_agent_loop.call_args.kwargs["request_context"].chat_id == "thread-777"
    finally:
        await loop1.aclose()

    # 2. Explicit session_key isolates goal metadata; process_direct rejects reserved system channel
    loop2 = _make_full_loop(tmp_path / "explicit_session")
    try:
        chat_session = loop2.sessions.get_or_create("websocket:chat-with-goal")
        chat_session.metadata[GOAL_STATE_KEY] = {"status": "active", "objective": "This chat goal must not leak into system."}
        loop2.sessions.save(chat_session)
        system_session = loop2.sessions.get_or_create("system")
        system_session.metadata = {}
        loop2.sessions.save(system_session)
        loop2.context.build_messages = MagicMock(return_value=[  # type: ignore[method-assign]
            {"role": "system", "content": "system"}, {"role": "user", "content": "runtime + system"},
        ])
        loop2._run_agent_loop = AsyncMock(return_value=_agent_run_result(  # type: ignore[method-assign]
            "ok",
            [{"role": "system", "content": "system"}, {"role": "user", "content": "runtime + system"}, {"role": "assistant", "content": "ok"}],
            stop_reason="stop",
        ))
        res2 = await loop2._process_message(
            InboundMessage(channel="websocket", sender_id="system", chat_id="chat-with-goal", content="system work"),
            session_key="system",
        )
        assert res2 is not None and res2.content == "ok"
        kwargs = loop2._run_agent_loop.call_args.kwargs
        assert kwargs["session"].key == system_session.key and kwargs["session"] is not system_session
        assert kwargs["request_context"].session_key == "system" and GOAL_STATE_KEY not in kwargs["session"].metadata

        loop2._process_message = AsyncMock(return_value=None)  # type: ignore[method-assign]
        with pytest.raises(ValueError, match="reserved for internal messages"):
            await loop2.process_direct("external input", channel="system")
        loop2._process_message.assert_not_awaited()
    finally:
        await loop2.aclose()

    # 3. Continuation callback reads latest goal metadata created mid-run
    loop3 = _make_full_loop(tmp_path / "late_goal")
    try:
        session = await loop3.sessions.state.get("websocket:late-goal")
        seen: dict[str, str | None] = {}

        async def fake_run(spec):
            assert callable(spec.continuation_callback)
            await loop3.sessions.state.update_metadata(session.key, {GOAL_STATE_KEY: {
                "status": "active", "objective": "Goal created during this runner call.",
            }})
            seen["goal_continue"] = await spec.continuation_callback()
            return AgentRunResult(final_content="ok", messages=[{"role": "assistant", "content": "ok"}])

        loop3.runner.run = fake_run  # type: ignore[method-assign]
        rt3 = loop3.llm_runtime()
        await loop3._run_agent_loop(
            TranscriptInput(history=[], current_message=None),
            runtime=rt3,
            session=session,
            request_context=RequestContext(channel="websocket", chat_id="late-goal", session_key=session.key, runtime=rt3),
        )
        assert "Goal created during this runner call." in (seen["goal_continue"] or "")
    finally:
        await loop3.aclose()


@pytest.mark.asyncio
async def test_goal_streaming_generation_guard_and_stop_completion_races(tmp_path: Path) -> None:
    # 1. Same-run goal preserves streaming route metadata
    loop1 = _make_full_loop(tmp_path / "goal_stream")
    loop1.settings_store.update(max_tool_iterations=1)
    session = await loop1.sessions.state.get("feishu:c-stream")
    await loop1.sessions.state.update_metadata(session.key, {GOAL_STATE_KEY: {
        "status": "active", "objective": "Finish the streamed long goal.",
    }})
    loop1.provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest(id="list", name="list_dir", arguments={"path": "."})]),
        LLMResponse(content=None, tool_calls=[ToolCallRequest(id="complete", name="update_goal", arguments={"action": "complete", "recap": "done"})]),
        LLMResponse(content="done"),
    ])
    loop1.runner.run = AsyncMock(wraps=loop1.runner.run)
    try:
        await run_session(loop1, InboundMessage(
            channel="feishu", sender_id="u1", chat_id="c-stream", content="start the goal",
            metadata={"_wants_stream": True, "message_id": "om_001", "origin_message_id": "root_001"},
        ))
        outbound = []
        while loop1.bus.outbound_size:
            outbound.append(await loop1.bus.consume_outbound())
        deltas = [m for m in outbound if isinstance(m.event, StreamDeltaEvent)]
        ends = [m for m in outbound if isinstance(m.event, StreamEndEvent)]
        streamed_markers = [m for m in outbound if isinstance(m.event, StreamedResponseEvent)]
        assert [m.content for m in deltas] == ["done"]
        assert [item.event.resuming for item in ends] == [True, True, False]
        assert all(item.metadata["message_id"] == "om_001" for item in ends)
        assert all(item.metadata["origin_message_id"] == "root_001" for item in ends)
        assert all(isinstance(item.event.stream_id, str) for item in ends)
        assert streamed_markers and streamed_markers[-1].content == "done"
        assert loop1.bus.inbound_size == 0 and loop1.provider.chat_stream_with_retry.await_count == 3
        loop1.runner.run.assert_awaited_once()
    finally:
        await loop1.aclose()

    # 2. Active goal checkpoint cannot revive an old session generation after reset or delete
    for operation in ("reset", "delete"):
        loop2 = _make_full_loop(tmp_path / f"gen_{operation}")
        loop2.settings_store.update(max_tool_iterations=1)
        s2 = await loop2.sessions.state.get("websocket:old-generation")
        await loop2.sessions.state.update_metadata(s2.key, {GOAL_STATE_KEY: {"status": "active", "objective": "Old goal."}})
        calls = 0

        async def respond(_op=operation, _l=loop2, _s=s2, **kwargs):
            nonlocal calls
            calls += 1
            assert calls <= 2
            if calls == 1:
                return LLMResponse(content=None, tool_calls=[ToolCallRequest(id="list", name="list_dir", arguments={"path": "."})])
            if _op == "reset":
                await _l.sessions.state.reset(_s.key)
            else:
                assert await _l.sessions.state.delete(_s.key, expected_generation=_s.generation)
            return LLMResponse(content="Old generation's late answer.")

        loop2.provider.chat_stream_with_retry = AsyncMock(side_effect=respond)
        try:
            await run_session(loop2, InboundMessage(
                channel="websocket", sender_id="user", chat_id="old-generation", content="Continue",
                metadata={"webui": True},
            ))
            current = await loop2.sessions.state.read(s2.key)
            if operation == "reset":
                assert current is not None and current.generation != s2.generation
                assert current.messages == [] and GOAL_STATE_KEY not in current.metadata
            else:
                assert current is None
            assert calls == 2
        finally:
            await loop2.aclose()

    # 3. Stop during goal completion publishes exactly one terminal event
    loop3 = _make_full_loop(tmp_path / "stop_complete")
    loop3.settings_store.update(max_tool_iterations=1)
    key = "websocket:goal-completion"
    await loop3.sessions.state.get(key)
    await loop3.sessions.state.update_metadata(key, {
        GOAL_STATE_KEY: {"status": "active", "objective": "Verify the result."},
        "title": "Goal completion",
    })
    loop3.provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            id="complete", name="update_goal", arguments={"action": "complete", "recap": "Verified."},
        )]),
        LLMResponse(content="Verified."),
    ])
    publishing, release = asyncio.Event(), asyncio.Event()
    completed = []

    async def hold_completion(event):
        completed.append(event)
        publishing.set()
        await release.wait()

    loop3.bus.subscribe(hold_completion, TurnCompleted)
    stop = None
    try:
        await loop3._enqueue_session_message(InboundMessage(
            channel="websocket", sender_id="user", chat_id="goal-completion", content="Continue",
            metadata={"webui": True},
        ))
        await asyncio.wait_for(publishing.wait(), 5)
        worker, = loop3._active_tasks[key]
        stop = asyncio.create_task(loop3._cancel_active_tasks(key))
        async with asyncio.timeout(5):
            while not worker.cancelling():
                await asyncio.sleep(0)
        release.set()
        assert await asyncio.wait_for(stop, 5) == 1
        assert [event.outcome for event in completed] == ["completed"]
        outbound3 = []
        while not loop3.bus.outbound.empty():
            outbound3.append(loop3.bus.outbound.get_nowait())
        endings = [item.event for item in outbound3 if isinstance(item.event, TurnEndEvent)]
        assert len(endings) == 1 and endings[0].outcome == "completed"
        assert [item.event.status for item in outbound3 if isinstance(item.event, GoalStatusEvent)] == ["running", "idle"]
        saved3 = await loop3.sessions.state.read(key)
        assert saved3.metadata[GOAL_STATE_KEY]["status"] == "completed"
        assert saved3.messages[-1]["content"] == "Verified."
    finally:
        release.set()
        if stop is not None:
            await asyncio.gather(stop, return_exceptions=True)
        await loop3.aclose()


@pytest.mark.asyncio
async def test_stop_during_committed_goal_checkpoint_settles_queued_command(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    loop = _make_full_loop(tmp_path)
    loop.provider.aclose = AsyncMock()
    loop.consolidator.compact_idle_session = AsyncMock()
    loop.settings_store.update(max_tool_iterations=1)
    gate = asyncio.Semaphore(1)
    loop._concurrency_gate = gate
    session = loop.sessions.get_or_create("websocket:committed-checkpoint")
    session.metadata[GOAL_STATE_KEY] = {"status": "active", "objective": "Finish the goal."}
    loop.sessions.save(session)
    calls = 0
    model_progress: asyncio.Queue[int] = asyncio.Queue()

    async def respond(*args, **kwargs):
        nonlocal calls
        calls += 1
        model_progress.put_nowait(calls)
        if calls == 3:
            await loop._dispatch_inbound(InboundMessage(
                channel="websocket", sender_id="user", chat_id="committed-checkpoint",
                content="/compact", metadata={"webui": True, "message_id": "queued-compact"},
            ))
        if calls <= 3:
            return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                id=f"list-{calls}", name="list_dir", arguments={"path": "."},
            )])
        if calls == 4:
            assert "list-1" in str(kwargs["messages"]) and "list-3" in str(kwargs["messages"])
            return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                id="block", name="update_goal", arguments={"action": "block", "recap": "Waiting for user input."},
            )])
        assert calls == 5
        return LLMResponse(content="handled later")

    loop.provider.chat_stream_with_retry = AsyncMock(side_effect=respond)
    loop.runner.run = AsyncMock(wraps=loop.runner.run)
    committed, release = threading.Event(), threading.Event()
    checkpoint_ready = asyncio.Event()
    event_loop = asyncio.get_running_loop()
    publish = loop.sessions.state._publish

    def hold_after_commit(saved, *args, **kwargs):
        checkpoint = saved.metadata.get(RUNTIME_CHECKPOINT_KEY, {})
        if checkpoint.get("phase") == "tools_completed" and calls == 3 and not committed.is_set():
            committed.set()
            event_loop.call_soon_threadsafe(checkpoint_ready.set)
            if not release.wait(5):
                raise TimeoutError("test did not release the committed save")
        return publish(saved, *args, **kwargs)

    monkeypatch.setattr(loop.sessions.state, "_publish", hold_after_commit)
    msg = InboundMessage(
        channel="websocket", sender_id="user", chat_id="committed-checkpoint", content="Continue",
        metadata={"webui": True, "message_id": "goal-input"},
    )
    completed = []
    statuses = []
    loop.bus.subscribe(completed.append, TurnCompleted)
    loop.bus.subscribe(statuses.append, TurnRunStatusChanged)
    stop_acknowledged = asyncio.Event()
    publish_outbound = loop.bus.publish_outbound

    async def observe_stop_reply(message):
        await publish_outbound(message)
        if message.metadata.get("message_id") == "stop-attempt" and message_text(message) == "Stopped.":
            stop_acknowledged.set()

    monkeypatch.setattr(loop.bus, "publish_outbound", observe_stop_reply)
    bus_task = asyncio.create_task(loop.run())
    try:
        await loop.bus.publish_inbound(msg)
        for expected_call in (1, 2, 3):
            assert await asyncio.wait_for(model_progress.get(), 5) == expected_call
        await asyncio.wait_for(checkpoint_ready.wait(), 5)
        assert committed.is_set()
        worker, = loop._active_tasks[msg.session_key]
        assert gate.locked()
        assert loop._pending_queues[msg.session_key].qsize() == 1
        stop_msg = InboundMessage(
            channel="websocket", sender_id="user", chat_id=msg.chat_id, content="/stop",
            metadata={"message_id": "stop-attempt"},
        )
        await loop.bus.publish_inbound(stop_msg)
        async with asyncio.timeout(5):
            while not worker.cancelling():
                await asyncio.sleep(0)
        release.set()
        await asyncio.wait_for(stop_acknowledged.wait(), 5)
        assert not bus_task.done(), "Stop terminated the inbound loop"
        assert not gate.locked()
        saved = await loop.sessions.state.read(msg.session_key)
        assert saved.metadata[GOAL_STATE_KEY]["status"] == "active"
        assert RUNTIME_CHECKPOINT_KEY not in saved.metadata
        assert [row["tool_call_id"] for row in saved.messages if row["role"] == "tool"] == [
            "list-1", "list-2", "list-3",
        ]
        assert msg.session_key not in loop._pending_queues
        assert not loop._active_tasks.get(msg.session_key)
        assert calls == 3
        loop.runner.run.assert_awaited_once()
        assert [(event.context.metadata.get("message_id"), event.outcome) for event in completed
                if event.context.metadata.get("message_id") in {"goal-input", "queued-compact"}] == [
            ("goal-input", "cancelled"), ("queued-compact", "completed"),
        ]
        assert [(event.context.metadata.get("message_id"), event.status) for event in statuses] == [
            ("goal-input", "running"), ("goal-input", "idle"),
        ]
        loop.consolidator.compact_idle_session.assert_not_awaited()

        outbound = []
        while loop.bus.outbound_size:
            outbound.append(await loop.bus.consume_outbound())
        stop_responses = [message_text(item) for item in outbound if message_text(item) == "Stopped."]
        assert stop_responses == ["Stopped."]
        endings = [item.event for item in outbound if isinstance(item.event, TurnEndEvent)]
        cancelled = [event for event in endings if event.outcome == "cancelled"]
        assert len(cancelled) == 1 and cancelled[0].goal_state["status"] == "active"
        assert [item.event.status for item in outbound if isinstance(item.event, GoalStatusEvent)] == [
            "running", "idle",
        ]

        followup = InboundMessage(
            channel="websocket", sender_id="user", chat_id=msg.chat_id, content="Independent input",
            metadata={"webui": True, "message_id": "independent-input"},
        )
        await loop.bus.publish_inbound(followup)
        async with asyncio.timeout(5):
            while msg.session_key in loop._pending_queues or not any(
                event.context.metadata.get("message_id") == "independent-input"
                for event in completed
            ):
                await asyncio.sleep(0)
        assert calls == 5 and loop.runner.run.await_count == 2
        assert msg.session_key not in loop._pending_queues
        saved = await loop.sessions.state.read(msg.session_key)
        assert saved.metadata[GOAL_STATE_KEY]["status"] == "blocked"
        assert [event.outcome for event in completed
                if event.context.metadata.get("message_id") == "independent-input"] == ["completed"]
        followup_outbound = []
        while loop.bus.outbound_size:
            followup_outbound.append(await loop.bus.consume_outbound())
        assert any(item.content == "handled later" for item in followup_outbound)
        loop.consolidator.compact_idle_session.assert_not_awaited()
    finally:
        release.set()
        loop.stop()
        await asyncio.wait_for(asyncio.gather(bus_task, return_exceptions=True), 5)
        await loop.aclose()


@pytest.mark.asyncio
async def test_explicit_skill_expansion_aligned_across_user_resumed_system_and_continuation_turns(
    tmp_path: Path,
) -> None:
    skill_dir = tmp_path / "skills" / "review"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: review\ndescription: Review changes.\n---\n\n"
        "# Review workflow\n\nFollow the unique review checklist.",
        encoding="utf-8",
    )
    loop = _make_full_loop(tmp_path)
    loop.provider.can_resume_conversation_state.return_value = True
    captured_requests: list[tuple[list[dict], ProviderConversationState | None]] = []

    async def capture_provider(*, messages, provider_context=None, **_kwargs):
        state = provider_context.conversation_state if provider_context is not None else None
        captured_requests.append((messages, state))
        return LLMResponse(content="ok", provider_state=_provider_state())

    loop.provider.chat_stream_with_retry = AsyncMock(side_effect=capture_provider)
    try:
        # 1. Resumed user turn expands explicit $skill once in both transcript and provider_state
        session = await loop.sessions.state.get_replay("websocket:chat-skill")
        session.provider_state = _provider_state()
        await loop.sessions.state.finish_turn(session)

        await loop._process_message(
            InboundMessage("websocket", "user", "chat-skill", "Run $review on this diff")
        )
        user_messages, user_state = captured_requests[-1]
        assert user_state is not None and len(user_state.pending_messages) == 1
        for content in (user_messages[-1]["content"], user_state.pending_messages[0]["content"]):
            assert content.count("### Skill: review") == 1
            assert "Follow the unique review checklist." in content

        # 2. System/subagent turn mentioning $skill never injects user-turn skill instructions
        await save_completed_subagent(loop, "sub-skill", "websocket:chat-skill")
        await loop._process_message(
            InboundMessage(
                channel="system",
                sender_id="subagent",
                chat_id="websocket:chat-skill",
                content="Subagent inspected $review variable in script.",
                session_key_override="websocket:chat-skill",
                require_existing_session=True,
                metadata={"subagent_task_id": "sub-skill"},
            )
        )
        sys_messages, sys_state = captured_requests[-1]
        assert sys_state is not None and len(sys_state.pending_messages) == 1
        assert "[Active Skills" not in sys_messages[-1]["content"]
        assert "[Active Skills" not in sys_state.pending_messages[0]["content"]

        # 3. Internal continuation turn mentioning $skill never injects skill instructions
        await loop._process_message(
            InboundMessage(
                channel="websocket",
                sender_id="user",
                chat_id="chat-skill",
                content="Continue checking $review state.",
                metadata={INTERNAL_CONTINUATION_META: True},
            )
        )
        cont_messages, cont_state = captured_requests[-1]
        assert cont_state is not None and len(cont_state.pending_messages) == 1
        assert "[Active Skills" not in cont_messages[-1]["content"]
        assert "[Active Skills" not in cont_state.pending_messages[0]["content"]
    finally:
        await loop.aclose()
