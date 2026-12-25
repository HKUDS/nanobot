from __future__ import annotations

import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, TypedDict, cast
from uuid import uuid4

from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.context import BACKGROUND_CHECK_META, RequestContext
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.schema import (
    ArraySchema,
    BooleanSchema,
    ObjectSchema,
    StringSchema,
    tool_parameters_schema,
)
from nanobot.runtime_context import RuntimeContextBlock, RuntimeContextProvider

SITUATION_MAX_CHARS = 200
BACKGROUND_MAX_CHARS = 200
ASSESSMENT_MAX_CHARS = 280
OPTION_LABEL_MAX_CHARS = 80
OPTION_TRADEOFF_MAX_CHARS = 140
MAX_OPTIONS = 4

# Legacy bounds preserved for backward compatibility with older callers/payloads.
CONTEXT_MAX_CHARS = 240
QUESTION_MAX_CHARS = 600
OPTION_MAX_CHARS = 120


class DecisionOptionPayload(TypedDict):
    label: str
    tradeoff: str
    recommended: bool


@dataclass(frozen=True, slots=True)
class DecisionOption:
    label: str
    tradeoff: str = ""
    recommended: bool = False

    def to_payload(self) -> DecisionOptionPayload:
        return {
            "label": self.label,
            "tradeoff": self.tradeoff,
            "recommended": self.recommended,
        }

    @classmethod
    def from_payload(cls, raw: object) -> DecisionOption | None:
        if isinstance(raw, str):
            label = raw.strip()
            if not label or "\n" in label or "\r" in label:
                return None
            return cls(label=label)
        if not isinstance(raw, Mapping):
            return None
        data = cast(Mapping[str, object], raw)
        raw_label = data.get("label")
        if not isinstance(raw_label, str):
            return None
        label = raw_label.strip()
        if not label or "\n" in label or "\r" in label:
            return None
        raw_tradeoff = data.get("tradeoff", "")
        if raw_tradeoff is None:
            tradeoff = ""
        elif isinstance(raw_tradeoff, str):
            tradeoff = " ".join(raw_tradeoff.split())
        else:
            return None
        raw_recommended = data.get("recommended", False)
        if not isinstance(raw_recommended, bool):
            return None
        return cls(label=label, tradeoff=tradeoff, recommended=raw_recommended)


class PendingQuestionPayload(TypedDict):
    id: str
    context: str
    question: str
    options: list[str]
    asked_at: float
    situation: str
    background: str
    assessment: str
    option_details: list[DecisionOptionPayload]


def _derive_context(situation: str, background: str) -> str:
    if situation and background:
        return f"{situation} — {background}"
    return situation or background


