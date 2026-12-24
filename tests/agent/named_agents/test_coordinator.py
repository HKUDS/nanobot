from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from agent.session_helpers import make_agent_loop, stop_loop
from nanobot.agent.tools.agents import NamedAgentsTool
from nanobot.agent.tools.context import RequestContext
from nanobot.agent.tools.loader import ToolLoader
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import LLMProvider, LLMResponse


class _Provider(LLMProvider):
    def __init__(self) -> None:
        super().__init__(api_key=None, api_base=None, provider_name="test")
        self.tools: list[set[str]] = []
        self.prompts: list[str] = []
        self.waiting = asyncio.Event()
        self.answered = asyncio.Event()
        self.cancelled = asyncio.Event()
        self.release = asyncio.Event()

    def get_default_model(self) -> str:
        return "test-model"

    async def chat(self, messages: list[dict[str, Any]], **kwargs: Any) -> LLMResponse:
        self.tools.append({tool["function"]["name"] for tool in kwargs["tools"]})
        self.prompts.append(str(messages))
        if "HOLD" in str(messages[-1]) and "exec" in self.tools[-1]:
            self.waiting.set()
            try:
                await asyncio.Event().wait()
            finally:
                self.cancelled.set()
        if "BEGIN" in str(messages[-1]):
            self.waiting.set()
            await self.release.wait()
            return LLMResponse(content="Superseded answer")
        if "CORRECTION" in str(messages[-1]):
            return LLMResponse(content="BLOCKED: Which project?")
        self.answered.set()
        return LLMResponse(content="Answered")


def test_only_the_general_agents_tool_is_discoverable() -> None:
    assert [cls for cls in ToolLoader().discover() if issubclass(cls, NamedAgentsTool)] == [NamedAgentsTool]


@pytest.mark.asyncio
@pytest.mark.parametrize("named", [True, False])
async def test_home_stays_available_with_only_dispatch_while_worker_holds_last_slot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, named: bool,
) -> None:
    monkeypatch.setenv("NANOBOT_MAX_CONCURRENT_REQUESTS", "1")
    provider = _Provider()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    service = loop.named_agents
    profile = service.registry.save({"name": "Ming"}) if named else service.registry.get("default")
    key, _ = await service.sessions.open(profile, home=True)
    state = loop.sessions.state
    source = await state.get_header(key)
    worker = asyncio.create_task(loop.run())
    try:
        receipt = await service.delegate(source, None, agent=profile.id, task="HOLD #345")
        await asyncio.wait_for(provider.waiting.wait(), 4)
        await loop.bus.publish_inbound(InboundMessage("websocket", "user", key.split(":")[1], "Status?"))
        await asyncio.wait_for(provider.answered.wait(), 3)
        assert provider.tools[-1] == {"agents"}
        assert receipt["task_id"] in provider.prompts[-1] and "HOLD #345" in provider.prompts[-1]
        assert not provider.cancelled.is_set()
        await loop.bus.publish_inbound(InboundMessage("websocket", "user", key.split(":")[1], "/stop"))
        await asyncio.wait_for(provider.cancelled.wait(), 4)
        async with asyncio.timeout(4):
            while (await state.agent_tasks(source_key=key))[0].status != "cancelled":
                await asyncio.sleep(0.02)
        assert len(await state.agent_tasks(source_key=key)) == 1
    finally:
        await stop_loop(loop, worker, timeout=5)


@pytest.mark.asyncio
async def test_task_identity_followup_and_manual_takeover(tmp_path: Path) -> None:
    provider = _Provider()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    service = loop.named_agents
    state = loop.sessions.state
    source = await state.get_header("websocket:origin")
    ctx = RequestContext("websocket", "origin", session_key=source.key, can_receive_background_results=True)
    worker = asyncio.create_task(loop.run())
    try:
        receipt = await service.delegate(source, None, agent="default", task="First")
        key = receipt["session_key"]
        task_id = receipt["task_id"]
        async with asyncio.timeout(4):
            while (first := (await state.agent_tasks(task_id=task_id))[0]).status == "active":
                await asyncio.sleep(0.02)
        assert first.status == "completed" and first.result == "Answered"
        assert "session" not in NamedAgentsTool(service).parameters["properties"]
        for action in ("continue", "stop"):
            with pytest.raises(ValueError, match="task_id"):
                await service.action(ctx, action, task="Missing ID")
        other = await state.get_header("websocket:other")
        with pytest.raises(ValueError, match="accessible"):
            await service.action(RequestContext("websocket", "other", session_key=other.key), "stop", task_id=task_id)
        followup = await service.action(ctx, "continue", task_id=task_id, task="Second")
        assert isinstance(followup, dict) and followup["session_key"] == key and followup["task_id"] == task_id
        async with asyncio.timeout(4):
            while (last := (await state.agent_tasks(task_id=task_id))[0]).status == "active":
                await asyncio.sleep(0.02)
        assert first.run_id != last.run_id and first.title == last.title
        await loop.bus.publish_inbound(InboundMessage("websocket", "user", key.split(":")[1], "HOLD manually"))
        await asyncio.wait_for(provider.waiting.wait(), 4)
        assert await service.action(ctx, "stop", task_id=task_id) == {"stopped": False}
        assert not provider.cancelled.is_set()
        assert (await state.agent_tasks(task_id=task_id))[0] == last
    finally:
        await stop_loop(loop, worker, timeout=5)


@pytest.mark.asyncio
async def test_queued_correction_only_delivers_latest_outcome_then_resumes(tmp_path: Path) -> None:
    provider = _Provider()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    service = loop.named_agents
    state = loop.sessions.state
    source = await state.get_header("websocket:origin")
    worker = asyncio.create_task(loop.run())
    try:
        first = await service.delegate(source, None, agent="default", task="BEGIN #123")
        await asyncio.wait_for(provider.waiting.wait(), 4)
        update = await service.delegate(source, None, agent="default", task="CORRECTION #123")
        assert first["task_id"] == update["task_id"]
        provider.release.set()
        async with asyncio.timeout(5):
            while True:
                origin = await state.read(source.key)
                if origin and "Which project?" in str(origin.messages):
                    break
                await asyncio.sleep(0.02)
        assert "Superseded answer" not in str(origin.messages)
        row, = await service.sessions.rows(source)
        assert row["task_status"] == "blocked" and row["task_id"] == first["task_id"]
        await service.delegate(source, None, agent="default", task="Project A #123")
        async with asyncio.timeout(4):
            while (current := (await state.agent_tasks(source_key=source.key))[0]).status == "active":
                await asyncio.sleep(0.02)
        assert current.status == "completed" and current.task_id == first["task_id"]
        assert "Which project?" in provider.prompts[-1]
    finally:
        await stop_loop(loop, worker, timeout=5)
