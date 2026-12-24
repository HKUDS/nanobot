from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, Mock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.loop import AgentLoop
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import LLMProvider, LLMResponse
from nanobot.session.agent_tasks import AgentTask, TaskStep, UserQuestion


class _Provider(LLMProvider):
    def __init__(self) -> None:
        super().__init__(api_key=None, api_base=None, provider_name="test")
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.prompts: list[str] = []

    def get_default_model(self) -> str:
        return "test-model"

    async def chat(self, messages: list[dict[str, Any]], **kwargs: Any) -> LLMResponse:
        self.prompts.append(str(messages[-1]["content"]))
        self.started.set()
        await self.release.wait()
        return LLMResponse(content="Finished")


@pytest.fixture
async def gateway(tmp_path: Path) -> AsyncIterator[tuple[AgentLoop, _Provider]]:
    provider = _Provider()
    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=provider)
    try:
        yield loop, provider
    finally:
        await loop.aclose()


async def _seed(
    loop: AgentLoop, *, source_key: str = "websocket:origin", agent: str = "default", status: str = "waiting_user",
) -> AgentTask:
    state = loop.sessions.state
    source = await state.get_header(source_key)
    profile = loop.named_agents.registry.get(agent)
    key, generation = await loop.named_agents.sessions.open(profile, source=source)
    target = await state.get_header(key)
    task = AgentTask(
        task_id=target.metadata["agent_task_id"], agent_id=agent, source_key=source.key,
        source_generation=source.generation, session_key=key, session_generation=generation,
        title="Choose a color", status="active", run_id=f"agent:{generation}",
        steps=(TaskStep("Read", "done"), TaskStep("Select", "active"), TaskStep("Report", "pending")),
    )
    assert await state.save_agent_task(task)
    assert await state.save_agent_task(task, expected_run_id=task.run_id, expected_status="active",
                                       artifact=("Palette", "red and blue"))
    question = UserQuestion("Which color?", ("red", "blue")) if status == "waiting_user" else None
    assert await state.save_agent_task(
        replace(task, status=status, question=question, result="" if question else "Blue"),
        expected_run_id=task.run_id, expected_status="active",
    )
    return (await state.agent_tasks(task_id=task.task_id))[0]


async def test_work_shows_pending_beyond_recent_window_and_batches_metadata(gateway, monkeypatch):
    loop, _ = gateway
    request = loop.agent_management.request
    state = loop.sessions.state
    task = await _seed(loop)
    for _ in range(25):
        await _seed(loop, status="completed")
    last = await _seed(loop)
    await state.update_metadata(task.session_key, {"agent_status": "completed", "title": "Unrelated chat"})
    await request("agents.open", {"agent_id": "default", "mode": "new"})
    registry_read = Mock(wraps=loop.named_agents.registry.list)
    monkeypatch.setattr(loop.named_agents.registry, "list", registry_read)
    monkeypatch.setattr(state, "read_header", AsyncMock(side_effect=AssertionError("N+1 header reads")))
    with monkeypatch.context() as guard:
        guard.setattr(state, "agent_artifacts", AsyncMock(side_effect=AssertionError("N+1 artifact reads")))
        tasks = (await request("agents.work", {}))["tasks"]
    registry_read.assert_called_once()
    assert len({row["task_id"] for row in tasks}) == len(tasks) == 25
    assert any(row["task_id"] == last.task_id for row in tasks)
    assert all(row["question"] is None and row["result"] == "Blue" for row in tasks if row["status"] == "completed")
    row = next(r for r in tasks if r["task_id"] == task.task_id)
    artifact, = row["artifacts"]
    datetime.fromisoformat(artifact["created_at"])
    datetime.fromisoformat(row["updated_at"])
    assert row == {
        "task_id": task.task_id, "agent_id": "default", "agent_name": "nanobot", "source_key": task.source_key,
        "session_key": task.session_key, "title": "Choose a color", "status": "waiting_user", "run_id": task.run_id,
        "updated_at": task.updated_at, "result": "",
        "question": {"id": task.question_id, "text": "Which color?", "options": ["red", "blue"]},
        "steps": [{"text": "Read", "status": "done"}, {"text": "Select", "status": "active"},
                  {"text": "Report", "status": "pending"}],
        "artifacts": [{"artifact_id": artifact["artifact_id"], "title": "Palette", "created_at": artifact["created_at"]}],
    }
    payload = {"task_id": task.task_id, "artifact_id": artifact["artifact_id"]}
    assert await request("agents.artifact", payload) == {"content": "red and blue"}
    with pytest.raises(ValueError, match="artifact"):
        await request("agents.artifact", {**payload, "task_id": last.task_id})


