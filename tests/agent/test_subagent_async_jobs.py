from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from agent.session_helpers import make_agent_loop, stop_loop
from nanobot.agent.subagent import SubagentControlError, SubagentRecord
from nanobot.agent.tools.ask_user import AskUserTool, QuestionResult
from nanobot.agent.tools.base import Tool
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.command.results import message_text
from nanobot.command.router import CommandContext
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.session.manager import Session, SessionPolicy
from nanobot.session.recovery import PENDING_USER_TURN_KEY, RUNTIME_CHECKPOINT_KEY
from nanobot.webui.metadata import WEBUI_TURN_METADATA_KEY


class _ScriptedProvider(LLMProvider):
    def __init__(self, handler: Any) -> None:
        super().__init__(api_key=None, api_base=None, provider_name="test")
        self._handler = handler
        self.calls: list[dict[str, Any]] = []

    def get_default_model(self) -> str:
        return "test-model"

    async def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        tool_choice: str | dict[str, Any] | None = None,
    ) -> LLMResponse:
        call = {
            "messages": messages,
            "tools": tools,
            "model": model,
            "temperature": temperature,
        }
        self.calls.append(call)
        result = self._handler(call)
        if asyncio.iscoroutine(result):
            return await result
        return result


class _EchoTool(Tool):
    _plugin_discoverable = False

    def __init__(self) -> None:
        self.calls: list[str] = []

    @property
    def name(self) -> str:
        return "probe_tool"

    @property
    def description(self) -> str:
        return "Test probe tool."

    @property
    def parameters(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {"tag": {"type": "string"}},
            "required": ["tag"],
        }

    async def execute(self, **kwargs: Any) -> str:
        tag = str(kwargs["tag"])
        self.calls.append(tag)
        return f"probe-result:{tag}"


def _tool_names_from_call(call: dict[str, Any]) -> set[str]:
    names: set[str] = set()
    for schema in call.get("tools") or []:
        fn = schema.get("function") if isinstance(schema, dict) else None
        if isinstance(fn, dict) and isinstance(fn.get("name"), str):
            names.add(fn["name"])
    return names


async def _wait_for_task(
    loop: Any,
    parent_key: str,
    task_id: str,
    predicate: Any,
    *,
    timeout: float = 5.0,
) -> SubagentRecord:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        tasks = await loop.subagents.alist_for_parent(parent_key)
        match = next((t for t in tasks if t["task_id"] == task_id), None)
        if match is not None and predicate(match):
            return match
        await asyncio.sleep(0.01)
    tasks = await loop.subagents.alist_for_parent(parent_key)
    raise AssertionError(f"Timed out waiting for task {task_id}; current tasks={tasks!r}")


