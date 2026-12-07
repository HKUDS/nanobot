import pytest

from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.utils.evaluator import (
    EVALUATOR_PROMPT_MAX_CHARS,
    default_evaluator_prompt,
    evaluate_response,
    evaluator_prompt_file,
    resolve_evaluator_prompt,
)


class DummyProvider(LLMProvider):
    def __init__(self, responses: list[LLMResponse]):
        super().__init__(provider_name="dummy")
        self._responses = list(responses)

    async def chat(self, *args, **kwargs) -> LLMResponse:
        if self._responses:
            return self._responses.pop(0)
        return LLMResponse(content="", tool_calls=[])

    def get_default_model(self) -> str:
        return "test-model"


def _eval_tool_call(should_notify: bool, reason: str = "") -> LLMResponse:
    return LLMResponse(
        content="",
        tool_calls=[
            ToolCallRequest(
                id="eval_1",
                name="evaluate_notification",
                arguments={"should_notify": should_notify, "reason": reason},
            )
        ],
    )


_EVAL_PROMPT = "You are a notification gate. Call evaluate_notification."


def test_resolve_evaluator_prompt_overrides_and_truncation(tmp_path) -> None:
    # Valid workspace override is trimmed and used.
    ws_valid = tmp_path / "valid"
    ws_valid.mkdir()
    path = evaluator_prompt_file(ws_valid)
    path.parent.mkdir()
    path.write_text("Custom evaluator prompt.\n", encoding="utf-8")
    assert resolve_evaluator_prompt(ws_valid) == "Custom evaluator prompt."

    # Empty/whitespace override falls back to default.
    ws_empty = tmp_path / "empty"
    ws_empty.mkdir()
    path = evaluator_prompt_file(ws_empty)
    path.parent.mkdir()
    path.write_text("  \n", encoding="utf-8")
    assert resolve_evaluator_prompt(ws_empty) == default_evaluator_prompt()

    # Undecodable UTF-16 override falls back to default.
    ws_bad = tmp_path / "undecodable"
    ws_bad.mkdir()
    path = evaluator_prompt_file(ws_bad)
    path.parent.mkdir()
    path.write_bytes("Custom evaluator prompt.".encode("utf-16"))
    assert resolve_evaluator_prompt(ws_bad) == default_evaluator_prompt()

    # Oversized override is capped and annotated as truncated.
    ws_cap = tmp_path / "capped"
    ws_cap.mkdir()
    path = evaluator_prompt_file(ws_cap)
    path.parent.mkdir()
    path.write_text("x" * (EVALUATOR_PROMPT_MAX_CHARS + 1), encoding="utf-8")
    prompt = resolve_evaluator_prompt(ws_cap)
    assert prompt.startswith("x" * EVALUATOR_PROMPT_MAX_CHARS)
    assert prompt.endswith("... (truncated)")


@pytest.mark.asyncio
async def test_evaluate_response_boolean_decisions_and_invalid_defaults() -> None:
    assert await evaluate_response(
        "Task completed with results", "check emails",
        DummyProvider([_eval_tool_call(True, "user asked to be reminded")]), "m",
        evaluator_prompt=_EVAL_PROMPT,
    ) is True
    assert await evaluate_response(
        "All clear, no updates", "check status",
        DummyProvider([_eval_tool_call(False, "routine check, nothing new")]), "m",
        evaluator_prompt=_EVAL_PROMPT,
    ) is False

    for default_notify in (False, True):
        for decision in ("false", "true", 0, 1, None, [], {"notify": True}):
            response = LLMResponse(
                content="",
                tool_calls=[ToolCallRequest(
                    id="eval_1", name="evaluate_notification",
                    arguments={"should_notify": decision},
                )],
            )
            result = await evaluate_response(
                "All clear", "check status", DummyProvider([response]), "m",
                evaluator_prompt=_EVAL_PROMPT, default_notify=default_notify,
            )
            assert result is default_notify, f"decision={decision!r}, default={default_notify}"


@pytest.mark.asyncio
async def test_evaluate_response_error_and_no_tool_call_fallbacks() -> None:
    class FailingProvider(DummyProvider):
        async def chat(self, *args, **kwargs) -> LLMResponse:
            raise RuntimeError("provider down")

    for default_notify in (True, False):
        assert await evaluate_response(
            "some response", "some task", FailingProvider([]), "m",
            evaluator_prompt=_EVAL_PROMPT, default_notify=default_notify,
        ) is default_notify
        assert await evaluate_response(
            "some response", "some task",
            DummyProvider([LLMResponse(content="text only", tool_calls=[])]), "m",
            evaluator_prompt=_EVAL_PROMPT, default_notify=default_notify,
        ) is default_notify
