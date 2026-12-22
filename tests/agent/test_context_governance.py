from nanobot.agent.context_governance import ContextGovernor
from nanobot.session.history_visibility import HIDDEN_HISTORY_META


def _assistant_tool_call(call_id: str) -> dict:
    return {
        "role": "assistant",
        "content": "",
        "tool_calls": [{
            "id": call_id,
            "type": "function",
            "function": {"name": "exec", "arguments": "{}"},
        }],
    }


def test_drop_orphan_tool_results_drops_missing_tool_call_id() -> None:
    messages = [
        _assistant_tool_call("call_1"),
        {"role": "tool", "name": "exec", "content": "missing id"},
        {"role": "tool", "tool_call_id": "call_1", "name": "exec", "content": "ok"},
    ]

    result = ContextGovernor.drop_orphan_tool_results(messages)

    assert [m.get("tool_call_id") for m in result if m.get("role") == "tool"] == ["call_1"]


def test_drop_orphan_tool_results_drops_duplicate_tool_result() -> None:
    messages = [
        _assistant_tool_call("call_1"),
        {"role": "tool", "tool_call_id": "call_1", "name": "exec", "content": "first"},
        {"role": "tool", "tool_call_id": "call_1", "name": "exec", "content": "duplicate"},
    ]

    result = ContextGovernor.drop_orphan_tool_results(messages)

    tool_results = [m for m in result if m.get("role") == "tool"]
    assert len(tool_results) == 1
    assert tool_results[0]["content"] == "first"


def test_merge_adjacent_users_batches_consecutive_subagent_and_cron_results() -> None:
    messages = [
        {
            "role": "user",
            "content": "[Subagent 'Alpha' done]\nResult A",
            HIDDEN_HISTORY_META: {"kind": "subagent_result", "subagent_task_id": "t-1"},
        },
        {
            "role": "user",
            "content": "[Subagent 'Beta' done]\nResult B",
            HIDDEN_HISTORY_META: {"kind": "subagent_result", "subagent_task_id": "t-2"},
        },
        {
            "role": "user",
            "content": "Cron A",
            HIDDEN_HISTORY_META: {"kind": "cron_result", "subagent_task_id": "c-1"},
        },
        {
            "role": "user",
            "content": "Cron B",
            HIDDEN_HISTORY_META: {"kind": "cron_result", "subagent_task_id": "c-2"},
        },
    ]

    merged = ContextGovernor.merge_adjacent_users(messages)

    assert len(merged) == 2
    assert "2 background subagents completed" in merged[0]["content"]
    assert "Result A" in merged[0]["content"] and "Result B" in merged[0]["content"]
    assert merged[0][HIDDEN_HISTORY_META]["subagent_task_ids"] == ["t-1", "t-2"]
    assert "2 new results to deliver together" in merged[1]["content"]
    assert "Cron A" in merged[1]["content"] and "Cron B" in merged[1]["content"]
