"""A delegated worker's structured final response when only the user can supply missing information."""

from typing import Any

from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.schema import ArraySchema, StringSchema, tool_parameters_schema
from nanobot.session.agent_tasks import UserQuestion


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


def assignment_tools(available: ToolRegistry) -> ToolRegistry:
    """Never register ask_user globally or expose it to later direct turns in the work chat."""
    if "ask_user" in available.disabled_names:
        return available
    tools = ToolRegistry()
    tools.disabled_names = available.disabled_names
    for name in available.tool_names:
        if tool := available.get(name):
            tools.register(tool)
    tools.register(AskUser())
    return tools
