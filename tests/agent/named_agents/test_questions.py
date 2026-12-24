from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from agent.runner_helpers import make_run_spec
from agent.session_helpers import make_agent_loop, run_session, stop_loop
from nanobot.agent.loop import AgentLoop
from nanobot.agent.named_agents.runtime import record_outcome
from nanobot.agent.runner import AgentRunner
from nanobot.agent.tools.context import RequestContext
from nanobot.agent.tools.question import assignment_tools
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.security.workspace_access import build_workspace_scope
from nanobot.session.agent_tasks import AgentTask, UserQuestion
from nanobot.session.manager import Session


class _Provider(LLMProvider):
    def __init__(self) -> None:
        super().__init__(api_key=None, api_base=None, provider_name="test")
        self.prompts: list[list[dict[str, Any]]] = []
        self.tools: list[set[str]] = []

    def get_default_model(self) -> str:
        return "test-model"

    async def chat(self, messages: list[dict[str, Any]], **kwargs: Any) -> LLMResponse:
        self.prompts.append(list(messages))
        self.tools.append({tool["function"]["name"] for tool in kwargs["tools"]})
        text = str(messages[-1]["content"])
        if "headphones" in text and messages[-1]["role"] == "user":
            return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                id="ask", name="ask_user", arguments={"question": "Raise the budget?", "options": ["329", "Keep 300"]},
            )], finish_reason="tool_calls")
        if "ask again" in text:
            return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                id="again", name="ask_user", arguments={"question": "Which color?"},
            )], finish_reason="tool_calls")
        if "329" in text:
            return LLMResponse(content="Recommendation only")
        return LLMResponse(content="Anything else?")


@pytest.mark.parametrize(("reason", "text", "expected"), [
    ("completed", "Anything else?", "completed"),
    ("completed", "BLOCKED: Waiting for CI", "blocked"),
    ("max_iterations", "Need more time", "blocked"),
    ("error", "Unable to continue", "failed"),
])
def test_only_explicit_questions_wait_for_input(reason: str, text: str, expected: str) -> None:
    session = Session(key="websocket:work", metadata={"agent_id": "default"})
    msg = InboundMessage("websocket", "agent", "work", "compare")
    record_outcome(session, msg, failed=reason == "error", stop_reason=reason, result=text)
    assert session.metadata["agent_status"] == expected


async def test_ask_user_is_a_normal_exit_even_on_last_iteration() -> None:
    provider = _Provider()
    result = await AgentRunner().run(make_run_spec(
        provider, initial_messages=[{"role": "user", "content": "headphones"}], tools=assignment_tools(ToolRegistry()),
        model="test-model", max_iterations=1, max_tool_result_chars=1024,
    ))
    assert result.stop_reason == "ask_user" and not result.error and not result.terminal_failure
    assert result.question == UserQuestion("Raise the budget?", ("329", "Keep 300"))
    assert result.final_content == result.messages[-1]["content"] == result.question.render()
    assert [m["role"] for m in result.messages] == ["user", "assistant", "tool", "assistant"]
    assert result.messages[-2]["tool_call_id"] == "ask" and len(provider.prompts) == 1


async def _wait_for(loop: AgentLoop, key: str, text: str) -> None:
    async with asyncio.timeout(5):
        while True:
            session = await loop.sessions.state.read(key)
            if session and any(text in str(m["content"]) for m in session.messages if m["role"] == "assistant"):
                return
            await asyncio.sleep(0.02)


async def _ask(loop: AgentLoop) -> AgentTask:
    source = await loop.sessions.state.get_header("websocket:origin")
    receipt = await loop.named_agents.delegate(source, None, agent="default", task="Compare headphones #123")
    async with asyncio.timeout(5):
        while (task := await loop.named_agents.tasks.lookup(source, receipt["task_id"])).status == "active":
            await asyncio.sleep(0.02)
    assert task.status == "waiting_user"
    await _wait_for(loop, source.key, "/answer ")
    return task


