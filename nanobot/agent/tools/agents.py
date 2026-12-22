# pyright: reportIncompatibleMethodOverride=false
from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING, Any

from nanobot.agent.agent_work import is_remote
from nanobot.agent.tools.base import Tool, ToolResult, tool_parameters
from nanobot.agent.tools.context import RequestContext, ToolContext, current_request_context
from nanobot.agent.tools.schema import BooleanSchema, StringSchema, tool_parameters_schema
from nanobot.runtime_context import RuntimeContextBlock, RuntimeContextProvider
from nanobot.security.workspace_access import WorkspaceScopeError

if TYPE_CHECKING:
    from nanobot.agent.named_agents import NamedAgentService


@tool_parameters(tool_parameters_schema(
    action=StringSchema("Operation", enum=("list", "work", "delegate", "continue", "stop", "remember")),
    agent=StringSchema("Name or ID of a named agent. Required for delegate."),
    task=StringSchema("Self-contained instructions for delegate/continue or a short private note for remember."),
    session=StringSchema("Exact session_key from work or a receipt. Required for continue and stop."),
    ref=StringSchema("Stable work reference, e.g. owner/repo#123. Reuses a matching assignment from here."),
    fresh=BooleanSchema(description="Start independent work even for the same reference.", default=False),
    required=["action"],
))
class NamedAgentsTool(Tool):
    def __init__(self, service: NamedAgentService) -> None:
        self.service = service

    @classmethod
    def enabled(cls, ctx: ToolContext) -> bool:
        return ctx.named_agent_service is not None

    @classmethod
    def create(cls, ctx: ToolContext) -> NamedAgentsTool:
        if ctx.named_agent_service is None:
            raise RuntimeError("Named agent service unavailable")
        return cls(ctx.named_agent_service)

    @property
    def name(self) -> str:
        return "agents"

    @property
    def description(self) -> str:
        return (
            "Find named teammates (list), check their sessions/status (work), delegate new work in their project, "
            "continue a specific session or stop it. When asked to have a named agent do something, use this, "
            "not subagent. Include relevant context. Results return automatically; don't poll. "
            "Use Markdown [@name](session_ref) with the exact returned session_ref for links. "
            "A named agent may remember a durable note for itself across chats."
        )

    def runtime_context_provider(self) -> RuntimeContextProvider:
        return self._roster

    async def _roster(self, ctx: RequestContext) -> RuntimeContextBlock | None:
        if not ctx.session_key or not ctx.persist_session or not ctx.can_receive_background_results:
            return None
        agents = await asyncio.to_thread(self.service.registry.list)
        if len(agents) == 1:
            return None
        remote = is_remote(ctx.session_key, ctx.metadata)
        visible = [a for a in agents if not remote or a.allow_remote]
        if not visible:
            return None
        return RuntimeContextBlock(source="agents", content="Named teammates (agents tool): " + json.dumps(
            [{"name": a.name, "role": a.description[:120]} for a in visible[:24]], ensure_ascii=False,
        ))

    async def execute(
        self, action: str, agent: str = "", task: str = "", session: str = "", ref: str = "",
        fresh: bool = False, **kwargs: Any,
    ) -> str:
        ctx = current_request_context()
        if ctx is None:
            return ToolResult.error("No active conversation")
        try:
            result = await self.service.action(ctx, action, agent=agent, session=session, task=task, ref=ref, fresh=fresh)
        except (ValueError, WorkspaceScopeError) as exc:
            return ToolResult.error(str(exc))
        return json.dumps(result, ensure_ascii=False)