@pytest.mark.asyncio
async def test_ask_user_tool_validation_and_scoping(tmp_path: Path) -> None:
    tool = AskUserTool()
    valid = await tool.execute(
        context="Checked 3 options under $400.",
        question="Should we allow up to $350?",
        options=["Yes, up to $350", "Keep $300 cap"],
    )
    assert isinstance(valid, QuestionResult)
    assert valid.question.context == "Checked 3 options under $400."
    assert valid.question.question == "Should we allow up to $350?"
    assert valid.question.options == ("Yes, up to $350", "Keep $300 cap")

    # Rejects invalid options (multiline, duplicates, >4, empty context)
    assert (await tool.execute(context="", question="Q?")).startswith("Provide")
    assert (await tool.execute(context="C", question="Q?", options=["a\nb"])).startswith("Each option")
    assert (await tool.execute(context="C", question="Q?", options=["same", "same"])).startswith("Options")
    assert (
        await tool.execute(context="C", question="Q?", options=["1", "2", "3", "4", "5"])
    ).startswith("Provide")

    # Verify scoping: never global, never foreground, never promoted, ONLY unpromoted background subagent
    seen_tools: dict[str, set[str]] = {}

    def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "[Subagent" in last_user:
            return LLMResponse(content="ok")
        if "Background check ask_user" in last_user:
            seen_tools["subagent"] = _tool_names_from_call(call)
            return LLMResponse(content="Subagent reply")
        if "Promoted followup" in last_user:
            seen_tools["promoted"] = _tool_names_from_call(call)
            return LLMResponse(content="Promoted reply")
        if "Blocking wait task" in last_user:
            seen_tools["wait_true"] = _tool_names_from_call(call)
            return LLMResponse(content="Wait reply")
        if "Foreground hello" in last_user:
            seen_tools["foreground"] = _tool_names_from_call(call)
            return LLMResponse(content="Foreground reply")
        return LLMResponse(content="ok")

    bus = MessageBus()
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    assert not loop.tools.has("ask_user")

    parent_key = "websocket:scope-parent"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    worker = asyncio.create_task(loop.run())
    try:
        await loop.process_direct("Foreground hello", session_key=parent_key, channel="websocket", chat_id="scope-parent")
        assert "ask_user" not in seen_tools["foreground"]

        await loop.subagents.create("Blocking wait task", parent_key=parent_key, wait=True)
        assert "ask_user" not in seen_tools["wait_true"]

        record = await loop.subagents.spawn_from_parent(parent_key, "Background check ask_user")
        await _wait_for_task(loop, parent_key, record["task_id"], lambda t: t["state"] == "done")
        assert "ask_user" in seen_tools["subagent"]

        promoted_key, _ = await loop.subagents.promote(record["task_id"], parent_key)
        await loop.process_direct(
            "Promoted followup",
            session_key=promoted_key,
            channel="websocket",
            chat_id=promoted_key.split(":", 1)[1],
        )
        assert "ask_user" not in seen_tools["promoted"]
    finally:
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_ask_user_releases_single_slot_and_resumes_on_answer(tmp_path: Path) -> None:
    bus = MessageBus()
    parent_llm_wakeups = 0
    resumed_prompts: list[str] = []

    def handle(call: dict[str, Any]) -> LLMResponse:
        nonlocal parent_llm_wakeups
        user_msgs = [str(m.get("content", "")) for m in call["messages"] if m.get("role") == "user"]
        last_user = user_msgs[-1] if user_msgs else ""
        if "[Subagent" in last_user:
            parent_llm_wakeups += 1
            return LLMResponse(content="Parent saw final result.")
        if "[User answer to your ask_user question]" in last_user:
            resumed_prompts.append(last_user)
            return LLMResponse(content="Booked with expanded $350 cap.")
        if "Compare flight prices" in last_user:
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(
                        id="call_ask_1",
                        name="ask_user",
                        arguments={
                            "context": "Checked 4 airlines; lowest direct flight is $329, above the $300 cap.",
                            "question": "Should I raise the budget to $350 or include layovers?",
                            "options": ["Raise cap to $350", "Include layovers"],
                        },
                    )
                ],
            )
        if "Run second independent job" in last_user:
            return LLMResponse(content="Second job completed.")
        return LLMResponse(content="ok")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    loop.subagents.max_concurrent_subagents = 1
    loop.subagents._run_slots = asyncio.Semaphore(1)

    parent_key = "websocket:slot-parent"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    worker = asyncio.create_task(loop.run())
    try:
        task1 = await loop.subagents.spawn_from_parent(parent_key, "Compare flight prices")
        waiting = await _wait_for_task(loop, parent_key, task1["task_id"], lambda t: t["state"] == "waiting_input")
        assert waiting["stop_reason"] == "ask_user"
        assert waiting["pending_question"] is not None
        pq = waiting["pending_question"]
        assert pq["context"].startswith("Checked 4 airlines")
        assert pq["options"] == ["Raise cap to $350", "Include layovers"]
        assert waiting["completed_at"] is None

        # ZERO redundant parent LLM turn on ask_user!
        await asyncio.sleep(0.05)
        assert parent_llm_wakeups == 0

        # Child session has closed tool_use/tool_result pair + rendered final assistant message
        child_session = await loop.sessions.state.read_replay(task1["session_key"])
        assert child_session is not None
        assert any(m.get("role") == "tool" and m.get("tool_call_id") == "call_ask_1" for m in child_session.messages)
        assert child_session.messages[-1]["role"] == "assistant"
        assert "Should I raise the budget" in str(child_session.messages[-1]["content"])

        # With max_concurrent_subagents == 1, task2 MUST still run and finish while task1 waits!
        task2 = await loop.subagents.spawn_from_parent(parent_key, "Run second independent job")
        done2 = await _wait_for_task(loop, parent_key, task2["task_id"], lambda t: t["state"] == "done")
        assert done2["result"] == "Second job completed."

        # Record child generation before answering to verify SAME child session is reused
        before_header = await loop.sessions.state.read_header(task1["session_key"])
        assert before_header is not None

        # Answer task1 -> resumes on same session with policy boundary line
        resumed = await loop.subagents.answer(
            task1["task_id"],
            parent_key,
            question_id=pq["id"],
            reply="Raise cap to $350",
        )
        assert resumed["state"] == "queued"
        assert resumed["pending_question"] is None
        assert resumed["revision"] > waiting["revision"]

        done1 = await _wait_for_task(loop, parent_key, task1["task_id"], lambda t: t["state"] == "done")
        assert done1["result"] == "Booked with expanded $350 cap."

        after_header = await loop.sessions.state.read_header(task1["session_key"])
        assert after_header is not None
        assert after_header.generation == before_header.generation

        assert len(resumed_prompts) == 1
        assert "Raise cap to $350" in resumed_prompts[0]
        assert "does NOT grant new destructive" in resumed_prompts[0]
    finally:
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_ask_user_non_webui_channel_emits_direct_notification_without_parent_llm(
    tmp_path: Path,
) -> None:
    bus = MessageBus()
    parent_llm_calls = 0

    def handle(call: dict[str, Any]) -> LLMResponse:
        nonlocal parent_llm_calls
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "[Subagent" in last_user:
            parent_llm_calls += 1
            return LLMResponse(content="unexpected parent wakeup")
        return LLMResponse(
            content=None,
            tool_calls=[
                ToolCallRequest(
                    id="ask_tg",
                    name="ask_user",
                    arguments={
                        "context": "Found 2 matching branches: main and release.",
                        "question": "Which branch should I audit?",
                        "options": ["main", "release"],
                    },
                )
            ],
        )

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "telegram:chat-77"
    await loop.sessions.state.get_header(parent_key)

    worker = asyncio.create_task(loop.run())
    try:
        task = await loop.subagents.spawn_from_parent(parent_key, "Audit branch")
        await _wait_for_task(loop, parent_key, task["task_id"], lambda t: t["state"] == "waiting_input")
        await asyncio.sleep(0.05)
        assert parent_llm_calls == 0

        outbound: list[OutboundMessage] = []
        while not bus.outbound.empty():
            outbound.append(bus.outbound.get_nowait())
        notices = [m for m in outbound if m.channel == "telegram" and m.chat_id == "chat-77"]
        assert len(notices) == 1
        assert "Found 2 matching branches" in notices[0].content
        assert "Which branch should I audit?" in notices[0].content
        assert "#1 main" in notices[0].content
        assert "/answer" in notices[0].content
    finally:
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_waiting_input_survives_gateway_restart_and_remains_answerable(tmp_path: Path) -> None:
    def handle_before_restart(call: dict[str, Any]) -> LLMResponse:
        return LLMResponse(
            content=None,
            tool_calls=[
                ToolCallRequest(
                    id="ask_restart",
                    name="ask_user",
                    arguments={
                        "context": "Drafted migration plan for 3 tables.",
                        "question": "Keep legacy column names?",
                        "options": ["Keep legacy names", "Rename cleanly"],
                    },
                )
            ],
        )

    bus1 = MessageBus()
    loop1 = make_agent_loop(workspace=tmp_path, bus=bus1, provider=_ScriptedProvider(handle_before_restart))
    parent_key = "websocket:restart-parent"
    await loop1.sessions.state.get_header(parent_key)
    await loop1.sessions.state.update_metadata(parent_key, {"webui": True})

    # Seed an active "running" child directly to ensure restart marks running -> interrupted
    await loop1.sessions.state.create_child(
        parent_key,
        "websocket:running-task",
        metadata={
            "session_type": "subagent",
            "webui": True,
            "subagent_task": {
                "task_id": "running-task",
                "task_description": "Interrupted job",
                "state": "running",
                "revision": 2,
                "created_at": 100.0,
            },
        },
        policy=SessionPolicy(),
    )

    worker1 = asyncio.create_task(loop1.run())
    try:
        task = await loop1.subagents.spawn_from_parent(parent_key, "Plan migration")
        waiting = await _wait_for_task(loop1, parent_key, task["task_id"], lambda t: t["state"] == "waiting_input")
        assert waiting["pending_question"] is not None
        question_id = waiting["pending_question"]["id"]
    finally:
        await stop_loop(loop1, worker1, timeout=5.0)

    # Simulate gateway restart: fresh AgentLoop on same workspace/SQLite store
    def handle_after_restart(call: dict[str, Any]) -> LLMResponse:
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "[User answer to your ask_user question]" in last_user:
            return LLMResponse(content="Migration plan finalized with renamed columns.")
        return LLMResponse(content="Parent ack.")

    bus2 = MessageBus()
    loop2 = make_agent_loop(workspace=tmp_path, bus=bus2, provider=_ScriptedProvider(handle_after_restart))
    await loop2.subagents.recover_interrupted()

    running_after = await loop2.subagents.aget("running-task", parent_key)
    assert running_after["state"] == "interrupted"

    waiting_after = await loop2.subagents.aget(task["task_id"], parent_key)
    assert waiting_after["state"] == "waiting_input"
    assert waiting_after["pending_question"] is not None
    assert waiting_after["pending_question"]["id"] == question_id

    worker2 = asyncio.create_task(loop2.run())
    try:
        resumed = await loop2.subagents.answer(
            task["task_id"],
            parent_key,
            question_id=question_id,
            reply="Rename cleanly",
        )
        assert resumed["state"] == "queued"
        done = await _wait_for_task(loop2, parent_key, task["task_id"], lambda t: t["state"] == "done")
        assert done["result"] == "Migration plan finalized with renamed columns."
    finally:
        await stop_loop(loop2, worker2, timeout=5.0)


