"""Authenticated client operations. The conversation tool never dispatches these requests."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, cast

from nanobot.agent.named_agents.profiles import AgentRegistry
from nanobot.agent.named_agents.sessions import AgentSessions
from nanobot.security.workspace_access import WorkspaceScopeError


def _string(data: dict[str, Any], field: str, default: str = "") -> str:
    value = data.get(field, default)
    if not isinstance(value, str):
        raise ValueError(f"Invalid {field}")
    return value.strip()


@dataclass(frozen=True, slots=True)
class AgentManagement:
    registry: AgentRegistry
    sessions: AgentSessions
    resolve_preset: Callable[[str], str]
    cancel: Callable[[str], Awaitable[int]]

    async def request(self, method: str, payload: dict[str, Any]) -> dict[str, Any]:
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
                    profile, home=mode == "home", title=_string(payload, "title"),
                    project=_string(payload, "workspace") or None,
                )
            except WorkspaceScopeError as exc:
                raise ValueError(str(exc)) from exc
            return {"session_key": key}
        if method == "agents.stop":
            key = _string(payload, "session_key")
            await self.sessions.target(key)
            return {"stopped": bool(await self.cancel(key))}
        raise ValueError("Unknown agent operation")