@pytest.mark.asyncio
async def test_question_releases_only_slot_and_restarts_in_same_task(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("NANOBOT_MAX_CONCURRENT_REQUESTS", "1")
    provider = _Provider()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    worker = asyncio.create_task(loop.run())
    try:
        task = await _ask(loop)
        assert not task.result and task.question and task.question.options == ("329", "Keep 300")
        assert not loop.named_agents.tasks.is_active(task.session_key)
        assert "ask_user" in provider.tools[0]
        await loop.bus.publish_inbound(InboundMessage("websocket", "user", "origin", "Unrelated"))
        await _wait_for(loop, task.source_key, "Anything else?")
        assert len(provider.prompts) == 2 and "ask_user" not in provider.tools[1]
        assert await loop.sessions.state.agent_tasks() == [task]
    finally:
        await stop_loop(loop, worker, timeout=5)

    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    await loop.sessions.state.interrupt_agent_tasks()
    worker = asyncio.create_task(loop.run())
    try:
        assert await loop.sessions.state.agent_tasks() == [task]
        # Discovery must not depend on the coordinator's 24 most recent tasks.
        for i in range(30):
            assert await loop.sessions.state.save_agent_task(replace(
                task, task_id=str(i), run_id=str(i), question=None, status="completed",
            ))
        await run_session(loop, InboundMessage("websocket", "user", "origin", "/answer"))
        listed = await loop.sessions.state.read(task.source_key)
        assert listed and task.question_id in listed.messages[-1]["content"]
        answer = f"/answer {task.question_id} #1"
        for _ in range(2):
            await loop.bus.publish_inbound(InboundMessage("websocket", "user", "origin", answer))
        await _wait_for(loop, task.source_key, "Recommendation only")
        await _wait_for(loop, task.source_key, "No matching question")
        done, = await loop.sessions.state.agent_tasks(task_id=task.task_id)
        assert done.task_id == task.task_id and done.session_key == task.session_key and done.run_id != task.run_id
        assert done.status == "completed" and not done.question
        assert len(provider.prompts) == 3
        work = await loop.sessions.state.read(task.session_key)
        assert work is not None
        users = [m for m in work.messages if m["role"] == "user"]
        assert len(users) == 2 and users[0]["input_id"] != users[1]["input_id"]
        assert "329" in users[-1]["content"] and "not approval" in users[-1]["content"]
        assert "Unrelated" not in str(work.messages)
        assert "Raise the budget?" in str(provider.prompts[-1])
        origin = await loop.sessions.state.read(task.source_key)
        assert origin and sum("Recommendation only" in str(m["content"]) for m in origin.messages) == 1
    finally:
        await stop_loop(loop, worker, timeout=5)


@pytest.mark.asyncio
async def test_only_current_question_from_assigning_chat_can_resume(tmp_path: Path) -> None:
    provider = _Provider()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    state = loop.sessions.state
    service = loop.named_agents
    worker = asyncio.create_task(loop.run())
    try:
        task = await _ask(loop)
        source = await state.get_header(task.source_key)
        ctx = RequestContext("websocket", "origin", session_key=source.key, can_receive_background_results=True)
        with pytest.raises(ValueError, match="/answer"):
            await service.action(ctx, "continue", task_id=task.task_id, task="guess")
        with pytest.raises(ValueError, match="/answer"):
            await service.delegate(source, None, agent="default", task="guess #123")
        command = f"/answer {task.question_id}"
        await run_session(loop, InboundMessage("websocket", "user", "other", command + " #1"))
        await run_session(loop, InboundMessage("websocket", "user", "origin", command + " #9"))
        assert (await state.agent_tasks()) == [task] and len(provider.prompts) == 1
        await run_session(loop, InboundMessage("websocket", "user", "origin", command + " ask again"))
        await _wait_for(loop, task.source_key, "Which color?")
        second, = await state.agent_tasks()
        assert second.task_id == task.task_id and second.question == UserQuestion("Which color?")
        assert second.question_id != task.question_id
        await run_session(loop, InboundMessage("websocket", "user", "origin", command + " #1"))
        assert await state.agent_tasks() == [second]
        assert await service.action(ctx, "stop", task_id=task.task_id) == {"stopped": True}
        await run_session(loop, InboundMessage("websocket", "user", "origin", f"/answer {second.question_id} blue"))
        cancelled, = await state.agent_tasks()
        assert cancelled.status == "cancelled" and not cancelled.question and len(provider.prompts) == 2
    finally:
        await stop_loop(loop, worker, timeout=5)


@pytest.mark.asyncio
async def test_recheck_remote_permission_and_project_before_showing_or_answering(tmp_path: Path) -> None:
    provider = _Provider()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    service = loop.named_agents
    profile = service.registry.save({"name": "Ming", "allow_remote": True})
    source = await loop.sessions.state.get_header("telegram:origin")
    worker = asyncio.create_task(loop.run())
    try:
        await service.delegate(source, None, agent=profile.id, task="headphones")
        await _wait_for(loop, source.key, "Raise the budget?")
        task, = await service.tasks.waiting(source)
        listing = InboundMessage("telegram", "user", "origin", "/answer")
        answer = replace(listing, content=f"/answer {task.question_id} 329 is fine")
        restricted = build_workspace_scope(tmp_path / "other", "restricted")
        assert await service.direct_request(listing, source, restricted) == "No pending questions"
        assert "expand" in str(await service.direct_request(answer, source, restricted))
        service.registry.save({"id": profile.id, "allow_remote": False})
        await run_session(loop, listing)
        await run_session(loop, answer)
        assert await service.tasks.waiting(source) == [task] and len(provider.prompts) == 1
        service.registry.save({"id": profile.id, "allow_remote": True})
        await run_session(loop, answer)
        await _wait_for(loop, source.key, "Recommendation only")
        assert "329 is fine" in str(provider.prompts[-1][-1])
        assert not await service.tasks.waiting(source)
    finally:
        await stop_loop(loop, worker, timeout=5)


@pytest.mark.asyncio
async def test_source_stop_retires_question_without_reacquiring_work_chat(tmp_path: Path) -> None:
    provider = _Provider()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    worker = asyncio.create_task(loop.run())
    try:
        task = await _ask(loop)
        await run_session(loop, InboundMessage("websocket", "user", task.session_key.split(":")[1], "Direct chat"))
        assert "ask_user" not in provider.tools[-1] and await loop.sessions.state.agent_tasks() == [task]
        await loop._dispatch_inbound(InboundMessage("websocket", "user", "origin", "/stop"))
        await run_session(loop, InboundMessage("websocket", "user", "origin", f"/answer {task.question_id} #1"))
        cancelled, = await loop.sessions.state.agent_tasks()
        assert cancelled.status == "cancelled" and not cancelled.question
        assert len(provider.prompts) == 2
    finally:
        await stop_loop(loop, worker, timeout=5)


@pytest.mark.asyncio
async def test_webui_question_keeps_history_free_of_command_instructions(tmp_path: Path) -> None:
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=_Provider())
    source = await loop.sessions.state.get_header("websocket:board")
    await loop.sessions.state.update_metadata(source.key, {"webui": True}, expected_generation=source.generation)
    worker = asyncio.create_task(loop.run())
    try:
        await loop.named_agents.delegate(source, None, agent="default", task="Compare headphones")
        await _wait_for(loop, source.key, "Raise the budget?")
        stored = await loop.sessions.state.read(source.key)
        assert stored
        reply = stored.messages[-1]["content"]
        assert "/answer" not in reply and "waiting_user" not in reply
    finally:
        await stop_loop(loop, worker, timeout=5)