@dataclass(frozen=True, slots=True)
class PendingQuestion:
    id: str
    context: str
    question: str
    options: tuple[str, ...] = ()
    asked_at: float = field(default_factory=time.time)
    situation: str = ""
    background: str = ""
    assessment: str = ""
    option_details: tuple[DecisionOption, ...] = ()

    def to_payload(self) -> PendingQuestionPayload:
        situation = self.situation or self.context
        background = self.background
        assessment = self.assessment or self.question
        context = self.context or _derive_context(situation, background)
        question = self.question or assessment
        details = (
            [opt.to_payload() for opt in self.option_details]
            if self.option_details
            else [DecisionOption(label=opt).to_payload() for opt in self.options]
        )
        options = [item["label"] for item in details]
        return {
            "id": self.id,
            "context": context,
            "question": question,
            "options": options,
            "asked_at": self.asked_at,
            "situation": situation,
            "background": background,
            "assessment": assessment,
            "option_details": details,
        }

    @classmethod
    def from_payload(cls, raw: object) -> PendingQuestion | None:
        if not isinstance(raw, Mapping):
            return None
        data = cast(Mapping[str, object], raw)
        qid = data.get("id")
        asked_at = data.get("asked_at")
        if (
            not isinstance(qid, str)
            or not qid.strip()
            or isinstance(asked_at, bool)
            or not isinstance(asked_at, (int, float))
        ):
            return None

        raw_situation = data.get("situation")
        raw_background = data.get("background")
        raw_assessment = data.get("assessment")
        raw_context = data.get("context")
        raw_question = data.get("question")

        situation = raw_situation.strip() if isinstance(raw_situation, str) else ""
        background = raw_background.strip() if isinstance(raw_background, str) else ""
        assessment = raw_assessment.strip() if isinstance(raw_assessment, str) else ""
        context = raw_context.strip() if isinstance(raw_context, str) else ""
        question = raw_question.strip() if isinstance(raw_question, str) else ""

        effective_context = context or _derive_context(situation, background)
        effective_question = question or assessment
        if not effective_context or not effective_question:
            return None
        if not situation:
            situation = context
        if not assessment:
            assessment = question

        option_details: list[DecisionOption] = []
        raw_details = data.get("option_details")
        if raw_details is not None:
            if not isinstance(raw_details, list):
                return None
            for item in cast(list[object], raw_details):
                parsed = DecisionOption.from_payload(item)
                if parsed is None:
                    return None
                option_details.append(parsed)
        else:
            raw_options = data.get("options", [])
            if not isinstance(raw_options, list):
                return None
            for item in cast(list[object], raw_options):
                parsed = DecisionOption.from_payload(item)
                if parsed is None:
                    return None
                option_details.append(parsed)

        options = tuple(opt.label for opt in option_details)
        return cls(
            id=qid.strip(),
            context=effective_context,
            question=effective_question,
            options=options,
            asked_at=float(asked_at),
            situation=situation,
            background=background,
            assessment=assessment,
            option_details=tuple(option_details),
        )

    def render(self) -> str:
        lines: list[str] = []
        if self.situation and self.background:
            lines.append(self.situation)
            lines.append(self.background)
        else:
            lines.append(self.context)
        lines.append("")
        lines.append(self.assessment or self.question)
        details = self.option_details or tuple(DecisionOption(label=opt) for opt in self.options)
        if details:
            lines.append("")
            for idx, opt in enumerate(details, 1):
                entry = f"{idx}. {opt.label}"
                if opt.recommended:
                    entry += " (Recommended)"
                if opt.tradeoff:
                    entry += f" — {opt.tradeoff}"
                lines.append(entry)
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


async def _ask_user_policy_context(request: RequestContext) -> RuntimeContextBlock | None:
    from nanobot.agent.subagent import SUBAGENT_RUN_META

    subagent_run_id = request.metadata.get(SUBAGENT_RUN_META)
    if (
        not isinstance(subagent_run_id, str)
        or not subagent_run_id
        or request.metadata.get(BACKGROUND_CHECK_META)
    ):
        return None
    return RuntimeContextBlock(
        source="ask_user_policy",
        content=(
            "You are running as an asynchronous background task without a live chat screen. "
            "Your final plain-text response terminates this task and is delivered as the final answer — "
            "the user will NOT be prompted to reply to plain text. "
            "Never finish a turn with a clarifying question in plain text. "
            "Whenever you are blocked on ambiguity (such as a likely typo, missing target, or conflicting constraints) "
            "that you cannot resolve from available tools/files, call `ask_user` alone with "
            "`situation`, `background`, `assessment`, and concrete `options` so the task pauses and lets the user decide."
        ),
    )


