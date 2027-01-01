from nanobot.utils.runtime import (
    build_budget_exhausted_finalization_message,
    build_empty_length_recovery_message,
    build_finalization_retry_message,
    build_length_recovery_message,
    build_truncated_tool_call_recovery_message,
    lower_reasoning_effort,
    repeated_workspace_violation_error,
    workspace_violation_signature,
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


def test_signature_for_filesystem_tools_uses_path_argument():
    sig_a = workspace_violation_signature(
        "read_file", {"path": "/Users/x/Downloads/01.md"}
    )
    sig_b = workspace_violation_signature(
        "write_file", {"path": "/Users/x/Downloads/01.md", "content": "updated"}
    )

    assert sig_a is not None
    assert sig_a == sig_b, (
        "the throttle must collapse equivalent paths across different tools "
        "so the LLM cannot bypass it by switching tool"
    )
    assert "/users/x/downloads/01.md" in sig_a


def test_signature_for_exec_extracts_first_absolute_path_in_command():
    sig = workspace_violation_signature(
        "exec",
        {"command": "cat /Users/x/Downloads/01.md && echo done"},
    )
    assert sig is not None
    assert "/users/x/downloads/01.md" in sig


def test_signature_collides_across_filesystem_and_exec_for_same_target():
    fs_sig = workspace_violation_signature(
        "read_file", {"path": "/Users/x/Downloads/01.md"}
    )
    exec_sig = workspace_violation_signature(
        "exec", {"command": "cat /Users/x/Downloads/01.md"}
    )
    assert fs_sig == exec_sig


def test_signature_falls_back_to_working_dir_when_no_absolute_in_command():
    sig = workspace_violation_signature(
        "exec",
        {"command": "ls -la", "working_dir": "/etc"},
    )
    assert sig is not None
    assert "/etc" in sig


def test_signature_is_none_for_unknown_tool_with_no_path():
    assert workspace_violation_signature("web_search", {"query": "anything"}) is None
    assert workspace_violation_signature("exec", {"command": "echo hello"}) is None


def test_repeated_workspace_violation_returns_none_within_budget():
    counts: dict[str, int] = {}
    arguments = {"path": "/Users/x/Downloads/01.md"}

    assert repeated_workspace_violation_error("read_file", arguments, counts) is None
    assert repeated_workspace_violation_error("read_file", arguments, counts) is None


def test_repeated_workspace_violation_escalates_after_third_attempt():
    counts: dict[str, int] = {}
    arguments = {"path": "/Users/x/Downloads/01.md"}

    repeated_workspace_violation_error("read_file", arguments, counts)
    repeated_workspace_violation_error("read_file", arguments, counts)
    third = repeated_workspace_violation_error("read_file", arguments, counts)

    assert third is not None
    assert "refusing repeated workspace-bypass" in third
    assert "/users/x/downloads/01.md" in third
    assert "ask how they want to proceed" in third


def test_repeated_workspace_violation_independent_per_target():
    counts: dict[str, int] = {}

    repeated_workspace_violation_error(
        "read_file", {"path": "/Users/x/Downloads/01.md"}, counts,
    )
    repeated_workspace_violation_error(
        "read_file", {"path": "/Users/x/Downloads/01.md"}, counts,
    )
    assert repeated_workspace_violation_error(
        "read_file", {"path": "/Users/x/Documents/notes.md"}, counts,
    ) is None


def test_repeated_workspace_violation_collapses_tool_switching():
    counts: dict[str, int] = {}

    repeated_workspace_violation_error(
        "read_file", {"path": "/Users/x/Downloads/01.md"}, counts,
    )
    repeated_workspace_violation_error(
        "exec", {"command": "cat /Users/x/Downloads/01.md"}, counts,
    )
    third = repeated_workspace_violation_error(
        "exec",
        {"command": "python3 -c \"open('/Users/x/Downloads/01.md').read()\""},
        counts,
    )
    assert third is not None
    assert "refusing repeated workspace-bypass" in third