@pytest.mark.parametrize("change", [
    "channel", "remote_source", "remote_target", "private_source", "private_target", "profile", "owner", "tools",
    "project", "wrong_task", "wrong_agent", "wrong_source", "wrong_generation", "source_reset", "target_reset",
    "source_archived", "target_archived",
])
async def test_work_rechecks_both_ends_for_every_operation(gateway, tmp_path, change):
    loop, provider = gateway
    request = loop.agent_management.request
    registry = loop.named_agents.registry
    profile = registry.save({"name": "QA", "allow_remote": True})
    state = loop.sessions.state
    source_key = "telegram:123" if change == "channel" else "websocket:origin"
    task = await _seed(loop, agent=profile.id, source_key=source_key)
    artifact, = await state.agent_artifacts(task.task_id)
    if change != "channel":
        assert (await request("agents.work", {}))["tasks"][0]["agent_name"] == "QA"
    if change in ("remote_source", "remote_target", "private_source", "private_target"):
        key = task.source_key if change.endswith("source") else task.session_key
        await state.update_metadata(key, {"session_type": "private"} if change.startswith("private") else {"agent_remote": True})
    elif change in ("source_archived", "target_archived"):
        await state.set_archived([task.source_key if change == "source_archived" else task.session_key], True)
    elif change in ("source_reset", "target_reset"):
        key = task.source_key if change == "source_reset" else task.session_key
        old = await state.get_header(key)
        await state.reset(key)
        await state.open_with_metadata(key, old.metadata)
    elif change == "profile":
        registry.save({"id": profile.id, "archived": True})
    elif change in ("owner", "tools"):
        owner = registry.save({"name": "Parent", "archived": change == "owner", "disabled_tools": ["exec"]})
        await state.update_metadata(task.source_key, {"agent_id": owner.id})
    elif change == "project":
        other = tmp_path / "other"
        other.mkdir()
        await state.update_metadata(task.source_key, {"workspace_scope": {"project_path": str(other), "access_mode": "restricted"}})
        await state.update_metadata(task.session_key, {"workspace_scope": {"project_path": str(tmp_path), "access_mode": "restricted"}})
    elif change.startswith("wrong_"):
        field = {"wrong_task": "agent_task_id", "wrong_agent": "agent_id", "wrong_source": "delegated_from",
                 "wrong_generation": "delegated_generation"}[change]
        await state.update_metadata(task.session_key, {field: "different"})
    assert await request("agents.work", {}) == {"tasks": []}
    for method, payload in [
        ("agents.artifact", {"artifact_id": artifact.artifact_id}),
        ("agents.answer", {"question_id": task.question_id, "reply": "red"}),
        ("agents.followup", {"run_id": task.run_id, "text": "go"}),
        ("agents.cancel", {"run_id": task.run_id}),
    ]:
        with pytest.raises(ValueError, match="accessible"):
            await request(method, {"task_id": task.task_id, **payload})
    assert not provider.prompts


@pytest.mark.parametrize(("reply", "expected"), [("#2", "blue"), ("2", "2"), ("#1 or green", "#1 or green")])
async def test_answer_current_question_once_and_only_via_explicit_reply(gateway, reply, expected):
    loop, provider = gateway
    request = loop.agent_management.request
    task = await _seed(loop)
    payload = {"task_id": task.task_id, "question_id": task.question_id, "reply": reply}
    with pytest.raises(ValueError, match="answer"):
        await request("agents.followup", {"task_id": task.task_id, "run_id": task.run_id, "text": "red"})
    for invalid in ({"reply": "#3"}, {"reply": " "}, {"reply": 1}, {"question_id": "old"}):
        with pytest.raises(ValueError):
            await request("agents.answer", {**payload, **invalid})
    results = await asyncio.gather(*(request("agents.answer", payload) for _ in range(2)), return_exceptions=True)
    assert {"ok": True} in results and sum(isinstance(r, ValueError) for r in results) == 1
    await asyncio.wait_for(provider.started.wait(), 5)
    assert len(provider.prompts) == 1 and "not approval" in provider.prompts[0]
    assert f"Answer: {expected}" in provider.prompts[0]
    current, = (await request("agents.work", {}))["tasks"]
    assert current["status"] == "active" and current["run_id"] != task.run_id and current["question"] is None
    assert current["session_key"] == task.session_key and current["source_key"] == task.source_key
    assert await request("agents.cancel", {"task_id": task.task_id, "run_id": task.run_id}) == {"stopped": False}


