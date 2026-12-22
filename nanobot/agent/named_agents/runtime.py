"""AgentLoop integration for per-turn identity, isolation, outcomes and compaction."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from contextlib import ExitStack
from copy import deepcopy
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any

from nanobot.agent.context import ContextBuilder, PersistedPromptContextResolver
from nanobot.agent.memory import Consolidator, MemoryStore
from nanobot.agent.named_agents.profiles import AgentProfile, AgentRegistry
from nanobot.agent.named_agents.sessions import is_agent_session
from nanobot.agent.tools.agents import CoordinatorTool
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
    from nanobot.agent.loop import AgentLoop, TurnContext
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


def _resolve(
    loop: AgentLoop, session: Session, channel: str, *, incoming: object = None, new_chat: bool = False,
) -> tuple[ContextBuilder, WorkspaceScope | None]:
    profile = session_profile(loop.named_agents.registry, session, use_default=new_chat)
    if new_chat and profile.id == "default":
        return loop.context, None
    scope = _workspace(loop.workspace_scopes, profile, session, channel, incoming=incoming, new_chat=new_chat)
    if profile.id == "default":
        return loop.context, scope
    home = loop.named_agents.registry.home(profile.id)
    memory_file = home / "memory" / "MEMORY.md"
    if memory_file.resolve() != memory_file:
        raise ValueError("Agent memory must not use symlinks")
    return loop.context.for_profile(profile, MemoryStore(home)), scope


async def prepare_turn(loop: AgentLoop, ctx: TurnContext, *, user_turn: bool) -> None:
    session = ctx.session
    saved = session.metadata
    new_chat = "agent_id" not in saved
    if new_chat and not (
        user_turn and ctx.msg.channel == "websocket" and is_webui_session_key(session.key)
        and ctx.msg.metadata.get("webui") is True
        and ctx.commit_session and not ctx.ephemeral and not session.total_message_count
        and not any(key in saved for key in (*_AGENT_FIELDS, PARENT_SESSION_KEY, SESSION_TYPE_KEY))
    ):
        return
    ctx.context, ctx.agent_scope = await loop.runner.prepare_prompt(
        _resolve, loop, session, ctx.delivery.route.channel,
        incoming=ctx.msg.metadata.get(WORKSPACE_SCOPE_METADATA_KEY), new_chat=new_chat,
    )
    if ctx.agent_scope is None:
        return
    saved[WORKSPACE_SCOPE_METADATA_KEY] = ctx.agent_scope.metadata()
    if profile := ctx.context.profile:
        saved["agent_id"] = profile.id
        assert ctx.tools is not None
        ctx.tools = ctx.tools.excluding(frozenset(profile.disabled_tools))
    if saved.get("agent_home"):
        # New tools and dynamically discovered MCP tools must not sneak into the coordinator.
        home_tools = ToolRegistry()
        if ctx.tools is not None and ctx.tools.has("agents"):
            home_tools.register(CoordinatorTool(loop.named_agents))
        ctx.tools = home_tools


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


def record_outcome(ctx: TurnContext) -> None:
    if not is_agent_session(ctx.session_key, ctx.session.metadata):
        return
    if ctx.failure_message or ctx.failure_error_kind:
        status = "failed"
    elif ctx.stop_reason in ("iteration_limit", "max_iterations") or (
        ctx.msg.sender_id == "agent" and (ctx.final_content or "").lstrip().startswith("BLOCKED:")
    ):
        status = "blocked"
    else:
        status = "completed"
    ctx.session.metadata["agent_status"] = status


async def complete_turn(loop: AgentLoop, ctx: TurnContext) -> None:
    # A later user turn in the same chat is not an assignment result.
    if ctx.commit_session and not ctx.ephemeral and ctx.msg.sender_id == "agent":
        await loop.named_agents.tasks.finish(
            ctx.msg, ctx.session.metadata.get("agent_status", "failed"), ctx.failure_message or ctx.final_content,
        )


async def deliver_result(loop: AgentLoop, ctx: TurnContext) -> bool:
    """Persist the worker's reply in the origin without another model turn."""
    if ctx.msg.channel != "system" or ctx.msg.sender_id != "agent_result":
        return False
    ctx.session.add_message("assistant", ctx.msg.content)
    await loop.sessions.state.prepare_input(ctx.session)
    ctx.outbound = ctx.delivery.background_response(ctx.msg.content, streamed=False, latency_ms=None)
    await loop.runtime_event_publisher.session_turn_persisted(
        ctx.msg, ctx.session_key, turn_id=ctx.turn_id, attributes=ctx.attributes,
    )
    return True


class ProfileConsolidator(Consolidator):
    """Idle and manual archives run outside the turn. Rebuild from their own session snapshot."""

    def __init__(self, loop: AgentLoop, build_messages: Callable[..., list[dict[str, Any]]]) -> None:
        self._loop = loop
        # Concurrent conversations in the same home must share its journal cursor lock.
        self._journals: dict[Path, MemoryStore] = {}
        super().__init__(
            store=loop.context.memory, sessions=loop.sessions, build_messages=build_messages,
            get_tool_definitions=lambda: tool_view(loop.tools).get_definitions(),
            resolve_prompt_context=PersistedPromptContextResolver(loop.workspace_scopes),
        )

    def _for_agent(self, session: Session) -> Consolidator:
        loop = self._loop
        channel = session.key.partition(":")[0]
        context, scope = _resolve(loop, session, channel)
        assert scope is not None
        tools = loop.tools.excluding(session.policy.disabled_tools)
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
