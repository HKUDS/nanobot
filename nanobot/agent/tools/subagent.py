# pyright: reportIncompatibleMethodOverride=false

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any, cast

from nanobot.agent.subagent import (
    SubagentControlError,
    SubagentService,
    SubagentTaskSpec,
)
from nanobot.agent.tools.base import Tool, ToolResult, tool_parameters
from nanobot.agent.tools.context import current_request_context, current_request_session_key
from nanobot.agent.tools.schema import (
    ArraySchema,
    BooleanSchema,
    ObjectSchema,
    StringSchema,
    tool_parameters_schema,
)
from nanobot.security.workspace_access import current_workspace_scope
from nanobot.session.manager import SessionPolicy

if TYPE_CHECKING:
    from nanobot.agent.tools.context import ToolContext


@tool_parameters(tool_parameters_schema(
    action=StringSchema(
        "create starts one or more subtask sessions; cancel stops an active background subtask.",
        enum=("create", "cancel"),
    ),
    task=StringSchema(
        "Task for a single subtask (use tasks for parallel subtasks).",
        min_length=1,
    ),
    title=StringSchema(
        "Optional short title for a single subtask.",
        min_length=1,
        max_length=80,
    ),
    tasks=ArraySchema(
        items=ObjectSchema(
            task=StringSchema("Self-contained subtask instructions.", min_length=1),
            title=StringSchema("Optional short subtask title.", min_length=1, max_length=80),
            model_preset=StringSchema("Optional model preset override for this subtask.", min_length=1),
            required=["task"],
            additional_properties=False,
        ),
        description="Create multiple subtasks in parallel in one call (cannot be combined with task).",
        min_items=1,
        max_items=16,
    ),
    model_preset=StringSchema(
        "Optional configured LLM model preset name for create (only when switching models). "
        "Omit by default to inherit the parent session's model. "
        "Do not pass role or skill names; call learn_about_runtime(key='model_presets') first "
        "if you need a specific preset.",
        min_length=1,
    ),
    wait=BooleanSchema(
        description=(
            "For create: wait for all created subtasks in parallel and return their results in this turn "
            "instead of waking this session later."
        ),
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
            "Spawn single or parallel subtask sessions (create with task or tasks), or cancel an active "
            "background subtask. Use wait=true to run subtasks in parallel and return results in this turn; "
            "omit wait for background execution (sibling background subtasks coalesce into one wakeup "
            "with session_keys for read_session)."
        )

    @property
    def concurrency_safe(self) -> bool:
        return True

    async def execute(
        self,
        action: str,
        task_id: str | None = None,
        task: str | None = None,
        title: str | None = None,
        tasks: list[object] | None = None,
        model_preset: str | None = None,
        wait: bool = False,
        **kwargs: Any,
    ) -> str:
        if action == "create":
            if task is not None and tasks is not None:
                return ToolResult.error("Error: pass either task or tasks, not both")
            if tasks is not None:
                if not tasks:
                    return ToolResult.error("Error: create requires a non-empty tasks list")
                specs: list[SubagentTaskSpec] = []
                for item in tasks:
                    if not isinstance(item, dict):
                        return ToolResult.error("Error: each tasks entry must be an object")
                    entry = cast(dict[str, Any], item)
                    raw_task = entry.get("task")
                    if not isinstance(raw_task, str) or not raw_task.strip():
                        return ToolResult.error("Error: each tasks entry requires a non-empty task")
                    raw_title = entry.get("title")
                    if raw_title is not None and not isinstance(raw_title, str):
                        return ToolResult.error("Error: task title must be a string")
                    raw_preset = entry.get("model_preset")
                    if raw_preset is not None and not isinstance(raw_preset, str):
                        return ToolResult.error("Error: task model_preset must be a string")
                    specs.append(SubagentTaskSpec(
                        task=raw_task,
                        title=raw_title,
                        model_preset=raw_preset if raw_preset is not None else model_preset,
                    ))
                return await self._create_tasks(specs, wait=wait, batch=True)
            if not task or not task.strip():
                return ToolResult.error("Error: create requires a non-empty task")
            return await self._create_tasks(
                [SubagentTaskSpec(task=task, title=title, model_preset=model_preset)],
                wait=wait,
                batch=False,
            )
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

    async def _create_tasks(
        self,
        specs: list[SubagentTaskSpec],
        *,
        wait: bool,
        batch: bool,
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
        )
        try:
            outputs = await self._service.create_many(
                specs,
                parent_key=session_key,
                origin_turn_id=request_ctx.turn_id,
                origin_message_id=request_ctx.message_id,
                workspace_scope=current_workspace_scope(),
                wait=effective_wait,
                session_policy=SessionPolicy(
                    persist=request_ctx.persist_session,
                    log_content=request_ctx.log_content,
                ),
                parent_generation=request_ctx.session_generation,
            )
        except SubagentControlError as exc:
            return ToolResult.error(f"Error: {exc}")

        if not batch:
            out = outputs[0]
            if not effective_wait:
                return f"Subagent started (id: {out.task_id})."
            if out.promoted:
                return out.result
            return (
                f"[Subagent '{out.title}' {out.state} "
                f"(id: {out.task_id}, session_key: {out.session_key})]\n{out.result}"
            )

        if not effective_wait:
            lines = [f"- {out.title} (id: {out.task_id})" for out in outputs]
            return f"Started {len(outputs)} subagents:\n" + "\n".join(lines)

        sections = [
            out.result
            if out.promoted
            else (
                f"## {idx}. {out.title} [{out.state}] "
                f"(id: {out.task_id}, session_key: {out.session_key})\n{out.result}"
            )
            for idx, out in enumerate(outputs, 1)
        ]
        return "\n\n".join(sections)
