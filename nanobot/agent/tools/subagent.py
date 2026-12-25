# pyright: reportIncompatibleMethodOverride=false

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from nanobot.agent.subagent import (
    SUBAGENT_RUN_META,
    SubagentControlError,
    SubagentRecord,
    SubagentService,
)
from nanobot.agent.tools.base import Tool, ToolResult, tool_parameters
from nanobot.agent.tools.context import (
    BACKGROUND_CHECK_META,
    RequestContext,
    current_request_context,
    current_request_session_key,
)
from nanobot.agent.tools.schema import (
    BooleanSchema,
    StringSchema,
    tool_parameters_schema,
)
from nanobot.runtime_context import RuntimeContextBlock, RuntimeContextProvider
from nanobot.security.workspace_access import current_workspace_scope
from nanobot.session.manager import SessionPolicy

if TYPE_CHECKING:
    from nanobot.agent.tools.context import ToolContext

_LIVE_STATES = frozenset({"queued", "running", "waiting_input"})
_STEER_STATES = frozenset({"queued", "running"})
_WAITING_STATES = frozenset({"waiting_input"})
_CONTEXT_TASK_PREVIEW_CHARS = 120


def _compact(text: str, limit: int = _CONTEXT_TASK_PREVIEW_CHARS) -> str:
    single = " ".join(text.split())
    if len(single) <= limit:
        return single
    return single[: max(0, limit - 1)].rstrip() + "…"


