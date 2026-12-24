"""Authenticated client operations. The conversation tool never dispatches these requests."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from typing import Any, cast

from nanobot.agent.named_agents.profiles import AgentRegistry
from nanobot.agent.named_agents.service import NamedAgentService
from nanobot.agent.named_agents.sessions import AgentSessions
from nanobot.security.workspace_access import WorkspaceScopeError
from nanobot.session.agent_tasks import AgentArtifact, AgentTask
from nanobot.session.manager import Session


def _string(data: dict[str, Any], field: str, default: str | None = None) -> str:
    value = data.get(field, default)
    if not isinstance(value, str) or (default is None and not value.strip()):
        raise ValueError(f"Invalid {field}")
    return value.strip()


@dataclass(frozen=True, slots=True)
class _Assignment:
    task: AgentTask
    source: Session
    target: Session
    agent_name: str

    def payload(self, artifacts: list[AgentArtifact]) -> dict[str, Any]:
        task = self.task
        return {
            "task_id": task.task_id, "agent_id": task.agent_id, "agent_name": self.agent_name,
            "source_key": task.source_key, "session_key": task.session_key, "title": task.title,
            "status": "blocked" if task.status == "interrupted" else task.status,
            "run_id": task.run_id, "updated_at": task.updated_at, "result": task.result,
            "question": {"id": task.question_id, "text": task.question.text, "options": list(task.question.options)}
            if task.question else None,
            "steps": [{"text": step.text, "status": step.status} for step in task.steps],
            "artifacts": [{"artifact_id": a.artifact_id, "title": a.title, "created_at": a.created_at}
                          for a in artifacts],
        }


@dataclass(frozen=True, slots=True)
class AgentManagement:
    delegation: NamedAgentService
    resolve_preset: Callable[[str], str]
    cancel: Callable[[str], Awaitable[int]]

    @property
    def registry(self) -> AgentRegistry:
        return self.delegation.registry

    @property
    def sessions(self) -> AgentSessions:
        return self.delegation.sessions

    async def _accessible(self, tasks: list[AgentTask]) -> list[_Assignment]:
        if not tasks:
            return []
        pairs = await self.sessions.local_work(tasks)
        profiles = {p.id: p for p in await asyncio.to_thread(self.registry.list)}
        result: list[_Assignment] = []
        for task, source, target in pairs:
            owner_id = source.metadata.get("agent_id", "default")
            if not isinstance(owner_id, str) or owner_id not in profiles or task.agent_id not in profiles:
                continue
            profile = profiles[task.agent_id]
            try:
                self.delegation.authorize(source, profile, owner=profiles[owner_id])
            except ValueError:
                continue
            result.append(_Assignment(task, source, target, profile.name))
        return result

    async def _work(self) -> dict[str, Any]:
        state = self.sessions.state
        pending = await state.agent_tasks(status="waiting_user", limit=None)
        active = await state.agent_tasks(status="active", limit=None)
        recent = await state.agent_tasks(limit=24)
        tasks = {t.task_id: t for t in (*pending, *active, *recent)}
        work = await self._accessible(list(tasks.values()))
        summaries = await state.agent_artifact_summaries([item.task.task_id for item in work])
        return {"tasks": [item.payload(summaries[item.task.task_id]) for item in work]}

    async def _assignment(self, payload: dict[str, Any]) -> _Assignment:
        tasks = await self.sessions.state.agent_tasks(task_id=_string(payload, "task_id"))
        matches = await self._accessible(tasks)
        if not matches:
            raise ValueError("No accessible task matches this request")
        return matches[0]

    async def _cancel_task(self, item: _Assignment) -> bool:
        task = item.task
        if task.status == "waiting_user":
            # The work chat can already be running a direct user turn. Retire just the question.
            return await self.sessions.state.save_agent_task(
                replace(task, status="cancelled", question=None), expected_run_id=task.run_id,
                expected_status="waiting_user",
            )
        if (task.status != "active" or not self.delegation.tasks.owns(task)
                or self.sessions.in_direct_use(task.session_key, assigned=True)):
            return False
        return await self.delegation.tasks.stop(item.source, task.session_key)

    async def _change_work(self, method: str, payload: dict[str, Any]) -> dict[str, Any]:
        async with self.delegation.lock:
            item = await self._assignment(payload)
            task = item.task
            if method == "agents.answer":
                if task.question_id != _string(payload, "question_id"):
                    raise ValueError("No matching question")
                text = _string(payload, "reply")
            else:
                current = task.run_id == _string(payload, "run_id")
                if method == "agents.cancel":
                    return {"stopped": current and await self._cancel_task(item)}
                if not current:
                    raise ValueError("Task changed. Check the current status before retrying.")
                text = _string(payload, "text")
            await self.delegation.resume(item.source, item.target, task, text, answer=method == "agents.answer")
            return {"ok": True}

    async def request(self, method: str, payload: dict[str, Any]) -> dict[str, Any]:
        if method == "agents.work":
            return await self._work()
        if method == "agents.artifact":
            item = await self._assignment(payload)
            artifacts = await self.sessions.state.agent_artifacts(
                item.task.task_id, artifact_id=_string(payload, "artifact_id"),
            )
            if not artifacts:
                raise ValueError("No matching artifact")
            return {"content": artifacts[0].content}
        if method in ("agents.answer", "agents.cancel", "agents.followup"):
            return await self._change_work(method, payload)
        if method == "agents.list":
            return {"agents": [p.payload() for p in self.registry.list(include_archived=True)],
                    "default_id": self.registry.default_id, "sessions": await self.sessions.rows()}
        if method == "agents.save":
            raw = payload.get("agent")
            if not isinstance(raw, dict):
                raise ValueError("Expected an agent profile")
            data = cast(dict[str, Any], raw)
            preset = data.get("model_preset")
            if preset and isinstance(preset, str):
                try:
                    data = {**data, "model_preset": self.resolve_preset(preset)}
                except KeyError as exc:
                    raise ValueError("Unknown model preset") from exc
            profile = await asyncio.to_thread(self.registry.save, data)
            return {"agent": profile.payload()}
        if method == "agents.default":
            await asyncio.to_thread(self.registry.set_default, _string(payload, "agent_id"))
            return {"default_id": self.registry.default_id}
        if method == "agents.open":
            profile = self.registry.get(_string(payload, "agent_id"))
            mode = _string(payload, "mode", "home")
            if mode not in ("home", "new"):
                raise ValueError("Unknown chat mode")
            try:
                key, _ = await self.sessions.open(
                    profile, home=mode == "home", title=_string(payload, "title", ""),
                    project=_string(payload, "workspace", "") or None,
                )
            except WorkspaceScopeError as exc:
                raise ValueError(str(exc)) from exc
            return {"session_key": key}
        if method == "agents.stop":
            key = _string(payload, "session_key")
            await self.sessions.target(key)
            return {"stopped": bool(await self.cancel(key))}
        raise ValueError("Unknown agent operation")
