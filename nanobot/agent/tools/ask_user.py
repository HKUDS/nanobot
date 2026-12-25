from __future__ import annotations

import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, TypedDict, cast
from uuid import uuid4

from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.schema import ArraySchema, StringSchema, tool_parameters_schema

CONTEXT_MAX_CHARS = 240
QUESTION_MAX_CHARS = 600
MAX_OPTIONS = 4
OPTION_MAX_CHARS = 120


class PendingQuestionPayload(TypedDict):
    id: str
    context: str
    question: str
    options: list[str]
    asked_at: float


@dataclass(frozen=True, slots=True)
class PendingQuestion:
    id: str
    context: str
    question: str
    options: tuple[str, ...] = ()
    asked_at: float = field(default_factory=time.time)

    def to_payload(self) -> PendingQuestionPayload:
        return {
            "id": self.id,
            "context": self.context,
            "question": self.question,
            "options": list(self.options),
            "asked_at": self.asked_at,
        }

    @classmethod
    def from_payload(cls, raw: object) -> PendingQuestion | None:
        if not isinstance(raw, Mapping):
            return None
        data = cast(Mapping[str, object], raw)
        qid = data.get("id")
        context = data.get("context")
        question = data.get("question")
        asked_at = data.get("asked_at")
        raw_options = data.get("options", [])
        if (
            not isinstance(qid, str)
            or not qid.strip()
            or not isinstance(context, str)
            or not context.strip()
            or not isinstance(question, str)
            or not question.strip()
            or isinstance(asked_at, bool)
            or not isinstance(asked_at, (int, float))
            or not isinstance(raw_options, list)
        ):
            return None
        options: list[str] = []
        for item in cast(list[object], raw_options):
            if not isinstance(item, str) or not item.strip():
                return None
            options.append(item.strip())
        return cls(
            id=qid.strip(),
            context=context.strip(),
            question=question.strip(),
            options=tuple(options),
            asked_at=float(asked_at),
        )

    def render(self) -> str:
        lines = [self.context, "", self.question]
        if self.options:
            lines.append("")
            lines.extend(f"{idx}. {opt}" for idx, opt in enumerate(self.options, 1))
        return "\n".join(lines)


class QuestionResult(str):
    """Returned by AskUserTool. Only a standalone call yields the turn cleanly."""

    question: PendingQuestion

    def __new__(cls, content: str, *, question: PendingQuestion | None = None) -> QuestionResult:
        obj = str.__new__(cls, content)
        if question is not None:
            obj.question = question
        return obj

    def __copy__(self) -> QuestionResult:
        return QuestionResult(str(self), question=getattr(self, "question", None))

    def __deepcopy__(self, memo: dict[int, Any]) -> QuestionResult:
        _ = memo
        return QuestionResult(str(self), question=getattr(self, "question", None))


class AskUserTool(Tool):
    _plugin_discoverable = False

    @property
    def name(self) -> str:
        return "ask_user"

    @property
    def description(self) -> str:
        return (
            "Pause this background task and ask the user a single blocking decision or preference "
            "question when you cannot reasonably proceed without their input. "
            "Call alone (never combined with other tool calls) so the turn yields cleanly and frees the slot. "
            "Do NOT use for routine errors you can fix yourself, progress updates, or permission approvals. "
            "Always provide a 1-sentence context summarizing the goal and verified facts found so far. "
            "An answer clarifies scope or preferences only and does not authorize destructive or external actions."
        )

    @property
    def parameters(self) -> dict[str, Any]:
        return tool_parameters_schema(
            context=StringSchema(
                "One sentence summarizing the goal and verified facts found so far so the user can decide immediately.",
                min_length=1,
                max_length=CONTEXT_MAX_CHARS,
            ),
            question=StringSchema(
                "Exact decision or clarification needed from the user.",
                min_length=1,
                max_length=QUESTION_MAX_CHARS,
            ),
            options=ArraySchema(
                StringSchema(min_length=1, max_length=OPTION_MAX_CHARS),
                description="Optional 0 to 4 distinct, non-empty, single-line choices.",
                max_items=MAX_OPTIONS,
            ),
            required=["context", "question"],
        )

    async def execute(self, **kwargs: Any) -> str:
        raw_context = kwargs.get("context")
        raw_question = kwargs.get("question")
        raw_options = kwargs.get("options", [])

        context = raw_context.strip() if isinstance(raw_context, str) else ""
        question = raw_question.strip() if isinstance(raw_question, str) else ""
        if (
            not context
            or len(context) > CONTEXT_MAX_CHARS
            or not question
            or len(question) > QUESTION_MAX_CHARS
            or not isinstance(raw_options, list)
        ):
            return ToolResult.error(
                "Provide context (1-240 chars), question (1-600 chars), and 0-4 distinct non-empty single-line options."
            )
        option_items = cast(list[object], raw_options)
        if len(option_items) > MAX_OPTIONS:
            return ToolResult.error(
                "Provide context (1-240 chars), question (1-600 chars), and 0-4 distinct non-empty single-line options."
            )

        cleaned_options: list[str] = []
        for item in option_items:
            if not isinstance(item, str):
                return ToolResult.error("Each option must be a non-empty single-line string (1-120 chars).")
            opt = item.strip()
            if not opt or len(opt) > OPTION_MAX_CHARS or "\n" in opt or "\r" in opt:
                return ToolResult.error("Each option must be a non-empty single-line string (1-120 chars).")
            cleaned_options.append(opt)

        if len(set(cleaned_options)) != len(cleaned_options):
            return ToolResult.error("Options must be distinct.")

        pending = PendingQuestion(
            id=uuid4().hex,
            context=context,
            question=question,
            options=tuple(cleaned_options),
            asked_at=time.time(),
        )
        return QuestionResult(
            "Question ready. Only a standalone ask_user call yields the turn to wait for the user's answer.",
            question=pending,
        )


def with_ask_user_tool(available: ToolRegistry) -> ToolRegistry:
    """Return a per-turn ToolRegistry including AskUserTool without mutating the shared registry."""
    if "ask_user" in available.disabled_names or available.has("ask_user"):
        return available
    scoped = ToolRegistry()
    scoped.disabled_names = available.disabled_names
    for name in available.tool_names:
        if (tool := available.get(name)) is not None:
            scoped.register(tool)
    scoped.register(AskUserTool())
    return scoped
