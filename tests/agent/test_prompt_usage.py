import json
from unittest.mock import Mock

import pytest

from nanobot.agent.prompt_usage import PromptUsagePrefix, estimate_with_prefix

MESSAGES = [
    {"role": "system", "content": "private system prompt"},
    {"role": "user", "content": [{"type": "text", "text": "private question"}]},
]
PROPERTIES = {"first": {"type": "string"}, "second": {"type": "number"}}


def _tool(properties):
    return {"type": "function", "function": {
        "name": "private_tool", "parameters": {"type": "object", "properties": properties},
    }}


TOOLS = [_tool(PROPERTIES), {"type": "function", "function": {"name": "other_tool"}}]
PROMPT = {"provider": "provider-a", "model": "model-1", "messages": MESSAGES, "tools": TOOLS}


def test_persisted_measurement_counts_only_unmeasured_suffix(monkeypatch):
    prefix = PromptUsagePrefix.capture(**PROMPT, input_tokens=93)
    saved = json.dumps(prefix.to_dict())
    assert "private" not in saved
    assert len(saved) < 160
    restored = PromptUsagePrefix.from_dict(json.loads(saved))
    assert restored == prefix

    counter = Mock(return_value=11)
    monkeypatch.setattr("nanobot.agent.prompt_usage.estimate_prompt_tokens", counter)
    assert restored.estimate(**PROMPT) == 93
    counter.assert_not_called()

    suffix = [{"role": "assistant", "content": "reply"}, {"role": "user", "content": "next"}]
    assert restored.estimate(**(PROMPT | {"messages": MESSAGES + suffix})) == 104
    counter.assert_called_once_with(suffix, tools=None)


@pytest.mark.parametrize("changed", [
    {"provider": "other"},
    {"model": "other"},
    {"messages": MESSAGES[:1]},
    {"messages": MESSAGES[::-1]},
    {"messages": [MESSAGES[0], {"role": "user", "content": "private question"}]},
    {"tools": None},
    {"tools": TOOLS[::-1]},
    {"tools": [_tool(dict(reversed(PROPERTIES.items()))), TOOLS[1]]},
])
def test_mismatch_is_not_a_measurement(changed, monkeypatch):
    prefix = PromptUsagePrefix.capture(**PROMPT, input_tokens=93)
    counter = Mock()
    monkeypatch.setattr("nanobot.agent.prompt_usage.estimate_prompt_tokens", counter)
    assert prefix.estimate(**(PROMPT | changed)) is None
    counter.assert_not_called()


def test_old_or_incomplete_usage_records_cannot_stand_in_for_a_measured_request():
    assert PromptUsagePrefix.from_dict(None) is None
    assert PromptUsagePrefix.from_dict({"input_tokens": 42}) is None
    saved = PromptUsagePrefix.capture(**PROMPT, input_tokens=93).to_dict()
    assert PromptUsagePrefix.from_dict(saved | {"input_tokens": -1}) is None


def test_estimate_with_prefix_preserves_source_and_falls_back_to_full_request(monkeypatch):
    provider = Mock(provider_name=PROMPT["provider"])
    fallback = Mock(return_value=(88, "provider_counter"))
    monkeypatch.setattr("nanobot.agent.prompt_usage.estimate_prompt_tokens_chain", fallback)
    prefix = PromptUsagePrefix.capture(**PROMPT, input_tokens=93)
    assert estimate_with_prefix(prefix, provider, "model-1", MESSAGES, TOOLS) == (
        93, "reported input plus delta",
    )
    fallback.assert_not_called()

    for candidate in (prefix, None):
        assert estimate_with_prefix(candidate, provider, "model-2", MESSAGES, TOOLS) == (
            88, "provider_counter",
        )
        fallback.assert_called_once_with(provider, "model-2", MESSAGES, TOOLS)
        fallback.reset_mock()