@pytest.mark.parametrize("status", ["completed", "interrupted"])
async def test_followup_continues_the_original_task_and_cancel_targets_only_current_run(gateway, status):
    loop, provider = gateway
    request = loop.agent_management.request
    task = await _seed(loop, status=status)
    item, = (await request("agents.work", {}))["tasks"]
    assert item["status"] == ("blocked" if status == "interrupted" else status)
    payload = {"task_id": task.task_id, "run_id": task.run_id, "text": "continue", "source_key": "websocket:other"}
    with pytest.raises(ValueError):
        await request("agents.followup", {**payload, "text": "/stop"})
    assert await request("agents.followup", payload) == {"ok": True}
    await asyncio.wait_for(provider.started.wait(), 5)
    current, = await loop.sessions.state.agent_tasks()
    assert current.source_key == task.source_key and current.session_key == task.session_key
    assert current.task_id == task.task_id and current.run_id != task.run_id
    with pytest.raises(ValueError, match="changed"):
        await request("agents.followup", payload)
    active = {**payload, "run_id": current.run_id, "text": "correction"}
    assert await request("agents.followup", active) == {"ok": True}
    assert await request("agents.cancel", active) == {"stopped": False}
    latest, = await loop.sessions.state.agent_tasks()
    assert latest.run_id != current.run_id
    assert await request("agents.cancel", {**active, "run_id": latest.run_id}) == {"stopped": True}
    cancelled, = await loop.sessions.state.agent_tasks()
    assert cancelled.status == "cancelled"


@pytest.mark.parametrize("status", ["completed", "waiting_user"])
async def test_assignment_controls_cannot_take_over_a_direct_turn(gateway, status):
    loop, provider = gateway
    request = loop.agent_management.request
    task = await _seed(loop, status=status)
    direct = InboundMessage("websocket", "user", task.session_key.split(":")[1], "Direct chat")
    await loop._enqueue_session_message(direct)
    await asyncio.wait_for(provider.started.wait(), 5)
    payload = {"task_id": task.task_id, "run_id": task.run_id}
    with pytest.raises(ValueError):
        await request("agents.followup", {**payload, "text": "go"})
    with pytest.raises(ValueError):
        await request("agents.answer", {**payload, "question_id": task.question_id, "reply": "#1"})
    assert await request("agents.cancel", payload) == {"stopped": status == "waiting_user"}
    assert await request("agents.cancel", payload) == {"stopped": False}
    assert loop.named_agents.sessions.busy(task.session_key)
    provider.release.set()
    async with asyncio.timeout(5):
        while loop.named_agents.sessions.busy(task.session_key):
            await asyncio.sleep(0.01)
    saved = await loop.sessions.state.read(task.session_key)
    assert saved and saved.messages[-1]["content"] == "Finished" and len(provider.prompts) == 1


async def test_direct_turn_admitted_while_resuming_cannot_be_cancelled_as_work(gateway, monkeypatch):
    loop, provider = gateway
    request = loop.agent_management.request
    task = await _seed(loop, status="completed")
    state = loop.sessions.state
    save = state.save_agent_task

    async def start_direct_before_commit(updated, **kwargs):
        if updated.status == "active":
            await loop._enqueue_session_message(InboundMessage(
                "websocket", "user", task.session_key.split(":")[1], "Direct chat",
            ))
            await asyncio.wait_for(provider.started.wait(), 5)
        return await save(updated, **kwargs)

    monkeypatch.setattr(state, "save_agent_task", start_direct_before_commit)
    payload = {"task_id": task.task_id, "run_id": task.run_id, "text": "go"}
    with pytest.raises(ValueError, match="in use"):
        await request("agents.followup", payload)
    current, = await state.agent_tasks()
    assert await request("agents.cancel", {**payload, "run_id": current.run_id}) == {"stopped": False}
    assert loop.named_agents.sessions.busy(task.session_key)


async def test_work_requires_nonempty_ids_before_lookup(gateway, monkeypatch):
    loop, _ = gateway
    request = loop.agent_management.request
    task = await _seed(loop)
    state = loop.sessions.state
    reads = AsyncMock(wraps=state.agent_tasks)
    artifacts = AsyncMock(wraps=state.agent_artifacts)
    monkeypatch.setattr(state, "agent_tasks", reads)
    monkeypatch.setattr(state, "agent_artifacts", artifacts)
    for action in ("answer", "artifact", "cancel", "followup"):
        for invalid in ({}, {"task_id": "   "}, {"task_id": None}):
            with pytest.raises(ValueError, match="task_id"):
                await request(f"agents.{action}", invalid)
    reads.assert_not_awaited()
    for invalid in ({}, {"artifact_id": "  "}, {"artifact_id": None}):
        with pytest.raises(ValueError, match="artifact_id"):
            await request("agents.artifact", {"task_id": task.task_id, **invalid})
    artifacts.assert_not_awaited()
