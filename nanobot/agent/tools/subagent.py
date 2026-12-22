# pyright: reportIncompatibleMethodOverride=false

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from nanobot.agent.named_agents.sessions import delegated_task_id
from nanobot.agent.subagent import SubagentControlError, SubagentService
from nanobot.agent.tools.base import Tool, ToolResult, tool_parameters
from nanobot.agent.tools.context import current_request_context, current_request_session_key
from nanobot.agent.tools.schema import (
    BooleanSchema,
    StringSchema,
    tool_parameters_schema,
)
from nanobot.runtime_context import RuntimeContextBlock, RuntimeContextProvider
from nanobot.security.workspace_access import current_workspace_scope
from nanobot.session.manager import SessionPolicy

if TYPE_CHECKING:
    from nanobot.agent.tools.context import RequestContext, ToolContext


@tool_parameters(tool_parameters_schema(
    action=StringSchema(
        "create starts a background subtask session; cancel stops an active background subtask.",
        enum=("create", "cancel"),
    ),
    task=StringSchema("Required for create: the task for the subagent to complete.", min_length=1),
    model_preset=StringSchema(
        "Optional configured LLM model preset name for create (only when switching models). "
        "Omit by default to inherit the parent session's model. "
        "Do not pass role or skill names; call learn_about_runtime(key='model_presets') first "
        "if you need a specific preset.",
        min_length=1,
    ),
    wait=BooleanSchema(
        description="For create: block this turn and return the result directly instead of running in the background.",
        default=False,
    ),
    task_id=StringSchema("Full task ID returned by create. Required for cancel.", min_length=1),
    required=["action"],
))
class SubagentTool(Tool):
    def __init__(self, service: SubagentService) -> None:
        self._service = service

    @classmethod
    def enabled(cls, ctx: ToolContext) -> bool:
        return ctx.subagent_service is not None

    @classmethod
    def create(cls, ctx: ToolContext) -> Tool:
        if ctx.subagent_service is None:
            raise RuntimeError("SubagentTool requires a subagent service")
        return cls(ctx.subagent_service)

    @property
    def name(self) -> str:
        return "subagent"

    @property
    def description(self) -> str:
        return (
            "Spawn or cancel background subtask sessions for the current session. "
            "Background tasks return an ID. Don't poll or duplicate the work. "
            "Completion wakes this session with the result and a session_key for read_session. "
            "Partial results or iteration limits do not mean completion."
        )

    @property
    def concurrency_safe(self) -> bool:
        return True

    def runtime_context_provider(self) -> RuntimeContextProvider:
        return self._task_context

    async def _task_context(self, request: RequestContext) -> RuntimeContextBlock | None:
        if delegated_task_id(request.metadata) is None:
            return None
        return RuntimeContextBlock(
            source="subagent",
            content=(
                "In this delegated task, subagent create always waits and returns results here. "
                "Issue independent, self-contained calls in the same turn to run them in parallel, "
                "then combine their results."
            ),
        )

    async def execute(
        self,
        action: str,
        task_id: str | None = None,
        task: str | None = None,
        model_preset: str | None = None,
        wait: bool = False,
        **kwargs: Any,
    ) -> str:
        if action == "create":
            if not task or not task.strip():
                return ToolResult.error("Error: create requires a non-empty task")
            return await self._create_task(task, model_preset, wait)
        if action != "cancel":
            return ToolResult.error("Error: unknown subagent action")
        if not task_id:
            return ToolResult.error("Error: cancel requires task_id")
        owner = current_request_session_key()
        if not owner:
            return ToolResult.error("Error: cancel requires an active session identity")
        try:
            record = await self._service.cancel(task_id, owner)
        except SubagentControlError as exc:
            return ToolResult.error(f"Error: {exc}")
        return json.dumps(record, ensure_ascii=False)

    async def _create_task(
        self,
        task: str,
        model_preset: str | None,
        wait: bool,
    ) -> str:
        request_ctx = current_request_context()
        if request_ctx is None:
            return ToolResult.error("Error: create requires an active request context")
        session_key = request_ctx.session_key or (
            f"{request_ctx.channel}:{request_ctx.chat_id}"
            if request_ctx.channel and request_ctx.chat_id
            else None
        )
        if not session_key:
            return ToolResult.error("Error: create requires an active session identity")
        effective_wait = (
            wait
            or not request_ctx.persist_session
            or not request_ctx.can_receive_background_results
            or delegated_task_id(request_ctx.metadata) is not None
        )
        try:
            return await self._service.create(
                task=task,
                parent_key=session_key,
                origin_turn_id=request_ctx.turn_id,
                origin_message_id=request_ctx.message_id,
                workspace_scope=current_workspace_scope(),
                model_preset=model_preset,
                wait=effective_wait,
                session_policy=SessionPolicy(
                    persist=request_ctx.persist_session,
                    log_content=request_ctx.log_content,
                ),
                parent_generation=request_ctx.session_generation,
            )
        except SubagentControlError as exc:
            return ToolResult.error(f"Error: {exc}")
