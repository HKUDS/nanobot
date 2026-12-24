"""Tools available only during a delegated worker's assignment."""

from collections.abc import Awaitable, Callable
from typing import Any

from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.schema import (
    ArraySchema,
    ObjectSchema,
    StringSchema,
    tool_parameters_schema,
)
from nanobot.session.agent_tasks import STEP_STATUSES, TaskStep, UserQuestion

_Update = Callable[[tuple[TaskStep, ...], tuple[str, str] | None], Awaitable[bool]]


class QuestionResult(str):
    """The call settles immediately. The answer will be a new user turn, never a tool result."""

    question: UserQuestion


class AskUser(Tool):
    _plugin_discoverable = False

    @property
    def name(self) -> str:
        return "ask_user"

    @property
    def description(self) -> str:
        return (
            "End this assignment's current turn only if missing user input prevents further progress. "
            "Call alone, with optional choices. Not for approvals, external waits or ordinary questions. "
            "An answer clarifies the task and does not authorize actions such as purchases."
        )

    @property
    def parameters(self) -> dict[str, Any]:
        return tool_parameters_schema(
            question=StringSchema("One question for the user.", min_length=1, max_length=1200),
            options=ArraySchema(StringSchema(min_length=1, max_length=120), max_items=6),
            required=["question"],
        )

    async def execute(self, **kwargs: Any) -> str:
        text = kwargs["question"].strip()
        options = tuple(option.strip() for option in kwargs.get("options", []))
        if not text or any(not option or "\n" in option for option in options) or len(set(options)) != len(options):
            return ToolResult.error("Provide a question and distinct, non-empty, single-line options.")
        result = QuestionResult("Question ready. Only a standalone call ends the turn.")
        result.question = UserQuestion(text, options)
        return result


class UpdateTask(Tool):
    _plugin_discoverable = False

    def __init__(self, update: _Update) -> None:
        self._update = update

    @property
    def name(self) -> str:
        return "update_task"

    @property
    def description(self) -> str:
        return (
            "For clear multi-step work, share a short plan and update it at milestones, not every turn. "
            "Optionally publish an interim deliverable with title and text. The final answer is saved automatically."
        )

    @property
    def parameters(self) -> dict[str, Any]:
        return tool_parameters_schema(
            steps=ArraySchema(ObjectSchema(
                text=StringSchema(min_length=1, max_length=160), status=StringSchema(enum=STEP_STATUSES),
                required=["text", "status"], additional_properties=False,
            ), description="Replace the whole plan, including finished steps.", min_items=1, max_items=12),
            title=StringSchema("Title of the interim deliverable.", min_length=1, max_length=160),
            text=StringSchema("Full text of the interim deliverable.", min_length=1),
        )

    async def execute(self, **kwargs: Any) -> str:
        steps = tuple(TaskStep(item["text"].strip(), item["status"]) for item in kwargs.get("steps", []))
        artifact = None
        if "title" in kwargs or "text" in kwargs:
            title, text = kwargs.get("title", "").strip(), kwargs.get("text", "")
            if not title or not text.strip():
                return ToolResult.error("Provide both title and text to publish a deliverable.")
            artifact = (title, text)
        if (not steps and not artifact) or any(not step.text for step in steps):
            return ToolResult.error("Provide non-empty steps or a deliverable.")
        if not await self._update(steps, artifact):
            return ToolResult.error("This assignment is no longer active.")
        return "Task updated."


def assignment_tools(available: ToolRegistry, update: _Update | None = None) -> ToolRegistry:
    """Never register assignment tools globally or expose them to later direct turns in the work chat."""
    tools = ToolRegistry()
    tools.disabled_names = available.disabled_names
    for name in available.tool_names:
        if tool := available.get(name):
            tools.register(tool)
    if "ask_user" not in tools.disabled_names:
        tools.register(AskUser())
    if update and "update_task" not in tools.disabled_names:
        tools.register(UpdateTask(update))
    return tools