@tool_parameters(tool_parameters_schema(
    action=StringSchema(
        "create starts a background subtask; cancel stops one; steer sends a follow-up instruction to a running task; "
        "answer submits the user's reply to a waiting_input task.",
        enum=("create", "cancel", "steer", "answer"),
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
    task_id=StringSchema(
        "Task ID or unique prefix returned by create or listed in active background tasks. "
        "Required for cancel and steer; optional for answer when exactly one task is waiting_input.",
        min_length=1,
    ),
    content=StringSchema(
        "Required for steer: follow-up instruction or correction for a running background task.",
        min_length=1,
    ),
    reply=StringSchema(
        "Required for answer: the user's decision or reply for a waiting_input background task.",
        min_length=1,
    ),
    question_id=StringSchema(
        "Optional for answer: pending question ID (defaults to the target task's active pending_question.id).",
        min_length=1,
    ),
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
            "Spawn, cancel, steer, or answer background subtask sessions for the current session. "
            "Background tasks return an ID. Don't poll or duplicate their work. "
            "Use steer to redirect a running task, cancel to stop one, or answer to reply to a waiting_input question."
        )

    @property
    def concurrency_safe(self) -> bool:
        return True

    def runtime_context_provider(self) -> RuntimeContextProvider:
        return self._active_subagents_context

    async def _active_subagents_context(self, request: RequestContext) -> RuntimeContextBlock | None:
        if request.metadata.get(SUBAGENT_RUN_META) or request.metadata.get(BACKGROUND_CHECK_META):
            return None
        owner = request.session_key
        if not owner:
            return None
        tasks = await self._service.alist_for_parent(owner)
        running = [
            task for task in tasks
            if not task["promoted"] and task["state"] in _STEER_STATES
        ]
        waiting = [
            task for task in tasks
            if not task["promoted"] and task["state"] == "waiting_input"
        ]
        if not running and not waiting:
            return None

        lines = ["Active background tasks for this chat (do not duplicate their work):"]
        for task in running:
            lines.append(
                f'- [{task["state"]}] task_id={task["task_id"]} | '
                f'request="{_compact(task["task_description"])}"'
            )
        for task in waiting:
            pq = task["pending_question"]
            qid = pq["id"] if pq is not None else ""
            lines.append(
                f'- [waiting_input] task_id={task["task_id"]} | question_id={qid} | '
                f'request="{_compact(task["task_description"])}"'
            )
            if pq is not None:
                situation = pq["situation"] or pq["context"]
                assessment = pq["assessment"] or pq["question"]
                lines.append(f"  situation: {_compact(situation, 160)}")
                lines.append(f"  assessment: {_compact(assessment, 200)}")
                if pq["options"]:
                    opts = "; ".join(f"{idx}. {opt}" for idx, opt in enumerate(pq["options"], 1))
                    lines.append(f"  options: {opts}")
        lines.append(
            "Instructions: If the user's message is an independent new question or request, "
            "answer it directly without touching these background tasks. "
            "If the user is cancelling, modifying/redirecting, or replying to one of these tasks, "
            "call `subagent` with action='cancel', action='steer', or action='answer'."
        )
        return RuntimeContextBlock(source="active_subagents", content="\n".join(lines))

    async def _resolve_target(
        self,
        owner: str,
        task_id: str | None,
        *,
        preferred_states: frozenset[str],
        auto_single_waiting: bool = False,
        action: str,
    ) -> tuple[SubagentRecord | None, str | None]:
        tasks = [task for task in await self._service.alist_for_parent(owner) if not task["promoted"]]
        clean_id = task_id.strip() if isinstance(task_id, str) else ""
        if not clean_id:
            if auto_single_waiting:
                waiting = [
                    task for task in tasks
                    if task["state"] == "waiting_input" and task["pending_question"] is not None
                ]
                if len(waiting) == 1:
                    return waiting[0], None
                if not waiting:
                    return None, "Error: no background task is currently waiting for input"
                return None, "Error: multiple background tasks are waiting for input; specify task_id"
            return None, f"Error: {action} requires task_id"

        for task in tasks:
            if task["task_id"] == clean_id:
                return task, None

        preferred_matches = [
            task for task in tasks
            if task["state"] in preferred_states and task["task_id"].startswith(clean_id)
        ]
        if len(preferred_matches) == 1:
            return preferred_matches[0], None
        if len(preferred_matches) > 1:
            return None, f"Error: task_id prefix '{clean_id}' matches multiple tasks; specify a longer task_id"

        all_matches = [task for task in tasks if task["task_id"].startswith(clean_id)]
        if len(all_matches) == 1:
            return all_matches[0], None
        if len(all_matches) > 1:
            return None, f"Error: task_id prefix '{clean_id}' matches multiple tasks; specify a longer task_id"
        return None, None

    async def execute(
        self,
        action: str,
        task_id: str | None = None,
        task: str | None = None,
        model_preset: str | None = None,
        wait: bool = False,
        content: str | None = None,
        reply: str | None = None,
        question_id: str | None = None,
        **kwargs: Any,
    ) -> str:
        if action == "create":
            if not task or not task.strip():
                return ToolResult.error("Error: create requires a non-empty task")
            return await self._create_task(task, model_preset, wait)

        request_ctx = current_request_context()
        owner = current_request_session_key()
        if not owner:
            return ToolResult.error(f"Error: {action} requires an active session identity")

        if action == "cancel":
            target, err = await self._resolve_target(
                owner, task_id, preferred_states=_LIVE_STATES, action="cancel",
            )
            if err is not None:
                return ToolResult.error(err)
            resolved_id = target["task_id"] if target is not None else (task_id or "").strip()
            try:
                record = await self._service.cancel(resolved_id, owner)
            except SubagentControlError as exc:
                return ToolResult.error(f"Error: {exc}")
            return json.dumps(record, ensure_ascii=False)

        if action == "steer":
            text = (content or reply or "").strip()
            if not text:
                return ToolResult.error("Error: steer requires non-empty content")
            target, err = await self._resolve_target(
                owner, task_id, preferred_states=_STEER_STATES, action="steer",
            )
            if err is not None:
                return ToolResult.error(err)
            resolved_id = target["task_id"] if target is not None else (task_id or "").strip()
            try:
                target_session = await self._service.send_message(
                    resolved_id,
                    owner,
                    text,
                    sender_generation=request_ctx.session_generation if request_ctx is not None else None,
                )
            except SubagentControlError as exc:
                return ToolResult.error(f"Error: {exc}")
            return json.dumps(
                {"status": "steered", "task_id": resolved_id, "session_key": target_session},
                ensure_ascii=False,
            )

        if action == "answer":
            text = (reply or content or "").strip()
            if not text:
                return ToolResult.error("Error: answer requires non-empty reply")
            target, err = await self._resolve_target(
                owner,
                task_id,
                preferred_states=_WAITING_STATES,
                auto_single_waiting=True,
                action="answer",
            )
            if err is not None:
                return ToolResult.error(err)
            if target is None:
                return ToolResult.error("Error: task unavailable")
            resolved_id = target["task_id"]
            pq = target["pending_question"]
            resolved_qid = (question_id or "").strip() or (pq["id"] if pq is not None else "")
            if not resolved_qid:
                return ToolResult.error("Error: task is not waiting for input")
            try:
                record = await self._service.answer(
                    resolved_id,
                    owner,
                    question_id=resolved_qid,
                    reply=text,
                )
            except SubagentControlError as exc:
                return ToolResult.error(f"Error: {exc}")
            return json.dumps(record, ensure_ascii=False)

        return ToolResult.error("Error: unknown subagent action")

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
