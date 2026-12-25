from __future__ import annotations

import asyncio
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

        if "Sibling watch job" in all_user_text and "[Subagent" not in last_user:
            sibling_started.set()
            await sibling_release.wait()
            return LLMResponse(content="Sibling stayed alive and finished.")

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
