from __future__ import annotations

import asyncio
from dataclasses import replace
from functools import partial
from pathlib import Path
from typing import Any

import pytest

from agent.session_helpers import make_agent_loop, run_session, stop_loop
from nanobot.agent.named_agents.profiles import AgentRegistry
from nanobot.agent.named_agents.tasks import AgentTasks
from nanobot.agent.tools.question import assignment_tools
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.session.agent_tasks import TaskStep
from nanobot.session.manager import SessionManager


class _Provider(LLMProvider):
    def __init__(self, responses: list[LLMResponse]) -> None:
        super().__init__(api_key=None, api_base=None, provider_name="test")
        self.responses = iter(responses)
        self.tools: list[set[str]] = []

    def get_default_model(self) -> str:
        return "test-model"

    async def chat(self, messages: list[dict[str, Any]], **kwargs: Any) -> LLMResponse:
        self.tools.append({tool["function"]["name"] for tool in kwargs["tools"]})
        return next(self.responses)


def _call(name: str, **arguments: Any) -> LLMResponse:
    return LLMResponse(content=None, tool_calls=[ToolCallRequest(
        id=name, name=name, arguments=arguments,
    )], finish_reason="tool_calls")


@pytest.mark.asyncio
async def test_delegated_progress_survives_question_and_complete_answer_is_saved(tmp_path: Path) -> None:
    answer = "完整答案\n" * 500 + "结尾"
    provider = _Provider([
        _call("update_task", steps=[{"text": "调研", "status": "done"}, {"text": "比较", "status": "active"}],
              title="初稿", text="  第一版\n"),
        _call("ask_user", question="预算？"),
        LLMResponse(content=answer),
        LLMResponse(content="Direct reply"),
    ])
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    state = loop.sessions.state
    source = await state.get_header("websocket:origin")
    worker = asyncio.create_task(loop.run())
    try:
        receipt = await loop.named_agents.delegate(source, None, agent="default", task="比较耳机")
        async with asyncio.timeout(5):
            while (waiting := await loop.named_agents.tasks.lookup(source, receipt["task_id"])).status == "active":
                await asyncio.sleep(0.02)
        assert "update_task" in provider.tools[0]
        assert waiting.status == "waiting_user" and not waiting.result
        assert [(s.text, s.status) for s in waiting.steps] == [("调研", "done"), ("比较", "active")]
        draft, = await state.agent_artifacts(waiting.task_id)
        assert (draft.title, draft.content, draft.run_id) == ("初稿", "  第一版\n", waiting.run_id)

        await run_session(loop, InboundMessage("websocket", "user", "origin", f"/answer {waiting.question_id} 300"))
        async with asyncio.timeout(5):
            while (done := await loop.named_agents.tasks.lookup(source, waiting.task_id)).status == "active":
                await asyncio.sleep(0.02)
        assert done.status == "completed" and done.result == answer[:1800] + "…"
        assert done.steps == waiting.steps and done.run_id != waiting.run_id
        final, older = await state.agent_artifacts(done.task_id)
        assert older == draft and final.run_id == done.run_id
        assert final.title == done.title and final.content == answer

        await run_session(loop, InboundMessage("websocket", "user", done.session_key.split(":")[1], "Direct chat"))
        assert "update_task" not in provider.tools[-1]
        assert await state.agent_artifacts(done.task_id) == [final, draft]
    finally:
        await stop_loop(loop, worker, timeout=5)


@pytest.mark.asyncio
async def test_updates_are_bound_to_one_live_run_and_respect_disabled_tools(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path / "workspace", sessions_root=tmp_path / "sessions")
    messages: asyncio.Queue[InboundMessage] = asyncio.Queue()

    async def cancel(key: str) -> int:
        raise AssertionError(key)

    tasks = AgentTasks(sessions, AgentRegistry(tmp_path), messages.put, cancel, limit=1)
    try:
        source = await sessions.state.get_header("websocket:origin")
        work = await sessions.state.get_header("websocket:work")
        work.metadata.update(agent_task_id="assignment", agent_id="default")
        first = await tasks.start(source, work, "Review", None)
        msg = messages.get_nowait()
        update = partial(tasks.update, msg)
        available = ToolRegistry()
        assert not assignment_tools(available.excluding(frozenset({"update_task"})), update).has("update_task")
        tools = assignment_tools(available.excluding(frozenset({"ask_user"})), update)
        assert not tools.has("ask_user") and not available.has("update_task")
        for params in ({}, {"text": "alone"}, {"title": "alone"}, {"steps": [{"text": " ", "status": "active"}]},
                       {"steps": [{"text": "read", "status": "unknown"}]}, {"task_id": "other", "text": "no"}):
            assert is_tool_error_result(await tools.execute("update_task", params))
        plan = {"steps": [{"text": "read", "status": "active"}]}
        assert not is_tool_error_result(await tools.execute("update_task", plan))
        active = await tasks.lookup(source, first.task_id)
        assert active.steps == (TaskStep("read", "active"),) and tasks.owns(active)
        for field in ("task_id", "run_id", "session_generation", "source_generation"):
            assert not tasks.owns(replace(active, **{field: "stale"}))

        current = await tasks.start(source, work, "Correction", None)
        assert tasks.owns(current) and not tasks.owns(first)
        assert is_tool_error_result(await tools.execute("update_task", {"title": "old", "text": "old result"}))
        await tasks.finish(msg, "completed", "old result")
        await tasks.finish(messages.get_nowait(), "blocked", "BLOCKED: waiting", notify=False)
        assert not tasks.owns(current)
        assert await sessions.state.agent_artifacts(first.task_id) == []
    finally:
        await sessions.state.aclose()