@pytest.mark.asyncio
async def test_answer_validation_conflicts_promote_and_cancel_while_waiting(tmp_path: Path) -> None:
    def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "[Subagent" in last_user:
            return LLMResponse(content="Parent ack.")
        if "[User answer to your ask_user question]" in last_user:
            return LLMResponse(content="Done after answer.")
        return LLMResponse(
            content=None,
            tool_calls=[
                ToolCallRequest(
                    id="ask_conflict",
                    name="ask_user",
                    arguments={
                        "context": "Prepared 2 candidate schemas.",
                        "question": "Pick one.",
                        "options": ["Schema A", "Schema B"],
                    },
                )
            ],
        )

    bus = MessageBus()
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "websocket:conflict-parent"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    worker = asyncio.create_task(loop.run())
    try:
        # 1. Stale & duplicate question_id -> 409; missing task / wrong owner -> 404
        t1 = await loop.subagents.spawn_from_parent(parent_key, "Task 1")
        w1 = await _wait_for_task(loop, parent_key, t1["task_id"], lambda t: t["state"] == "waiting_input")
        assert w1["pending_question"] is not None
        qid1 = w1["pending_question"]["id"]

        with pytest.raises(SubagentControlError) as exc_stale:
            await loop.subagents.answer(t1["task_id"], parent_key, question_id="wrong-id", reply="Schema A")
        assert exc_stale.value.status_code == 409

        with pytest.raises(SubagentControlError) as exc_owner:
            await loop.subagents.answer(t1["task_id"], "websocket:other", question_id=qid1, reply="Schema A")
        assert exc_owner.value.status_code == 404

        with pytest.raises(SubagentControlError) as exc_missing:
            await loop.subagents.answer("no-such-task", parent_key, question_id=qid1, reply="Schema A")
        assert exc_missing.value.status_code == 404

        # Concurrent duplicate answers: exactly one succeeds, one raises 409
        r1, r2 = await asyncio.gather(
            loop.subagents.answer(t1["task_id"], parent_key, question_id=qid1, reply="Schema A"),
            loop.subagents.answer(t1["task_id"], parent_key, question_id=qid1, reply="Schema B"),
            return_exceptions=True,
        )
        outcomes = [r1, r2]
        successes = [o for o in outcomes if isinstance(o, dict)]
        failures = [o for o in outcomes if isinstance(o, SubagentControlError)]
        assert len(successes) == 1
        assert len(failures) == 1
        assert failures[0].status_code == 409
        await _wait_for_task(loop, parent_key, t1["task_id"], lambda t: t["state"] == "done")

        # 2. Promote while waiting_input clears pending_question cleanly
        t2 = await loop.subagents.spawn_from_parent(parent_key, "Task 2")
        w2 = await _wait_for_task(loop, parent_key, t2["task_id"], lambda t: t["state"] == "waiting_input")
        assert w2["pending_question"] is not None
        qid2 = w2["pending_question"]["id"]

        _, promoted = await loop.subagents.promote(t2["task_id"], parent_key)
        assert promoted["promoted"] is True
        assert promoted["pending_question"] is None
        assert promoted["state"] == "done"

        with pytest.raises(SubagentControlError) as exc_promoted:
            await loop.subagents.answer(t2["task_id"], parent_key, question_id=qid2, reply="Schema A")
        assert exc_promoted.value.status_code == 409

        # 3. Cancel while waiting_input transitions to cancelled and clears pending_question
        t3 = await loop.subagents.spawn_from_parent(parent_key, "Task 3")
        w3 = await _wait_for_task(loop, parent_key, t3["task_id"], lambda t: t["state"] == "waiting_input")
        assert w3["pending_question"] is not None
        qid3 = w3["pending_question"]["id"]

        cancelled = await loop.subagents.cancel(t3["task_id"], parent_key)
        assert cancelled["state"] == "cancelled"
        assert cancelled["pending_question"] is None

        with pytest.raises(SubagentControlError) as exc_cancelled:
            await loop.subagents.answer(t3["task_id"], parent_key, question_id=qid3, reply="Schema A")
        assert exc_cancelled.value.status_code == 409
    finally:
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_spawn_from_parent_passes_bounded_context_without_tool_dumps(tmp_path: Path) -> None:
    captured_child_prompts: list[str] = []

    def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "[Subagent" in last_user:
            return LLMResponse(content="Parent ok.")
        if "Refactor auth module" in last_user:
            captured_child_prompts.append(last_user)
            return LLMResponse(content="Refactored.")
        return LLMResponse(content="Parent ok.")

    bus = MessageBus()
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "websocket:ctx-parent"
    parent = Session(
        key=parent_key,
        metadata={
            "webui": True,
            "_last_summary": {"text": "Earlier we decided to migrate from cookie auth to JWT."},
        },
        messages=[
            {"role": "user", "content": "Inspect login flow"},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [{"id": "tc1", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}],
            },
            {"role": "tool", "tool_call_id": "tc1", "name": "read_file", "content": "HUGE_TOOL_DUMP_" + ("X" * 10_000)},
            {
                "role": "user",
                "content": "[Subagent 'Old Job' done]\nInternal hidden wakeup",
                "_hidden_history": {"kind": "subagent_result", "subagent_task_id": "old-1"},
            },
            {"role": "assistant", "content": "Found token expiry set to 15 minutes in auth.py."},
        ],
    )
    loop.sessions.save(parent)

    # Also verify temporary (non-persistent) session cannot spawn_from_parent
    await loop.sessions.state.register_transient("websocket:temp-chat")
    with pytest.raises(SubagentControlError) as exc_temp:
        await loop.subagents.spawn_from_parent("websocket:temp-chat", "Should fail")
    assert exc_temp.value.status_code == 409

    worker = asyncio.create_task(loop.run())
    try:
        record = await loop.subagents.spawn_from_parent(parent_key, "Refactor auth module")
        assert record["task_description"] == "Refactor auth module"
        assert record["title"] == "Refactor auth module"

        await _wait_for_task(loop, parent_key, record["task_id"], lambda t: t["state"] == "done")
        assert len(captured_child_prompts) == 1
        prompt = captured_child_prompts[0]
        assert "[Parent conversation context (reference only; execute only the assigned task below)]" in prompt
        assert "migrate from cookie auth to JWT" in prompt
        assert "token expiry set to 15 minutes" in prompt
        assert "HUGE_TOOL_DUMP_" not in prompt
        assert "Internal hidden wakeup" not in prompt
        assert len(prompt) < 4600
    finally:
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_background_active_turn_preserves_tool_rounds_unlocks_parent_and_keeps_siblings(
    tmp_path: Path,
) -> None:
    bus = MessageBus()
    probe_tool = _EchoTool()
    sibling_started = asyncio.Event()
    sibling_release = asyncio.Event()
    fg_round2_entered = asyncio.Event()
    fg_round2_gate = asyncio.Event()
    adopted_messages_seen: list[list[dict[str, Any]]] = []
    fg_round = 0

    async def handle(call: dict[str, Any]) -> LLMResponse:
        nonlocal fg_round
        messages = call["messages"]
        all_user_text = "\n".join(str(m.get("content", "")) for m in messages if m.get("role") == "user")
        last_user = str(next((m["content"] for m in reversed(messages) if m.get("role") == "user"), ""))

        if "[Foreground turn moved to background." in last_user:
            adopted_messages_seen.append(list(messages))
            return LLMResponse(content="Continued from probe-result:step1 and finished.")

        if "Quick next foreground question" in last_user:
            # Verify parent history does NOT re-ask the backgrounded prompt
            return LLMResponse(content="Quick foreground answer.")

        if "Deep multi-step audit" in all_user_text and "[Subagent" not in last_user:
            fg_round += 1
            if fg_round == 1:
                return LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(id="call_probe_1", name="probe_tool", arguments={"tag": "step1"})],
                )
            fg_round2_entered.set()
            await fg_round2_gate.wait()
            return LLMResponse(content="Should not finish in foreground.")

        if "Sibling watch job" in all_user_text and "[Subagent" not in last_user:
            sibling_started.set()
            await sibling_release.wait()
            return LLMResponse(content="Sibling stayed alive and finished.")

        return LLMResponse(content="Parent saw completion.")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    loop.tools.register(probe_tool)
    parent_key = "websocket:bg-turn-parent"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    # No active foreground turn -> 409
    with pytest.raises(SubagentControlError) as exc_none:
        await loop.background_active_turn(parent_key)
    assert exc_none.value.status_code == 409

    worker = asyncio.create_task(loop.run())
    try:
        # Start a sibling background subagent first
        sibling = await loop.subagents.spawn_from_parent(parent_key, "Sibling watch job")
        await asyncio.wait_for(sibling_started.wait(), timeout=5.0)

        # Start foreground turn on parent_key via inbound bus
        await bus.publish_inbound(InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="bg-turn-parent",
            content="Deep multi-step audit",
            metadata={"webui": True, WEBUI_TURN_METADATA_KEY: "turn-fg-1"},
        ))
        await asyncio.wait_for(fg_round2_entered.wait(), timeout=5.0)
        assert probe_tool.calls == ["step1"]

        # Wrong turn_id rejected with 409
        with pytest.raises(SubagentControlError) as exc_mismatch:
            await loop.background_active_turn(parent_key, turn_id="turn-other")
        assert exc_mismatch.value.status_code == 409

        # Background the active foreground turn!
        adopted = await loop.background_active_turn(parent_key, turn_id="turn-fg-1")
        assert adopted["task_description"] == "Deep multi-step audit"

        # 1. Parent session is cleanly finalized (no pending_user_turn, no runtime_checkpoint, valid alternation)
        parent_after = await loop.sessions.state.read_replay(parent_key)
        assert parent_after is not None
        assert PENDING_USER_TURN_KEY not in parent_after.metadata
        assert RUNTIME_CHECKPOINT_KEY not in parent_after.metadata
        assert parent_after.messages[-2]["role"] == "user"
        assert parent_after.messages[-1]["role"] == "assistant"
        assert parent_after.messages[-1].get("subagent_task_id") == adopted["task_id"]

        # 2. Parent is immediately unlocked for the next foreground prompt
        quick_reply = await loop.process_direct(
            "Quick next foreground question",
            session_key=parent_key,
            channel="websocket",
            chat_id="bg-turn-parent",
        )
        assert quick_reply is not None and "Quick foreground answer." in quick_reply.content

        # 3. Adopted child completes WITHOUT re-running probe_tool('step1')
        adopted_done = await _wait_for_task(loop, parent_key, adopted["task_id"], lambda t: t["state"] == "done")
        assert adopted_done["result"] == "Continued from probe-result:step1 and finished."
        assert probe_tool.calls == ["step1"]
        assert len(adopted_messages_seen) == 1
        assert any(
            m.get("role") == "tool" and "probe-result:step1" in str(m.get("content", ""))
            for m in adopted_messages_seen[0]
        )

        # 4. Sibling background subagent stayed alive throughout and completes when released!
        sibling_release.set()
        sibling_done = await _wait_for_task(loop, parent_key, sibling["task_id"], lambda t: t["state"] == "done")
        assert sibling_done["result"] == "Sibling stayed alive and finished."
    finally:
        sibling_release.set()
        fg_round2_gate.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_slash_commands_bg_and_answer_single_and_multi(tmp_path: Path) -> None:
    answers_received: list[str] = []

    def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "[Subagent" in last_user:
            return LLMResponse(content="Parent ok.")
        if "[User answer to your ask_user question]" in last_user:
            answers_received.append(last_user)
            return LLMResponse(content="Resumed and completed.")
        if "First question task" in last_user:
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(
                        id="ask_cmd_1",
                        name="ask_user",
                        arguments={
                            "context": "Checked cache backends.",
                            "question": "Which cache backend?",
                            "options": ["Redis", "SQLite"],
                        },
                    )
                ],
            )
        if "Second question task" in last_user:
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(
                        id="ask_cmd_2",
                        name="ask_user",
                        arguments={
                            "context": "Checked deploy targets.",
                            "question": "Which environment?",
                            "options": ["Staging", "Production"],
                        },
                    )
                ],
            )
        return LLMResponse(content="Parent ok.")

    bus = MessageBus()
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "cli:slash-test"
    await loop.sessions.state.get_header(parent_key)

    async def dispatch_cmd(raw: str) -> str:
        msg = InboundMessage(channel="cli", sender_id="user", chat_id="slash-test", content=raw)
        ctx = CommandContext(msg=msg, session=None, key=parent_key, raw=raw, loop=loop)
        out = await loop.commands.dispatch(ctx)
        assert isinstance(out, OutboundMessage)
        return message_text(out)

    worker = asyncio.create_task(loop.run())
    try:
        # /bg usage & /answer when none waiting
        assert "/bg <task>" in await dispatch_cmd("/bg")
        assert "No background tasks" in await dispatch_cmd("/answer")

        # /bg spawns task 1 -> single-question /answer shorthand #1
        bg_out = await dispatch_cmd("/bg First question task")
        assert "Started background task" in bg_out
        tasks1 = await loop.subagents.alist_for_parent(parent_key)
        assert len(tasks1) == 1
        t1_id = tasks1[0]["task_id"]
        await _wait_for_task(loop, parent_key, t1_id, lambda t: t["state"] == "waiting_input")

        list_out = await dispatch_cmd("/answer")
        assert "Which cache backend?" in list_out
        assert "#1 Redis" in list_out

        # Out-of-range option rejected cleanly
        bad_opt = await dispatch_cmd("/answer #9")
        assert "out of range" in bad_opt

        # Single waiting question accepts direct /answer #1 without task ID
        ans_out = await dispatch_cmd("/answer #1")
        assert "Sent answer" in ans_out
        await _wait_for_task(loop, parent_key, t1_id, lambda t: t["state"] == "done")
        assert any("Redis" in p for p in answers_received)

        # Multi-question disambiguation with task_id prefix
        await dispatch_cmd("/bg First question task")
        await dispatch_cmd("/bg Second question task")
        all_tasks = await loop.subagents.alist_for_parent(parent_key)
        waiting_ids = [t["task_id"] for t in all_tasks if t["task_id"] != t1_id]
        assert len(waiting_ids) == 2
        for tid in waiting_ids:
            await _wait_for_task(loop, parent_key, tid, lambda t: t["state"] == "waiting_input")

        # Multi-question without target prefix prompts for prefix
        multi_no_target = await dispatch_cmd("/answer #2")
        assert "Multiple tasks are waiting" in multi_no_target

        # Pick the second task by prefix and select #2 ("Production")
        waiting_records = [await loop.subagents.aget(tid, parent_key) for tid in waiting_ids]
        env_task = next(t for t in waiting_records if "Second question task" in t["task_description"])
        prefix = env_task["task_id"][:8]
        targeted_out = await dispatch_cmd(f"/answer {prefix} #2")
        assert "Sent answer" in targeted_out
        await _wait_for_task(loop, parent_key, env_task["task_id"], lambda t: t["state"] == "done")
        assert any("Production" in p for p in answers_received)
    finally:
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_ask_user_non_standalone_does_not_yield_and_multi_round_ask_user_works(
    tmp_path: Path,
) -> None:
    bus = MessageBus()
    probe = _EchoTool()
    step = 0

    def handle(call: dict[str, Any]) -> LLMResponse:
        nonlocal step
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "[Subagent" in last_user:
            return LLMResponse(content="Parent ack.")
        if "[User answer to your ask_user question]" in last_user:
            if "Use Python" in last_user:
                return LLMResponse(
                    content=None,
                    tool_calls=[
                        ToolCallRequest(
                            id="ask_round2",
                            name="ask_user",
                            arguments={
                                "context": "Selected Python runtime.",
                                "question": "Include async support?",
                                "options": ["Async", "Sync"],
                            },
                        )
                    ],
                )
            return LLMResponse(content="Completed multi-round Python async setup.")
        step += 1
        if step == 1:
            # Combined with another tool -> must NOT yield yet!
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(id="tc_probe", name="probe_tool", arguments={"tag": "check"}),
                    ToolCallRequest(
                        id="tc_ask_mixed",
                        name="ask_user",
                        arguments={
                            "context": "Checking language.",
                            "question": "Which language?",
                            "options": ["Use Python", "Use Go"],
                        },
                    ),
                ],
            )
        # Standalone follow-up call -> yields cleanly!
        return LLMResponse(
            content=None,
            tool_calls=[
                ToolCallRequest(
                    id="ask_round1",
                    name="ask_user",
                    arguments={
                        "context": "Checked repo layout via probe_tool.",
                        "question": "Which language?",
                        "options": ["Use Python", "Use Go"],
                    },
                )
            ],
        )

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    loop.tools.register(probe)
    parent_key = "websocket:multi-ask-parent"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    worker = asyncio.create_task(loop.run())
    try:
        task = await loop.subagents.spawn_from_parent(parent_key, "Scaffold service")
        w1 = await _wait_for_task(loop, parent_key, task["task_id"], lambda t: t["state"] == "waiting_input")
        assert probe.calls == ["check"]
        assert step == 2
        assert w1["pending_question"] is not None
        assert w1["pending_question"]["question"] == "Which language?"
        q1_id = w1["pending_question"]["id"]

        await loop.subagents.answer(task["task_id"], parent_key, question_id=q1_id, reply="Use Python")
        w2 = await _wait_for_task(
            loop,
            parent_key,
            task["task_id"],
            lambda t: t["state"] == "waiting_input"
            and t["pending_question"] is not None
            and t["pending_question"]["id"] != q1_id,
        )
        assert w2["pending_question"] is not None
        assert w2["pending_question"]["question"] == "Include async support?"
        q2_id = w2["pending_question"]["id"]

        # Stale q1_id must be rejected with 409
        with pytest.raises(SubagentControlError) as stale_exc:
            await loop.subagents.answer(task["task_id"], parent_key, question_id=q1_id, reply="Use Go")
        assert stale_exc.value.status_code == 409

        await loop.subagents.answer(task["task_id"], parent_key, question_id=q2_id, reply="Async")
        done = await _wait_for_task(loop, parent_key, task["task_id"], lambda t: t["state"] == "done")
        assert done["result"] == "Completed multi-round Python async setup."
    finally:
        await stop_loop(loop, worker, timeout=5.0)


