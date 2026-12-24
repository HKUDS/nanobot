from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from agent.session_helpers import make_agent_loop, stop_loop
from nanobot.agent.tools.context import RequestContext
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.notification_routes import TurnRoute
from nanobot.providers.base import LLMProvider, LLMResponse
from nanobot.security.workspace_access import build_workspace_scope
from nanobot.session.webui_turns import WebuiTurnCoordinator, WebuiTurnRoutePolicy


class _Provider(LLMProvider):
    def __init__(self) -> None:
        super().__init__(api_key=None, api_base=None, provider_name="test")
        self.prompts: list[str] = []
        self.working = asyncio.Event()

    def get_default_model(self) -> str:
        return "test-model"

    async def chat(self, messages: list[dict[str, Any]], **kwargs: Any) -> LLMResponse:
        self.prompts.append(str(messages))
        if "WAIT_FOR_CANCEL" in str(messages):
            self.working.set()
            await asyncio.Event().wait()
        return LLMResponse(content="Issue checked")


@pytest.mark.asyncio
async def test_agent_home_and_independent_work_survive_restart(tmp_path: Path) -> None:
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=_Provider())
    service = loop.agent_management
    profile = (await service.request("agents.save", {"agent": {"name": "小明"}}))["agent"]
    home = {"agent_id": profile["id"], "mode": "home"}
    first = await service.request("agents.open", home)
    second = await service.request("agents.open", {**home, "mode": "new", "title": "Release"})
    assert first != second
    await service.request("agents.save", {"agent": {"id": profile["id"], "name": "Ming"}})
    await loop.aclose()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=_Provider())
    try:
        service = loop.agent_management
        assert await service.request("agents.open", home) == first
        rows = (await service.request("agents.list", {}))["sessions"]
        assert sorted(r["agent_home"] for r in rows) == [False, True]
        assert {r["session_key"] for r in rows} == {first["session_key"], second["session_key"]}
        assert service.registry.resolve("Ming").id == home["agent_id"]
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_mention_creates_work_then_follows_up_without_poll_or_summary_turn(tmp_path: Path) -> None:
    provider = _Provider()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    WebuiTurnCoordinator(bus=loop.bus, sessions=loop.sessions).subscribe()
    project = tmp_path / "project"
    project.mkdir()
    profile = loop.named_agents.registry.save({"name": "小明", "workspace": str(project), "instructions": "NAMED_ROLE"})
    state = loop.sessions.state
    worker = asyncio.create_task(loop.run())
    try:
        for count, text in enumerate(["@小明 investigate #123", "@[小明] test #123", "@小明 check #456"], 1):
            await loop.bus.publish_inbound(InboundMessage("websocket", "user", "source", text))
            async with asyncio.timeout(6):
                while True:
                    parent = await state.read("websocket:source")
                    if parent and sum("Issue checked" in str(m["content"]) for m in parent.messages) == count:
                        break
                    await asyncio.sleep(0.02)
        assert len(provider.prompts) == 3
        assert all("NAMED_ROLE" in msg for msg in provider.prompts)
        assert "investigate #123" in provider.prompts[1]
        assert "investigate #123" not in provider.prompts[2]
        assert "agent_id" not in parent.metadata
        assert "#session/websocket%3Awork-" in str(parent.messages)
        rows = await loop.named_agents.sessions.rows()
        assert {r["agent_ref"] for r in rows} == {"#123", "#456"}
        for row in rows:
            child = await state.read_header(row["session_key"])
            assert child.metadata["workspace_scope"]["project_path"] == str(project)
            assert child.metadata["agent_id"] == profile.id
            assert child.metadata["delegated_from"] == parent.key
            # Each assignment needs a distinct input for the work transcript, not just the model prompt.
            saved = await state.read(child.key)
            input_ids = {m["input_id"] for m in saved.messages if m["role"] == "user"}
            assert None not in input_ids
            assert len(input_ids) == (2 if row["agent_ref"] == "#123" else 1)
            assert await state.project_history(child.key, lambda history: history.has_all_inputs(input_ids))
    finally:
        await stop_loop(loop, worker, timeout=5)


@pytest.mark.asyncio
async def test_agent_access_and_stop(tmp_path: Path) -> None:
    provider = _Provider()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    service = loop.named_agents
    profile = service.registry.save({"name": "QA"})
    state = loop.sessions.state
    source = await state.get_header("websocket:source")
    worker = asyncio.create_task(loop.run())
    try:
        await asyncio.sleep(0)
        remote = await state.get_header("telegram:123")
        with pytest.raises(ValueError, match="unavailable"):
            await service.delegate(remote, None, agent="QA", task="read")
        with pytest.raises(ValueError, match="expand"):
            await service.delegate(source, build_workspace_scope(tmp_path / "other", "restricted"), agent="QA", task="test")
        receipt = await service.delegate(source, None, agent=profile.name, task="WAIT_FOR_CANCEL")
        task_id = receipt["task_id"]
        await asyncio.wait_for(provider.working.wait(), timeout=5)
        ctx = RequestContext("websocket", "source", session_key=source.key)
        assert (await service.sessions.rows())[0]["status"] == "active"
        assert await service.action(ctx, "stop", task_id=task_id) == {"stopped": True}
        assert (await service.sessions.rows())[0]["status"] == "cancelled"
        await state.reset(source.key)
        with pytest.raises(ValueError, match="accessible"):
            await service.action(ctx, "continue", task_id=task_id, task="go")
    finally:
        await stop_loop(loop, worker, timeout=5)


@pytest.mark.asyncio
async def test_continuation_requires_the_original_task_id(tmp_path: Path) -> None:
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=_Provider())
    try:
        service = loop.named_agents
        state = loop.sessions.state
        source = await state.get_header("websocket:original")
        profile = service.registry.save({"name": "QA"})
        key, _ = await service.sessions.open(profile, source=source, ref="#123")
        await state.update_metadata(key, {"agent_task_id": ""})
        with pytest.raises(ValueError, match="task"):
            await service.delegate(source, None, agent=profile.id, task="Continue #123")
        assert await state.agent_tasks() == []
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_other_chat_cannot_discover_redirect_or_stop_an_assignment(tmp_path: Path) -> None:
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=_Provider())
    try:
        service = loop.named_agents
        profile = service.registry.save({"name": "QA"})
        origin = await loop.sessions.state.get_header("websocket:original")
        receipt = await service.delegate(origin, None, agent=profile.id, task="Private issue")
        other, _ = await service.sessions.open(profile, home=True)
        for source in [await loop.sessions.state.get_header("websocket:another"),
                       await loop.sessions.state.get_header(other)]:
            ctx = RequestContext("websocket", source.key.partition(":")[2], session_key=source.key)
            assert await service.action(ctx, "work") == []
            for action in ("continue", "stop"):
                with pytest.raises(ValueError, match="accessible"):
                    await service.action(ctx, action, task_id=receipt["task_id"], task="redirect")
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_webui_result_is_not_replayed_as_part_of_the_previous_turn(tmp_path: Path) -> None:
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=_Provider())
    try:
        key = "websocket:original"
        await loop.sessions.state.open_with_metadata(key, {}, on_create={"webui": True})
        policy = WebuiTurnRoutePolicy(loop.sessions)
        route = TurnRoute(channel="websocket", chat_id="original", metadata={})
        msg = InboundMessage("system", "agent_result", key, "Done", metadata={"injected_event": "agent_result"})
        first, second = policy(msg, key, route), policy(msg, key, route)
        assert first.publish_lifecycle and first.turn_id
        assert second.turn_id and second.turn_id != first.turn_id
    finally:
        await loop.aclose()
