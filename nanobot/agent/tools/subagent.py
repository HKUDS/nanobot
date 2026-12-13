# pyright: reportIncompatibleMethodOverride=false

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from nanobot.agent.subagent import SubagentControlError
from nanobot.agent.subagent_sessions import SubagentSessions
from nanobot.agent.tools.base import Tool, ToolResult, tool_parameters
from nanobot.agent.tools.context import current_request_context, current_request_session_key
from nanobot.agent.tools.schema import (
    BooleanSchema,
    NumberSchema,
    StringSchema,
    tool_parameters_schema,
)
from nanobot.security.workspace_access import current_workspace_scope
from nanobot.session.manager import SessionPolicy

if TYPE_CHECKING:
    from nanobot.agent.subagent import SubagentManager
    from nanobot.agent.tools.context import ToolContext


@tool_parameters(tool_parameters_schema(
    action=StringSchema(
        "create starts a subtask; cancel requests an idempotent stop.",
        enum=("create", "cancel"),
    ),
    task=StringSchema("Required for create: the task for the subagent to complete.", min_length=1),
    label=StringSchema("Display label for create."),
    temperature=NumberSchema(
        description="Sampling temperature for create; inherits the parent's runtime if omitted.",
        minimum=0.0,
        maximum=2.0,
    ),
    wait=BooleanSchema(
        description=(
            "For create: true waits for the result; false runs in background with a completion notification. "
            "Temporary sessions and hosts unable to receive background results always wait."
        ),
        default=False,
    ),
    task_id=StringSchema("Full task ID returned by create. Required for cancel.", min_length=1),
    required=["action"],
))
class SubagentTool(Tool):
    """Spawn and cancel subagent tasks owned by the current session."""

    def __init__(self, manager: SubagentManager):
        self._manager = manager

    @classmethod
    def create(cls, ctx: ToolContext) -> Tool:
        if ctx.subagent_manager is None:
            raise RuntimeError("SubagentTool requires an initialized subagent manager")
        return cls(ctx.subagent_manager)

    @property
    def name(self) -> str:
        return "subagent"

    @property
    def description(self) -> str:
        return (
            "Spawn or cancel subagent tasks for the current session. "
            "Background tasks send a completion notification with their session_key; "
            "use read_session with that session_key to inspect the result. "
            "Partial results or iteration limits do not mean completion."
        )

    @property
    def concurrency_safe(self) -> bool:
        return True

    async def execute(
        self, action: str, task_id: str | None = None, task: str | None = None,
        label: str | None = None, temperature: float | None = None, wait: bool = False, **kwargs: Any,
    ) -> str:
        if action == "create":
            if not task or not task.strip():
                return ToolResult.error("Error: create requires a non-empty task")
            return await self._create_task(task, label, temperature, wait)
        if action != "cancel":
            return ToolResult.error("Error: unknown subagent action")
        if not task_id:
            return ToolResult.error("Error: cancel requires task_id")
        try:
            status = await self._manager.cancel(task_id, current_request_session_key())
        except SubagentControlError as exc:
            return ToolResult.error(f"Error: {exc}")
        return json.dumps({
            **status.as_dict(),
            "session_key": SubagentSessions.key(status.task_id, status.owner),
        }, ensure_ascii=False)

    async def _create_task(
        self, task: str, label: str | None, temperature: float | None, wait: bool,
    ) -> str:
        request_ctx = current_request_context()
        if request_ctx is None or request_ctx.runtime is None:
            return ToolResult.error("Error: create requires an active model runtime")
        origin_channel = request_ctx.channel
        origin_chat_id = request_ctx.chat_id
        session_key = request_ctx.session_key or (
            f"{origin_channel}:{origin_chat_id}" if origin_channel and origin_chat_id else None
        )
        if not session_key:
            return ToolResult.error("Error: create requires an active session identity")
        run = self._manager.run_inline if (
            wait or not request_ctx.persist_session or not request_ctx.can_receive_background_results
        ) else self._manager.spawn
        return await run(
            task=task,
            label=label,
            origin_channel=origin_channel or "cli",
            origin_chat_id=origin_chat_id or "direct",
            session_key=session_key,
            origin_message_id=request_ctx.message_id,
            temperature=temperature,
            workspace_scope=current_workspace_scope(),
            runtime=request_ctx.runtime,
            origin_turn_id=request_ctx.turn_id,
            session_policy=SessionPolicy(persist=request_ctx.persist_session, log_content=request_ctx.log_content),
            session_generation=request_ctx.session_generation,
        )