class _SlowGateTool(Tool):
    def __init__(self, tool_name: str = "slow_gate") -> None:
        self._name = tool_name
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.cancelled = False
        self.completed = False
        self.calls: list[str] = []

    @property
    def name(self) -> str:
        return self._name

    @property
    def description(self) -> str:
        return "Async gate tool that stays in-flight until released."

    @property
    def parameters(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {"tag": {"type": "string"}},
            "required": ["tag"],
        }

    async def execute(self, **kwargs: Any) -> str:
        tag = str(kwargs["tag"])
        self.calls.append(tag)
        self.started.set()
        try:
            await self.release.wait()
        except asyncio.CancelledError:
            self.cancelled = True
            raise
        self.completed = True
        return f"slow-result:{tag}"


@pytest.mark.asyncio
async def test_four_part_ask_user_schema_legacy_compat_and_background_policy(tmp_path: Path) -> None:
    from nanobot.agent.subagent import SUBAGENT_RUN_META
    from nanobot.agent.tools.ask_user import DecisionOption, PendingQuestion
    from nanobot.agent.tools.context import RequestContext

    tool = AskUserTool()
    assert tool.parameters["required"] == ["situation", "background", "assessment"]

    # 1. Structured 4-part call
    structured_args = {
        "situation": "Found two deploy targets in repo.",
        "background": "staging.yaml and prod.yaml both define service api-v2.",
        "assessment": "Deploy to staging first? Staging is safer to verify migrations.",
        "options": [
            {"label": "Deploy staging", "tradeoff": "Zero prod risk, adds 2 min", "recommended": True},
            {"label": "Deploy prod", "tradeoff": "Immediate rollout, higher risk", "recommended": False},
        ],
    }
    assert tool.validate_params(structured_args) == []
    res = await tool.execute(**structured_args)
    assert isinstance(res, QuestionResult)
    payload = res.question.to_payload()
    assert payload["situation"] == "Found two deploy targets in repo."
    assert payload["background"] == "staging.yaml and prod.yaml both define service api-v2."
    assert payload["assessment"] == "Deploy to staging first? Staging is safer to verify migrations."
    assert payload["context"] == (
        "Found two deploy targets in repo. — staging.yaml and prod.yaml both define service api-v2."
    )
    assert payload["question"] == payload["assessment"]
    assert payload["options"] == ["Deploy staging", "Deploy prod"]
    assert payload["option_details"] == [
        {"label": "Deploy staging", "tradeoff": "Zero prod risk, adds 2 min", "recommended": True},
        {"label": "Deploy prod", "tradeoff": "Immediate rollout, higher risk", "recommended": False},
    ]
    round_trip = PendingQuestion.from_payload(payload)
    assert round_trip == res.question
    assert "(Recommended)" in round_trip.render()

    # 2. Legacy payload & legacy tool call compatibility
    legacy_payload = {
        "id": "legacy-q-1",
        "context": "Checked config files.",
        "question": "Which port should I bind?",
        "options": ["8080", "9090"],
        "asked_at": 1234.5,
    }
    parsed_legacy = PendingQuestion.from_payload(legacy_payload)
    assert parsed_legacy is not None
    assert parsed_legacy.id == "legacy-q-1"
    assert parsed_legacy.context == "Checked config files."
    assert parsed_legacy.question == "Which port should I bind?"
    assert parsed_legacy.options == ("8080", "9090")
    assert parsed_legacy.option_details == (DecisionOption(label="8080"), DecisionOption(label="9090"))

    legacy_args = {"context": "Checked repo.", "question": "Pick mode?", "options": ["Fast", "Safe"]}
    assert tool.validate_params(legacy_args) == []
    legacy_res = await tool.execute(**legacy_args)
    assert isinstance(legacy_res, QuestionResult)
    assert legacy_res.question.options == ("Fast", "Safe")

    # 3. Runtime context policy: None for foreground, ask_user_policy for unpromoted background subagent
    provider_fn = tool.runtime_context_provider()
    fg_block = await provider_fn(RequestContext(channel="websocket", chat_id="c1", session_key="websocket:c1"))
    assert fg_block is None
    bg_block = await provider_fn(
        RequestContext(
            channel="system",
            chat_id="websocket:child",
            session_key="websocket:child",
            metadata={SUBAGENT_RUN_META: "task-123"},
        )
    )
    assert bg_block is not None and bg_block.source == "ask_user_policy"
    assert "ask_user" in bg_block.content

    # 4. End-to-end: unpromoted subagent turn receives ask_user_policy and NO "or questions" conflict
    bus = MessageBus()
    captured_child_prompts: list[str] = []

    def handle(call: dict[str, Any]) -> LLMResponse:
        messages = call["messages"]
        last_user = str(next((m["content"] for m in reversed(messages) if m.get("role") == "user"), ""))
        if "[Subagent" in last_user:
            return LLMResponse(content="Parent ack")
        captured_child_prompts.append(last_user)
        return LLMResponse(content="Child done.")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "websocket:policy-parent"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})
    worker = asyncio.create_task(loop.run())
    try:
        task = await loop.subagents.spawn_from_parent(parent_key, "Audit deployment config")
        await _wait_for_task(loop, parent_key, task["task_id"], lambda t: t["state"] == "done")
        assert captured_child_prompts
        assert "Never finish a turn with a clarifying question in plain text" in captured_child_prompts[0]
        assert "or questions" not in captured_child_prompts[0]
    finally:
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_live_non_cancelling_detach_concurrent_completion_and_inplace_resolution(
    tmp_path: Path,
) -> None:
    from nanobot.session.goal_state import GOAL_STATE_KEY
    from nanobot.webui.channel_history import channel_message_record
    from nanobot.webui.transcript import _session_assistant_event, session_display_facts

    bus = MessageBus()
    tool_a = _SlowGateTool("slow_tool_a")
    tool_b = _SlowGateTool("slow_tool_b")
    parent_wakeups: list[str] = []
    turn_b_seen_context: list[str] = []
    turn_b_finished = asyncio.Event()
    long_answer_a = "Final deep analysis A: " + ("x" * 3500)

    async def handle(call: dict[str, Any]) -> LLMResponse:
        messages = call["messages"]
        last_user = str(next((m["content"] for m in reversed(messages) if m.get("role") == "user"), ""))
        tool_msgs = [str(m.get("content", "")) for m in messages if m.get("role") == "tool"]
        if "[Subagent" in last_user:
            parent_wakeups.append(last_user)
            return LLMResponse(content="Unexpected parent wakeup")

        if "Quick foreground B" in last_user:
            turn_b_seen_context.append(last_user)
            if not any("slow-result:b1" in t for t in tool_msgs):
                return LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(id="call_b1", name="slow_tool_b", arguments={"tag": "b1"})],
                )
            turn_b_finished.set()
            return LLMResponse(content="Foreground answer B.")

        if "Deep analysis A" in "\n".join(str(m.get("content", "")) for m in messages if m.get("role") == "user"):
            if not any("slow-result:a1" in t for t in tool_msgs):
                return LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(id="call_a1", name="slow_tool_a", arguments={"tag": "a1"})],
                )
            return LLMResponse(content=long_answer_a)

        return LLMResponse(content="Fallback")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    loop.tools.register(tool_a)
    loop.tools.register(tool_b)
    parent_key = "websocket:live-detach-parent"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    worker = asyncio.create_task(loop.run())
    try:
        # 1. Start Turn A (blocks inside slow_tool_a)
        await bus.publish_inbound(InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="live-detach-parent",
            content="Deep analysis A",
            metadata={"webui": True, WEBUI_TURN_METADATA_KEY: "turn-live-a"},
        ))
        await asyncio.wait_for(tool_a.started.wait(), timeout=5.0)

        # 2. Send Message B while Turn A is mid-tool -> triggers live non-cancelling detach!
        await bus.publish_inbound(InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="live-detach-parent",
            content="Quick foreground B",
            metadata={"webui": True, WEBUI_TURN_METADATA_KEY: "turn-live-b"},
        ))
        await asyncio.wait_for(tool_b.started.wait(), timeout=5.0)

        # Turn A's in-flight tool MUST NOT have been cancelled!
        assert tool_a.cancelled is False

        tasks = await loop.subagents.alist_for_parent(parent_key)
        assert len(tasks) == 1
        task_a = tasks[0]
        assert task_a["state"] == "running"
        assert task_a["delivery_mode"] == "inline_turn"
        assert task_a["origin_turn_id"] == "turn-live-a"

        # Turn B received active_subagents runtime context listing Turn A
        assert turn_b_seen_context
        assert task_a["task_id"] in turn_b_seen_context[0]

        # Placeholder exists in main_session, and backfill/channel_history SKIP it while in-flight!
        mid_session = await loop.sessions.state.read_replay(parent_key)
        assert mid_session is not None
        placeholder = next(
            (m for m in mid_session.messages if m.get("subagent_task_id") == task_a["task_id"]),
            None,
        )
        assert placeholder is not None
        assert placeholder.get("_in_flight_placeholder") is True
        assert _session_assistant_event(parent_key, placeholder) is None
        assert channel_message_record(parent_key, "live-detach-parent", mid_session.generation, 1, placeholder) is None
        assert not any(
            task_a["task_id"] in str(fact.content.get("text", ""))
            for fact in session_display_facts(mid_session)
        )

        # 3. Complete Turn A WHILE Turn B is still running (exercises concurrent _merge_turn_history!)
        tool_a.release.set()
        done_a = await _wait_for_task(loop, parent_key, task_a["task_id"], lambda t: t["state"] == "done")
        assert tool_a.completed is True
        assert tool_a.cancelled is False
        assert done_a["result"] == long_answer_a  # Preserves >2000 chars (up to 32_000)

        # Now finish Turn B -> must persist cleanly with ZERO SessionConflictError!
        tool_b.release.set()
        await asyncio.wait_for(turn_b_finished.wait(), timeout=5.0)
        for _ in range(100):
            final_session = await loop.sessions.state.read_replay(parent_key)
            if final_session is not None and any(
                "Foreground answer B." in str(m.get("content", "")) for m in final_session.messages
            ):
                break
            await asyncio.sleep(0.01)

        # ZERO parent LLM wakeups for inline_turn completion!
        await asyncio.sleep(0.05)
        assert parent_wakeups == []

        final_session = await loop.sessions.state.read_replay(parent_key)
        assert final_session is not None
        resolved_a = next(
            (m for m in final_session.messages if m.get("subagent_task_id") == task_a["task_id"]),
            None,
        )
        assert resolved_a is not None
        assert resolved_a["content"] == long_answer_a
        assert "_in_flight_placeholder" not in resolved_a
        assert "background_handoff_task_id" not in resolved_a

        # Backfill projects resolved answer WITHOUT background_handoff_task_id (per #38)
        projected_a = _session_assistant_event(parent_key, resolved_a)
        assert projected_a is not None
        assert projected_a["text"] == long_answer_a
        assert "background_handoff_task_id" not in projected_a

        # Verify in-place ordering: User A -> Answer A -> User B -> Answer B
        roles_and_snippets = [
            (m["role"], str(m.get("content", ""))[:24])
            for m in final_session.messages
            if m.get("role") in {"user", "assistant"} and not m.get("tool_calls")
        ]
        assert roles_and_snippets[0][0] == "user" and "Deep analysis A" in roles_and_snippets[0][1]
        assert roles_and_snippets[1] == ("assistant", "Final deep analysis A: x")
        assert roles_and_snippets[2][0] == "user" and "Quick foreground B" in roles_and_snippets[2][1]
        assert roles_and_snippets[3] == ("assistant", "Foreground answer B.")

        # 4. Active /goal session MUST NOT auto-detach
        goal_key = "websocket:goal-no-detach"
        await loop.sessions.state.get_header(goal_key)
        await loop.sessions.state.update_metadata(
            goal_key,
            {"webui": True, GOAL_STATE_KEY: {"status": "active", "objective": "Finish release"}},
        )
        assert await loop.detach_active_turn_to_background(goal_key) is None
    finally:
        tool_a.release.set()
        tool_b.release.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_live_detached_turn_ask_user_steer_answer_cancel_and_idle_zero_tokens(
    tmp_path: Path,
) -> None:
    from nanobot.agent.tools.context import RequestContext, request_context

    bus = MessageBus()
    gate1 = _SlowGateTool("gate_one")
    gate2 = _SlowGateTool("gate_two")
    seen_tools_after_detach: list[list[str]] = []
    seen_steers: list[str] = []
    answer_seen: list[str] = []
    fg_b_contexts: list[str] = []
    fg_b_done = asyncio.Event()
    fg_c_done = asyncio.Event()

    async def handle(call: dict[str, Any]) -> LLMResponse:
        messages = call["messages"]
        tools = [t["function"]["name"] for t in (call["tools"] or [])]
        last_user = str(next((m["content"] for m in reversed(messages) if m.get("role") == "user"), ""))
        all_user = "\n".join(str(m.get("content", "")) for m in messages if m.get("role") == "user")
        tool_msgs = [str(m.get("content", "")) for m in messages if m.get("role") == "tool"]

        if "User answer to your ask_user question" in last_user:
            answer_seen.append(last_user)
            return LLMResponse(content="Finished with staging after decision.")

        if "Steer and check B" in last_user:
            fg_b_contexts.append(last_user)
            fg_b_done.set()
            return LLMResponse(content="Ack B.")

        if "Unrelated D" in last_user:
            fg_c_done.set()
            return LLMResponse(content="Ack D.")

        if "Cancelable job C" in last_user:
            if not any("slow-result:c1" in t for t in tool_msgs):
                return LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(id="call_c1", name="gate_two", arguments={"tag": "c1"})],
                )
            return LLMResponse(content="Should have been cancelled.")

        if "Deploy service A" in all_user:
            if not any("slow-result:a1" in t for t in tool_msgs):
                return LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(id="call_a1", name="gate_one", arguments={"tag": "a1"})],
                )
            seen_tools_after_detach.append(tools)
            if "focus on staging" in all_user:
                seen_steers.append(all_user)
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(
                        id="ask_detached_1",
                        name="ask_user",
                        arguments={
                            "situation": "Multiple environments match deploy target.",
                            "background": "Found staging and prod manifests; user steered toward staging.",
                            "assessment": "Confirm deploying to staging?",
                            "options": [
                                {"label": "Use staging", "tradeoff": "Safe verification", "recommended": True},
                                {"label": "Use prod", "tradeoff": "Live traffic impact", "recommended": False},
                            ],
                        },
                    )
                ],
            )

        return LLMResponse(content="Fallback")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    loop.tools.register(gate1)
    loop.tools.register(gate2)
    parent_key = "websocket:inband-control-parent"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    subagent_tool = loop.tools.get("subagent")
    assert subagent_tool is not None
    rc_provider = subagent_tool.runtime_context_provider()
    assert rc_provider is not None

    # 0 tokens when idle!
    idle_block = await rc_provider(RequestContext(channel="websocket", chat_id="inband-control-parent", session_key=parent_key))
    assert idle_block is None

    worker = asyncio.create_task(loop.run())
    try:
        # 1. Start Turn A -> auto-detach with Message B
        await bus.publish_inbound(InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="inband-control-parent",
            content="Deploy service A",
            metadata={"webui": True, WEBUI_TURN_METADATA_KEY: "turn-a"},
        ))
        await asyncio.wait_for(gate1.started.wait(), timeout=5.0)

        await bus.publish_inbound(InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="inband-control-parent",
            content="Steer and check B",
            metadata={"webui": True, WEBUI_TURN_METADATA_KEY: "turn-b"},
        ))
        await asyncio.wait_for(fg_b_done.wait(), timeout=5.0)
        tasks = await loop.subagents.alist_for_parent(parent_key)
        task_a = tasks[0]
        prefix_a = task_a["task_id"][:8]
        assert fg_b_contexts and task_a["task_id"] in fg_b_contexts[0]

        # 2. Steer the live detached task via SubagentTool using unique prefix!
        parent_header = await loop.sessions.state.read_header(parent_key)
        assert parent_header is not None
        with request_context(RequestContext(
            channel="websocket",
            chat_id="inband-control-parent",
            session_key=parent_key,
            session_generation=parent_header.generation,
        )):
            steer_out = await subagent_tool.execute(
                action="steer", task_id=prefix_a, content="Please focus on staging only",
            )
        assert json.loads(steer_out)["status"] == "steered"

        # 3. Release gate1 -> live detached turn sees dynamically added ask_user + steer, calls 4-part ask_user!
        gate1.release.set()
        waiting = await _wait_for_task(loop, parent_key, task_a["task_id"], lambda t: t["state"] == "waiting_input")
        assert seen_tools_after_detach and "ask_user" in seen_tools_after_detach[0]
        assert seen_steers
        assert waiting["delivery_mode"] == "inline_turn"
        assert waiting["origin_turn_id"] == "turn-a"
        assert waiting["pending_question"] is not None
        assert waiting["pending_question"]["situation"] == "Multiple environments match deploy target."

        # Runtime context now includes waiting_input task details (situation, assessment, options, question_id)
        waiting_block = await rc_provider(
            RequestContext(channel="websocket", chat_id="inband-control-parent", session_key=parent_key)
        )
        assert waiting_block is not None and waiting_block.source == "active_subagents"
        assert waiting["pending_question"]["id"] in waiting_block.content
        assert "Use staging" in waiting_block.content

        # 4. Answer via SubagentTool WITHOUT task_id or question_id (single-waiting auto-target)!
        with request_context(RequestContext(
            channel="websocket",
            chat_id="inband-control-parent",
            session_key=parent_key,
            session_generation=parent_header.generation,
        )):
            answer_out = await subagent_tool.execute(action="answer", reply="Use staging")
        assert json.loads(answer_out)["state"] == "queued"

        done_a = await _wait_for_task(loop, parent_key, task_a["task_id"], lambda t: t["state"] == "done")
        assert done_a["delivery_mode"] == "inline_turn"
        assert done_a["result"] == "Finished with staging after decision."
        assert answer_seen and "Use staging" in answer_seen[0]

        # In-place placeholder resolved in main_session!
        sess_after = await loop.sessions.state.read_replay(parent_key)
        assert sess_after is not None
        resolved = next(m for m in sess_after.messages if m.get("subagent_task_id") == task_a["task_id"])
        assert resolved["content"] == "Finished with staging after decision."
        assert "_in_flight_placeholder" not in resolved

        # Back to 0 tokens when idle!
        assert await rc_provider(
            RequestContext(channel="websocket", chat_id="inband-control-parent", session_key=parent_key)
        ) is None

        # 5. Live detached cancel via SubagentTool(action="cancel", task_id=<prefix>) cancels tool & hides placeholder!
        await bus.publish_inbound(InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="inband-control-parent",
            content="Cancelable job C",
            metadata={"webui": True, WEBUI_TURN_METADATA_KEY: "turn-c"},
        ))
        await asyncio.wait_for(gate2.started.wait(), timeout=5.0)
        await bus.publish_inbound(InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="inband-control-parent",
            content="Unrelated D",
            metadata={"webui": True, WEBUI_TURN_METADATA_KEY: "turn-d"},
        ))
        await asyncio.wait_for(fg_c_done.wait(), timeout=5.0)

        tasks_now = await loop.subagents.alist_for_parent(parent_key)
        task_c = next(t for t in tasks_now if t["task_description"] == "Cancelable job C")
        with request_context(RequestContext(
            channel="websocket",
            chat_id="inband-control-parent",
            session_key=parent_key,
            session_generation=parent_header.generation,
        )):
            cancel_out = await subagent_tool.execute(action="cancel", task_id=task_c["task_id"][:8])
        assert json.loads(cancel_out)["state"] == "cancelled"
        assert gate2.cancelled is True

        sess_final = await loop.sessions.state.read_replay(parent_key)
        assert sess_final is not None
        cancelled_msg = next(m for m in sess_final.messages if m.get("subagent_task_id") == task_c["task_id"])
        assert "_in_flight_placeholder" not in cancelled_msg
        assert cancelled_msg.get("_hidden_history", {}).get("kind") == "detached_turn_cancelled"
    finally:
        gate1.release.set()
        gate2.release.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_im_channel_live_detach_sends_direct_inline_reply(tmp_path: Path) -> None:
    bus = MessageBus()
    gate = _SlowGateTool("im_gate")
    turn_b_done = asyncio.Event()

    async def handle(call: dict[str, Any]) -> LLMResponse:
        messages = call["messages"]
        last_user = str(next((m["content"] for m in reversed(messages) if m.get("role") == "user"), ""))
        all_user = "\n".join(str(m.get("content", "")) for m in messages if m.get("role") == "user")
        tool_msgs = [str(m.get("content", "")) for m in messages if m.get("role") == "tool"]
        if "Quick IM B" in last_user:
            turn_b_done.set()
            return LLMResponse(content="Quick IM reply B")
        if "Slow IM A" in all_user:
            if not any("slow-result:im1" in t for t in tool_msgs):
                return LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(id="call_im1", name="im_gate", arguments={"tag": "im1"})],
                )
            return LLMResponse(content="Completed IM A result.")
        return LLMResponse(content="Other")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    loop.tools.register(gate)
    parent_key = "telegram:chat-im-1"
    await loop.sessions.state.get_header(parent_key)

    worker = asyncio.create_task(loop.run())
    try:
        await bus.publish_inbound(InboundMessage(
            channel="telegram", sender_id="u1", chat_id="chat-im-1", content="Slow IM A",
        ))
        await asyncio.wait_for(gate.started.wait(), timeout=5.0)
        await bus.publish_inbound(InboundMessage(
            channel="telegram", sender_id="u1", chat_id="chat-im-1", content="Quick IM B",
        ))
        await asyncio.wait_for(turn_b_done.wait(), timeout=5.0)
        assert gate.cancelled is False

        tasks = await loop.subagents.alist_for_parent(parent_key)
        assert len(tasks) == 1 and tasks[0]["delivery_mode"] == "inline_turn"

        gate.release.set()
        await _wait_for_task(loop, parent_key, tasks[0]["task_id"], lambda t: t["state"] == "done")

        outbound_texts: list[str] = []
        while bus.outbound_size:
            outbound_texts.append((await bus.consume_outbound()).content)
        assert any("↩" in text and "Completed IM A result." in text for text in outbound_texts)
    finally:
        gate.release.set()
        await stop_loop(loop, worker, timeout=5.0)
