"""Home and work session identity, workspace bounds and source-scoped lookups."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any
from urllib.parse import quote
from uuid import uuid4

from nanobot.agent.named_agents.profiles import AgentProfile
from nanobot.security.workspace_access import WorkspaceScope, validate_workspace_scope_payload
from nanobot.session.identity import is_webui_session_key, webui_session_key
from nanobot.session.manager import Session, SessionManager
from nanobot.session.session_handles import SessionHandleResolver
from nanobot.session.types import SESSION_TYPE_KEY

_HOME_PREFIX = webui_session_key("agent-")
_REFERENCE = re.compile(r"(?:[\w.-]+/[\w.-]+)?#\d+\b|https?://[^\s<>]+")


def work_ref(text: str) -> str:
    matches = set(_REFERENCE.findall(text))
    return next(iter(matches))[:512] if len(matches) == 1 else ""


def work_link(key: str) -> str:
    return f"#session/{quote(key, safe='')}"


def delegated_task_id(metadata: Mapping[str, Any]) -> str | None:
    # A subagent shares the task ID for bookkeeping, but not the delegation.
    task_id = metadata.get("agent_task_id")
    return task_id if metadata.get("delegated_from") and isinstance(task_id, str) and task_id else None


def is_agent_session(key: str, metadata: Mapping[str, Any]) -> bool:
    return is_webui_session_key(key) and bool(metadata.get("agent_id")) and SESSION_TYPE_KEY not in metadata


def is_remote(key: str, metadata: Mapping[str, Any]) -> bool:
    return not is_webui_session_key(key) or bool(metadata.get("agent_remote"))


def can_follow(source: Session, target: Mapping[str, Any]) -> bool:
    # A follow-up returns to the original chat. Never redirect work by knowing its key.
    return target.get("delegated_from") == source.key and target.get("delegated_generation") == source.generation


class AgentSessions:
    def __init__(self, sessions: SessionManager, workspace: Path, restricted: bool, busy: Callable[[str], bool]):
        self._state = sessions.state
        self._handles = SessionHandleResolver(sessions)
        self.workspace = workspace
        self.restricted = restricted
        self.busy = busy

    def scope(self, profile: AgentProfile, project: str | None, parent: WorkspaceScope | None) -> WorkspaceScope:
        restricted = self.restricted or bool(parent and parent.restrict_to_workspace)
        scope = validate_workspace_scope_payload(
            {"project_path": project or profile.workspace or str(self.workspace),
             "access_mode": "restricted" if restricted else "full"},
            default_workspace=self.workspace, default_restrict_to_workspace=self.restricted,
        )
        self.check_scope(parent, scope.metadata())
        return scope

    def check_scope(self, parent: WorkspaceScope | None, target: Mapping[str, Any]) -> None:
        if not parent or not parent.restrict_to_workspace:
            return
        if (target.get("access_mode") != "restricted" or not target.get("project_path")
                or not Path(target["project_path"]).resolve().is_relative_to(parent.project_path)):
            raise ValueError("Delegation cannot expand this session's workspace access")

    async def is_home(self, key: str) -> bool:
        if not key.startswith(_HOME_PREFIX):
            return False
        session = await self._state.read_header(key)
        return session is not None and session.metadata.get("agent_home") is True

    async def has_handle(self, name: str) -> bool:
        return await self._handles.aresolve(name) is not None

    async def source(self, key: str, generation: str | None) -> Session:
        session = await self._state.read_header(key)
        if session is None or (generation and session.generation != generation):
            raise ValueError("Source session no longer exists")
        return session

    async def target(self, key: str, source: Session | None = None) -> Session:
        session = await self._state.read_header(key)
        if (session is None or not is_agent_session(key, session.metadata)
                or (source and (key == source.key or not can_follow(source, session.metadata)))):
            raise ValueError("No accessible agent session matches this request")
        return session

    async def matching_work(self, source: Session, agent_id: str, ref: str) -> str:
        matches = [row["session_key"] for row in await self.rows(source, agent_id) if row["agent_ref"] == ref]
        if len(matches) > 1:
            raise ValueError("Multiple matching conversations. Select a specific one to continue.")
        return matches[0] if matches else ""

    async def open(
        self, profile: AgentProfile, *, home: bool = False, title: str = "", project: str | None = None,
        source: Session | None = None, scope: WorkspaceScope | None = None, ref: str = "",
    ) -> tuple[str, str]:
        if profile.archived:
            raise ValueError("Agent is archived")
        if home:
            key = _HOME_PREFIX + profile.id
            current = await self._state.read_header(key)
            if current is not None:
                if current.metadata.get("agent_id") != profile.id or not current.metadata.get("agent_home"):
                    raise ValueError("This chat is already in use")
                return key, current.generation
        else:
            key = webui_session_key(f"work-{uuid4().hex}")
        metadata: dict[str, Any] = {
            "title": (title.strip() or profile.name)[:120], "agent_id": profile.id, "agent_home": home, "webui": True,
            "workspace_scope": self.scope(profile, project, scope).metadata(),
        }
        if source:
            chain = [*source.metadata.get("agent_chain", []), source.metadata.get("agent_id", "default")]
            if profile.id in chain[:-1] or len(chain) > 4:
                raise ValueError("Recursive delegation is not allowed")
            metadata.update(
                delegated_from=source.key, delegated_generation=source.generation, agent_chain=chain,
                agent_task_id=uuid4().hex, agent_ref=ref, agent_remote=is_remote(source.key, source.metadata),
            )
        generation, _ = await self._state.open_with_metadata(key, {}, on_create=metadata)
        return key, generation

    async def rows(self, source: Session | None = None, agent_id: str = "") -> list[dict[str, Any]]:
        rows = await self._state.list_agent_metadata()
        result: list[dict[str, Any]] = []
        for row in rows:
            meta = row["metadata"]
            if agent_id and meta["agent_id"] != agent_id:
                continue
            if source and (source.key == row["key"] or not can_follow(source, meta)):
                continue
            status = row.get("task_status") or meta.get("agent_status", "idle")
            result.append({
                "session_key": row["key"], "agent_id": meta["agent_id"],
                "task_id": meta.get("agent_task_id"), "task_status": row.get("task_status"),
                "title": meta.get("title") or row.get("preview") or "",
                "agent_home": bool(meta.get("agent_home")), "delegated_from": meta.get("delegated_from"),
                "agent_ref": meta.get("agent_ref"), "updated_at": row["updated_at"],
                "status": "active" if self.busy(row["key"]) else "blocked" if status == "interrupted" else status,
            })
        return result
