"""AgentLoop integration for per-turn identity, isolation, outcomes and compaction."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from contextlib import ExitStack
from copy import deepcopy
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any

from nanobot.agent.context import ContextBuilder, PersistedPromptContextResolver
from nanobot.agent.memory import Consolidator, MemoryStore
from nanobot.agent.named_agents.profiles import AgentProfile, AgentRegistry
from nanobot.agent.named_agents.sessions import is_agent_session
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.tool_search import tool_view
from nanobot.execution.files import exclude_file_paths
from nanobot.security.workspace_access import (
    WORKSPACE_SCOPE_METADATA_KEY,
    WorkspaceScope,
    WorkspaceScopeResolver,
    default_workspace_scope,
    validate_workspace_scope_payload,
)
from nanobot.session.identity import is_webui_session_key
from nanobot.session.manager import Session
from nanobot.session.types import PARENT_SESSION_KEY, SESSION_TYPE_KEY

if TYPE_CHECKING:
    from nanobot.agent.context_governance import HistorySummary
    from nanobot.agent.runner import AgentRunner
    from nanobot.bus.events import InboundMessage
    from nanobot.session.manager import SessionManager
    from nanobot.utils.llm_runtime import LLMRuntime


_AGENT_FIELDS = (
    "agent_id", "agent_home", "agent_task_id", "delegated_from", "delegated_generation", "agent_ref", "agent_remote",
    "agent_chain",
)


def request_metadata(metadata: dict[str, Any], session: Session | None) -> dict[str, Any]:
    """Tools may see the saved identity, never a caller-supplied impersonation."""
    result = dict(metadata)
    for key in _AGENT_FIELDS:
        result.pop(key, None)
        if session is not None and key in session.metadata:
            result[key] = deepcopy(session.metadata[key])
    if session is not None and "agent_id" in session.metadata:
        result[WORKSPACE_SCOPE_METADATA_KEY] = dict(session.metadata[WORKSPACE_SCOPE_METADATA_KEY])
    return result


def session_profile(registry: AgentRegistry, session: Session, *, use_default: bool = False) -> AgentProfile:
    agent_id = registry.default_id if use_default else session.metadata["agent_id"]
    if not isinstance(agent_id, str) or not agent_id:
        raise ValueError("Invalid agent id")
    profile = registry.get(agent_id)
    if profile.archived:
        raise ValueError("Agent is archived")
    if session.metadata.get("agent_remote") and not profile.allow_remote:
        raise ValueError("Agent is not available remotely")
    return profile


def _workspace(
    resolver: WorkspaceScopeResolver, profile: AgentProfile, session: Session, channel: str,
    *, incoming: object = None, new_chat: bool = False,
) -> WorkspaceScope:
    # WebUI admits an empty draft with its baseline scope before the first message.
    # Once assigned, the session's project is authoritative even if the profile changes.
    def validate(raw: object) -> WorkspaceScope:
        return validate_workspace_scope_payload(
            raw, default_workspace=resolver.default_workspace,
            default_restrict_to_workspace=resolver.default_restrict_to_workspace,
        )

    saved = session.metadata.get(WORKSPACE_SCOPE_METADATA_KEY)
    requested = validate(incoming) if incoming is not None and channel == resolver.scoped_channel else None
    scope = validate(saved) if saved is not None else requested or resolver.default()
    restricted = resolver.default_restrict_to_workspace or scope.restrict_to_workspace or bool(
        requested and requested.restrict_to_workspace
    )
    project = scope.project_path
    if profile.workspace and (saved is None or new_chat) and project == resolver.default().project_path:
        candidate = validate({"project_path": profile.workspace}).project_path
        if not restricted or candidate.is_relative_to(project):
            project = candidate
    if requested and requested.restrict_to_workspace and not project.is_relative_to(requested.project_path):
        raise ValueError("Agent project is outside the requested workspace")
    return default_workspace_scope(
        project, restricted, source_channel=channel if channel == resolver.scoped_channel else None,
    )


@dataclass(frozen=True, slots=True)
class ProfileRuntime:
    """Resolve the same identity and workspace for live turns and offline compaction."""

    registry: AgentRegistry
    context: ContextBuilder
    workspace_scopes: WorkspaceScopeResolver

    def resolve(
        self, session: Session, channel: str, *, incoming: object = None, new_chat: bool = False,
    ) -> tuple[ContextBuilder, WorkspaceScope | None]:
        profile = session_profile(self.registry, session, use_default=new_chat)
        if new_chat and profile.id == "default":
            return self.context, None
        scope = _workspace(self.workspace_scopes, profile, session, channel, incoming=incoming, new_chat=new_chat)
        if profile.id == "default":
            return self.context, scope
        home = self.registry.home(profile.id)
        memory_file = home / "memory" / "MEMORY.md"
        if memory_file.resolve() != memory_file:
            raise ValueError("Agent memory must not use symlinks")
        return self.context.for_profile(profile, MemoryStore(home)), scope

    async def prepare_turn(
        self, runner: AgentRunner, session: Session, msg: InboundMessage, channel: str, *, allow_default: bool,
    ) -> tuple[ContextBuilder, WorkspaceScope | None]:
        saved = session.metadata
        new_chat = "agent_id" not in saved
        if new_chat and not (
            allow_default and msg.channel == "websocket" and is_webui_session_key(session.key)
            and msg.metadata.get("webui") is True and not session.total_message_count
            and not any(key in saved for key in (*_AGENT_FIELDS, PARENT_SESSION_KEY, SESSION_TYPE_KEY))
        ):
            return self.context, None
        context, scope = await runner.prepare_prompt(
            self.resolve, session, channel, incoming=msg.metadata.get(WORKSPACE_SCOPE_METADATA_KEY), new_chat=new_chat,
        )
        if scope is not None:
            saved[WORKSPACE_SCOPE_METADATA_KEY] = scope.metadata()
            if context.profile:
                saved["agent_id"] = context.profile.id
        return context, scope


def restrict_memory(
    stack: ExitStack, default: ContextBuilder, current: ContextBuilder, *, include_memory: bool,
) -> None:
    if not include_memory:
        stack.enter_context(exclude_file_paths(*default.private_memory_paths()))
        if current.profile:
            stack.enter_context(exclude_file_paths(current.workspace.parent))
    elif current.profile:
        stack.enter_context(exclude_file_paths(
            default.memory.soul_file, default.memory.memory_dir, *current.other_agent_paths,
        ))
        stack.enter_context(exclude_file_paths(default.memory.user_file, writes_only=current.profile.share_user))


def record_cancellation(session: Session) -> None:
    if is_agent_session(session.key, session.metadata):
        session.metadata["agent_status"] = "cancelled"


def record_outcome(
    session: Session, msg: InboundMessage, *, failed: bool, stop_reason: str, result: str | None,
) -> None:
    if not is_agent_session(session.key, session.metadata):
        return
    if failed:
        status = "failed"
    elif stop_reason == "ask_user":
        status = "waiting_user"
    elif stop_reason in ("iteration_limit", "max_iterations") or (
        msg.sender_id == "agent" and (result or "").lstrip().startswith("BLOCKED:")
    ):
        status = "blocked"
    else:
        status = "completed"
    session.metadata["agent_status"] = status


class ProfileConsolidator(Consolidator):
    """Idle and manual archives run outside the turn. Rebuild from their own session snapshot."""

    def __init__(
        self, profiles: ProfileRuntime, sessions: SessionManager, tools: ToolRegistry,
        build_messages: Callable[..., list[dict[str, Any]]],
    ) -> None:
        self._profiles = profiles
        self._tools = tools
        # Concurrent conversations in the same home must share its journal cursor lock.
        self._journals: dict[Path, MemoryStore] = {}
        super().__init__(
            store=profiles.context.memory, sessions=sessions, build_messages=build_messages,
            get_tool_definitions=lambda: tool_view(tools).get_definitions(),
            resolve_prompt_context=PersistedPromptContextResolver(profiles.workspace_scopes),
        )

    def _for_agent(self, session: Session) -> Consolidator:
        channel = session.key.partition(":")[0]
        context, scope = self._profiles.resolve(session, channel)
        assert scope is not None
        tools = self._tools.excluding(session.policy.disabled_tools)
        if context.profile:
            tools = tools.excluding(frozenset(context.profile.disabled_tools))
        return Consolidator(
            store=self._journals.setdefault(context.workspace, context.memory), sessions=self.sessions,
            build_messages=partial(self._build_messages, context=context, tools=tools, workspace=scope.project_path),
            get_tool_definitions=lambda: tool_view(tools).get_definitions(),
            resolve_prompt_context=lambda _: (channel, scope.project_path),
        )

    async def archive_session(
        self, session: Session, *, archive_end: int, runtime: LLMRuntime, checkpoint: bool = False,
    ) -> str | HistorySummary | None:
        if "agent_id" not in session.metadata:
            return await super().archive_session(session, archive_end=archive_end, runtime=runtime, checkpoint=checkpoint)
        target = await asyncio.to_thread(self._for_agent, session)
        return await target.archive_session(session, archive_end=archive_end, runtime=runtime, checkpoint=checkpoint)

    async def append_summary(self, session: Session, text: str) -> None:
        if "agent_id" not in session.metadata:
            return await super().append_summary(session, text)
        target = await asyncio.to_thread(self._for_agent, session)
        await target.append_summary(session, text)

    def estimate_session_prompt_tokens(self, session: Session, *, runtime: LLMRuntime) -> tuple[int, str]:
        if "agent_id" not in session.metadata:
            return super().estimate_session_prompt_tokens(session, runtime=runtime)
        return self._for_agent(session).estimate_session_prompt_tokens(session, runtime=runtime)
