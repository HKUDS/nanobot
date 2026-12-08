from nanobot.utils.runtime import (
    build_budget_exhausted_finalization_message,
    build_empty_length_recovery_message,
    build_finalization_retry_message,
    build_length_recovery_message,
    build_truncated_tool_call_recovery_message,
    lower_reasoning_effort,
)


def test_length_recovery_message_anchors_the_existing_tail() -> None:
    omitted_prefix = "OMITTED_PREFIX"
    tail = "x" * 64

    message = build_length_recovery_message(omitted_prefix + tail)

    assert message["role"] == "user"
    assert omitted_prefix not in message["content"]
    assert f"<already_delivered_tail>\n{tail}\n</already_delivered_tail>" in message["content"]
    assert "Output only new continuation text" in message["content"]
    assert "Keep reasoning brief" not in message["content"]

    brief = build_length_recovery_message(omitted_prefix + tail, brief_reasoning=True)
    assert f"<already_delivered_tail>\n{tail}\n</already_delivered_tail>" in brief["content"]
    assert "Keep reasoning brief" in brief["content"]


def test_length_recovery_template_variants_and_reasoning_stepdown() -> None:
    empty_msg = build_empty_length_recovery_message()
    assert empty_msg["role"] == "user"
    assert "Keep reasoning brief" in empty_msg["content"]

    tool_msg = build_truncated_tool_call_recovery_message(
        ["write_file", "write_file", "edit_file"],
        partial_content="Writing now.",
    )
    assert tool_msg["role"] == "user"
    assert "was NOT executed" in tool_msg["content"]
    assert "Truncated tool call(s): write_file, edit_file." in tool_msg["content"]
    assert "already delivered to the user" in tool_msg["content"]

    assert build_finalization_retry_message()["content"] == (
        "Please provide your response to the user based on the conversation above."
    )
    assert "tool-call budget" in build_budget_exhausted_finalization_message()["content"]

    assert lower_reasoning_effort("max") == "low"
    assert lower_reasoning_effort("high") == "low"
    assert lower_reasoning_effort("medium") == "low"
    assert lower_reasoning_effort(None) == "low"
    assert lower_reasoning_effort("low") == "low"
    assert lower_reasoning_effort("minimal") == "minimal"
    assert lower_reasoning_effort("none") == "none"
