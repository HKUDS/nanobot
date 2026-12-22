from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any, cast

from nanobot.agent.agent_tasks import AgentTasks
from nanobot.agent.agent_work import (
    MENTION,
    AgentWork,
    can_follow,
    is_remote,
    is_work,
    work_link,
    work_ref,
)
from nanobot.agent.profiles import AgentProfile, AgentRegistry
from nanobot.agent.tools.context import RequestContext
from nanobot.bus.events import InboundMessage
from nanobot.security.workspace_access import WorkspaceScope, WorkspaceScopeError
from nanobot.session.manager import Session, SessionManager
from nanobot.session.session_handles import SessionHandleResolver
from nanobot.utils.cancellation import shield_and_drain


def _string(data: dict[str, Any], field: str, default: str = "") -> str:
    value = data.get(field, default)
    if not isinstance(value, str):
        raise ValueError(f"Invalid {field}")
    return value.strip()


def _remote(source: Session) -> bool:
    return is_remote(source.key, source.metadata)


class NamedAgentService:
    def __init__(
        self, *, registry: AgentRegistry, sessions: SessionManager, workspace: Path, restricted: bool,
        enqueue: Callable[[InboundMessage], Awaitable[None]], cancel: Callable[[str], Awaitable[int]],
        busy: Callable[[str], bool], resolve_preset: Callable[[str], str], limit: int,
    ):
        self.registry = registry
        self.work = AgentWork(sessions, workspace, restricted, busy)
        self._sessions = sessions
        self.tasks = AgentTasks(sessions, registry, enqueue, cancel)
        self._cancel = cancel
        self._resolve_preset = resolve_preset
        self._limit = limit
        self._lock = asyncio.Lock()

    async def request(self, method: str, payload: dict[str, Any]) -> dict[str, Any]:
        if method == "agents.list":
            return {"agents": [p.payload() for p in self.registry.list(include_archived=True)],
                    "default_id": self.registry.default_id, "sessions": await self.work.rows()}
        if method == "agents.save":
            raw = payload.get("agent")
            if not isinstance(raw, dict):
                raise ValueError("Expected an agent profile")
            data = cast(dict[str, Any], raw)
            preset = data.get("model_preset")
            if preset and isinstance(preset, str):
                try:
                    data = {**data, "model_preset": self._resolve_preset(preset)}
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
                key, _ = await self.work.open(profile, home=mode == "home", title=_string(payload, "title"),
                                              project=_string(payload, "workspace") or None)
            except WorkspaceScopeError as exc:
                raise ValueError(str(exc)) from exc
            return {"session_key": key}
        if method == "agents.stop":
            key = _string(payload, "session_key")
            await self._target(key)
            return {"stopped": bool(await self._cancel(key))}
        raise ValueError("Unknown agent operation")

    async def _target(self, key: str, source: Session | None = None) -> Session:
        session = await self._sessions.state.read_header(key)
        if (session is None or not is_work(key, session.metadata) or key == (source and source.key)
                or (source and not can_follow(source, session.metadata))):
            raise ValueError("No accessible agent session matches this request")
        return session

    def available(self, source: Session) -> list[AgentProfile]:
        return [p for p in self.registry.list() if not _remote(source) or p.allow_remote]

    def _authorize(self, source: Session, profile: AgentProfile) -> None:
        if source.metadata.get("agent_task_id"):
            raise ValueError("Use subagents for independent parts of this assignment")
        if profile.archived or (_remote(source) and not profile.allow_remote):
            raise ValueError("Agent unavailable for this conversation")
        if not source.policy.persist or not source.policy.log_content:
            raise ValueError("Cannot delegate private chats")
        owner = self.registry.get(source.metadata.get("agent_id", "default"))
        if owner.archived or "agents" in owner.disabled_tools:
            raise ValueError("Agent delegation disabled")
        if (not (source.policy.disabled_tools | frozenset(owner.disabled_tools)).issubset(profile.disabled_tools)
                or not set(owner.disabled_skills).issubset(profile.disabled_skills)):
            raise ValueError("Target agent would gain additional tools or skills")

    async def _matching_work(self, source: Session, profile: AgentProfile, ref: str) -> str:
        matches = [row["session_key"] for row in await self.work.rows(source, profile.id)
                   if row["agent_ref"] == ref and row["delegated_from"] == source.key]
        if len(matches) > 1:
            raise ValueError("Multiple matching conversations. Select a specific one to continue.")
        return matches[0] if matches else ""

    async def delegate(
        self, source: Session, scope: WorkspaceScope | None, *, agent: str, task: str,
        session: str = "", ref: str = "", fresh: bool = False, media: list[str] | None = None,
    ) -> dict[str, Any]:
        task = task.strip()
        if not task or task.startswith("/"):
            raise ValueError("Provide a task, not a slash command")
        async with self._lock:
            profile = self.registry.resolve(agent)
            self._authorize(source, profile)
            ref = ref[:512] or work_ref(task)
            if not session and ref and not fresh:
                session = await self._matching_work(source, profile, ref)
            active = self.tasks.active
            if session not in active and self._limit > 0:
                if sum(t.source_key == source.key for t in active.values()) >= self._limit:
                    raise ValueError("Too many active delegated sessions")
            if session:
                target = await self._target(session, source)
                if session not in active and self.work.busy(session):
                    raise ValueError("This work chat is in use. Wait for the direct turn to finish.")
                if target.metadata["agent_id"] != profile.id:
                    raise ValueError("Session belongs to another agent")
                self.work.check_scope(scope, target.metadata.get("workspace_scope", {}))
            else:
                key, _ = await self.work.open(
                    profile, source=source, scope=scope, ref=ref, title=f"{profile.name} — {task.splitlines()[0]}",
                )
                target = await self._target(key, source)
            assignment = await shield_and_drain(self.tasks.start(source, target, task, media))
        return {"agent": profile.name, "task_id": assignment.task_id, "session_key": target.key,
                "session_ref": work_link(target.key), "continued": bool(session)}

    async def mention(
        self, msg: InboundMessage, source: Session, scope: WorkspaceScope,
    ) -> str | None:
        match = MENTION.match(msg.content.strip())
        if not match or msg.sender_id == "agent" or not msg.is_user_input:
            return None
        explicit, plain, text = match.groups()
        name = explicit or plain
        if not explicit:
            if not any(p.name.casefold() == name.casefold() for p in self.available(source)):
                return None
            if await SessionHandleResolver(self._sessions).aresolve(name) is not None:
                return None
        try:
            receipt = await self.delegate(source, scope, agent=name, task=text, media=msg.media)
        except (ValueError, WorkspaceScopeError) as exc:
            return str(exc)
        if _remote(source):
            return f"@{receipt['agent']} …"
        return f"[@{receipt['agent']}]({receipt['session_ref']}) …"

    async def action(
        self, ctx: RequestContext, action: str, *, agent: str = "", session: str = "", task: str = "",
        ref: str = "", fresh: bool = False, task_id: str = "",
    ) -> object:
        if not ctx.session_key or not ctx.persist_session or not ctx.log_content:
            raise ValueError("Agent operations need a persistent session")
        source = await self._sessions.state.read_header(ctx.session_key)
        if source is None or (ctx.session_generation and source.generation != ctx.session_generation):
            raise ValueError("Source session no longer exists")
        if action == "list":
            return [{"name": p.name, "description": p.description} for p in self.available(source)]
        if action == "work":
            profile_id = self.registry.resolve(agent).id if agent else ""
            visible = {p.id: p.name for p in self.available(source)}
            return [{**row, "agent": visible[row["agent_id"]], "session_ref": work_link(row["session_key"])}
                    for row in await self.work.rows(source, profile_id)
                    if row["agent_id"] in visible and (not ref or ref in (row["agent_ref"], row["title"]))][:50]
        if source.metadata.get("agent_home"):
            if action == "delegate" and not agent:
                agent = source.metadata["agent_id"]
            if action not in ("delegate", "continue", "stop"):
                raise ValueError("Only task coordination is allowed in the home chat")
        if action == "remember":
            owner = source.metadata.get("agent_id", "default")
            if owner == "default" or not task.strip() or _remote(source):
                raise ValueError("Only a local named agent can add a note to its own memory")
            async with self._lock:
                await asyncio.to_thread(self._remember, owner, task)
            return "Saved."
        if action in ("stop", "continue"):
            if task_id:
                session = (await self.tasks.lookup(source, task_id)).session_key
            target = await self._target(session, source)
            if task_id and target.metadata.get("agent_task_id") != task_id:
                raise ValueError("Task is no longer linked to this conversation")
            profile = self.registry.get(target.metadata["agent_id"])
            self._authorize(source, profile)
            self.work.check_scope(ctx.workspace_scope, target.metadata.get("workspace_scope", {}))
            if action == "stop":
                return {"stopped": await self.tasks.stop(source, session)}
            agent = profile.id
        elif action != "delegate":
            raise ValueError("Unknown agent action")
        if not ctx.can_receive_background_results:
            raise ValueError("Background delegation requires a running gateway")
        receipt = await self.delegate(source, ctx.workspace_scope, agent=agent, task=task, session=session,
                                      ref=ref, fresh=fresh)
        # Results are queued behind the originating turn, never injected into a waiting tool call.
        return {**receipt, "delivery": (
            "Accepted. The reply will appear here automatically after you end this turn. "
            "Acknowledge with [@name](session_ref) now. Do not sleep, poll or fetch the answer."
        )}

    def _remember(self, agent_id: str, note: str) -> None:
        path = self.registry.home(agent_id) / "memory" / "MEMORY.md"
        if len(note) > 2048:
            raise ValueError("Memory note is too long")
        if path.resolve() != path:
            raise ValueError("Agent memory must not use symlinks")
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as file:
            file.write(f"\n- {note.strip()}\n")