class AskUserTool(Tool):
    _plugin_discoverable = False

    @property
    def name(self) -> str:
        return "ask_user"

    @property
    def description(self) -> str:
        return (
            "Pause this background task and ask the user a single blocking decision or clarification "
            "question when you cannot reasonably proceed without their input. "
            "Call alone (never combined with other tool calls) so the turn yields cleanly and frees the slot. "
            "Do NOT use for routine errors you can fix yourself, progress updates, or permission approvals. "
            "Provide structured situation, background, assessment, and 0-4 concrete options with tradeoffs "
            "so the user can decide in seconds without re-reading earlier context. "
            "An answer clarifies scope or preferences only and does not authorize destructive or external actions."
        )

    @property
    def parameters(self) -> dict[str, Any]:
        return tool_parameters_schema(
            situation=StringSchema(
                "Current goal and concrete blocker or decision point (1 concise sentence, 1-200 chars).",
                min_length=1,
                max_length=SITUATION_MAX_CHARS,
            ),
            background=StringSchema(
                "Verified facts or evidence already gathered so the user can decide without re-checking (1-200 chars).",
                min_length=1,
                max_length=BACKGROUND_MAX_CHARS,
            ),
            assessment=StringSchema(
                "Specific question for the user plus your recommendation if one choice is safer or better (1-280 chars).",
                min_length=1,
                max_length=ASSESSMENT_MAX_CHARS,
            ),
            options=ArraySchema(
                ObjectSchema(
                    label=StringSchema(
                        "Short single-line choice label (1-80 chars).",
                        min_length=1,
                        max_length=OPTION_LABEL_MAX_CHARS,
                    ),
                    tradeoff=StringSchema(
                        "Brief tradeoff or consequence of choosing this option (0-140 chars).",
                        max_length=OPTION_TRADEOFF_MAX_CHARS,
                    ),
                    recommended=BooleanSchema(
                        description="Set true on the recommended choice if there is one.",
                        default=False,
                    ),
                    required=["label"],
                    additional_properties=False,
                ),
                description="Optional 0 to 4 distinct concrete choices.",
                max_items=MAX_OPTIONS,
            ),
            required=["situation", "background", "assessment"],
        )

    def runtime_context_provider(self) -> RuntimeContextProvider:
        return _ask_user_policy_context

    def validate_params(self, params: dict[str, Any]) -> list[str]:
        if not isinstance(cast(object, params), dict):
            return [f"parameters must be an object, got {type(params).__name__}"]
        uses_structured = any(key in params for key in ("situation", "background", "assessment"))
        uses_legacy = not uses_structured and ("context" in params or "question" in params)
        if uses_legacy:
            allowed_keys = {"context", "question", "options"}
            extra = set(params) - allowed_keys
            if extra:
                return [f"unexpected parameter(s): {', '.join(sorted(extra))}"]
            return []
        if uses_structured and isinstance(params.get("options"), list):
            raw_opts = cast(list[object], params["options"])
            if any(isinstance(item, str) for item in raw_opts):
                normalized = {
                    **params,
                    "options": [
                        {"label": item} if isinstance(item, str) else item
                        for item in raw_opts
                    ],
                }
                return super().validate_params(normalized)
        return super().validate_params(params)

    @staticmethod
    def _parse_options(raw_options: object, *, legacy: bool) -> tuple[list[DecisionOption] | None, str | None]:
        if not isinstance(raw_options, list):
            return None, "options must be an array of 0-4 distinct choices."
        option_items = cast(list[object], raw_options)
        if len(option_items) > MAX_OPTIONS:
            return None, f"Provide at most {MAX_OPTIONS} options."

        label_limit = OPTION_MAX_CHARS if legacy else OPTION_LABEL_MAX_CHARS
        cleaned: list[DecisionOption] = []
        for item in option_items:
            if isinstance(item, str):
                label = item.strip()
                if not label or len(label) > label_limit or "\n" in label or "\r" in label:
                    return None, f"Each option label must be a non-empty single-line string (1-{label_limit} chars)."
                cleaned.append(DecisionOption(label=label))
                continue
            if not isinstance(item, Mapping):
                return None, "Each option must be an object with label (and optional tradeoff/recommended)."
            data = cast(Mapping[str, object], item)
            raw_label = data.get("label")
            if not isinstance(raw_label, str):
                return None, f"Each option label must be a non-empty single-line string (1-{label_limit} chars)."
            label = raw_label.strip()
            if not label or len(label) > label_limit or "\n" in label or "\r" in label:
                return None, f"Each option label must be a non-empty single-line string (1-{label_limit} chars)."
            raw_tradeoff = data.get("tradeoff", "")
            if raw_tradeoff is None:
                tradeoff = ""
            elif isinstance(raw_tradeoff, str):
                tradeoff = " ".join(raw_tradeoff.split())
                if len(tradeoff) > OPTION_TRADEOFF_MAX_CHARS:
                    return None, f"Option tradeoff must be at most {OPTION_TRADEOFF_MAX_CHARS} chars."
            else:
                return None, "Option tradeoff must be a string."
            raw_recommended = data.get("recommended", False)
            if not isinstance(raw_recommended, bool):
                return None, "Option recommended must be a boolean."
            cleaned.append(DecisionOption(label=label, tradeoff=tradeoff, recommended=raw_recommended))

        labels = [opt.label for opt in cleaned]
        if len(set(labels)) != len(labels):
            return None, "Options must be distinct."
        return cleaned, None

    async def execute(self, **kwargs: Any) -> str:
        raw_options = kwargs.get("options", [])
        uses_structured = any(key in kwargs for key in ("situation", "background", "assessment"))

        if uses_structured:
            raw_situation = kwargs.get("situation")
            raw_background = kwargs.get("background")
            raw_assessment = kwargs.get("assessment")
            situation = raw_situation.strip() if isinstance(raw_situation, str) else ""
            background = raw_background.strip() if isinstance(raw_background, str) else ""
            assessment = raw_assessment.strip() if isinstance(raw_assessment, str) else ""
            if (
                not situation
                or len(situation) > SITUATION_MAX_CHARS
                or not background
                or len(background) > BACKGROUND_MAX_CHARS
                or not assessment
                or len(assessment) > ASSESSMENT_MAX_CHARS
            ):
                return ToolResult.error(
                    f"Provide situation (1-{SITUATION_MAX_CHARS} chars), "
                    f"background (1-{BACKGROUND_MAX_CHARS} chars), "
                    f"and assessment (1-{ASSESSMENT_MAX_CHARS} chars)."
                )
            parsed_options, opt_err = self._parse_options(raw_options, legacy=False)
            if opt_err is not None or parsed_options is None:
                return ToolResult.error(opt_err or "Invalid options.")
            pending = PendingQuestion(
                id=uuid4().hex,
                context=_derive_context(situation, background),
                question=assessment,
                options=tuple(opt.label for opt in parsed_options),
                asked_at=time.time(),
                situation=situation,
                background=background,
                assessment=assessment,
                option_details=tuple(parsed_options),
            )
            return QuestionResult(
                "Question ready. Only a standalone ask_user call yields the turn to wait for the user's answer.",
                question=pending,
            )

        # Legacy {context, question, options} fallback for backward compatibility.
        raw_context = kwargs.get("context")
        raw_question = kwargs.get("question")
        context = raw_context.strip() if isinstance(raw_context, str) else ""
        question = raw_question.strip() if isinstance(raw_question, str) else ""
        if (
            not context
            or len(context) > CONTEXT_MAX_CHARS
            or not question
            or len(question) > QUESTION_MAX_CHARS
        ):
            return ToolResult.error(
                f"Provide situation (1-{SITUATION_MAX_CHARS} chars), "
                f"background (1-{BACKGROUND_MAX_CHARS} chars), and assessment (1-{ASSESSMENT_MAX_CHARS} chars), "
                f"or legacy context (1-{CONTEXT_MAX_CHARS} chars) and question (1-{QUESTION_MAX_CHARS} chars)."
            )
        parsed_options, opt_err = self._parse_options(raw_options, legacy=True)
        if opt_err is not None or parsed_options is None:
            return ToolResult.error(opt_err or "Invalid options.")
        pending = PendingQuestion(
            id=uuid4().hex,
            context=context,
            question=question,
            options=tuple(opt.label for opt in parsed_options),
            asked_at=time.time(),
            situation=context[:SITUATION_MAX_CHARS],
            background="",
            assessment=question[:ASSESSMENT_MAX_CHARS],
            option_details=tuple(parsed_options),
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
