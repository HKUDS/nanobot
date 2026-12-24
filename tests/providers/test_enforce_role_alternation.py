from __future__ import annotations

import json
from typing import Any
from unittest.mock import patch

import pytest
from openai.types.chat import ChatCompletion, ChatCompletionChunk
from providers.stream_helpers import parse_chunks

from nanobot.providers.anthropic_provider import AnthropicProvider
from nanobot.providers.base import SYNTHETIC_USER_CONTENT, LLMProvider
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import find_by_name
from nanobot.utils.helpers import (
    build_assistant_message,
    sanitize_surrogates,
    sanitize_surrogates_deep,
)


class TestEnforceRoleAlternation:

    def test_basic_sequences_and_immutability(self):
        assert LLMProvider._enforce_role_alternation([]) == []

        already_alternating = [
            {"role": "system", "content": "You are helpful."},
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": "Hello!"},
            {"role": "user", "content": "Bye"},
        ]
        result = LLMProvider._enforce_role_alternation(already_alternating)
        assert len(result) == 4
        assert result[-1]["role"] == "user"

        only_assistants = [
            {"role": "assistant", "content": "A"},
            {"role": "assistant", "content": "B"},
        ]
        assert LLMProvider._enforce_role_alternation(only_assistants) == []

        immutable_input = [
            {"role": "user", "content": "Hello"},
            {"role": "user", "content": "World"},
        ]
        original_first = dict(immutable_input[0])
        LLMProvider._enforce_role_alternation(immutable_input)
        assert immutable_input[0] == original_first
        assert len(immutable_input) == 2

        realistic = [
            {"role": "system", "content": "You are helpful."},
            {"role": "user", "content": "What is 2+2?"},
            {"role": "assistant", "content": "4"},
            {"role": "user", "content": "And 3+3?"},
            {"role": "user", "content": "(please be quick)"},
            {"role": "assistant", "content": "6"},
        ]
        result = LLMProvider._enforce_role_alternation(realistic)
        assert len(result) == 4
        assert result[2]["role"] == "assistant"
        assert result[3]["role"] == "user"
        assert "And 3+3?" in result[3]["content"]
        assert "(please be quick)" in result[3]["content"]

    def test_merges_consecutive_user_and_assistant_without_merging_system_or_tool(self):
        user_result = LLMProvider._enforce_role_alternation([
            {"role": "user", "content": "    return x"},
            {"role": "user", "content": "Explain this.\n"},
        ])
        assert user_result == [{"role": "user", "content": "    return x\n\nExplain this.\n"}]

        assistant_result = LLMProvider._enforce_role_alternation([
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": ""},
            {"role": "assistant", "content": "Hello!"},
            {"role": "assistant", "content": "How can I help?"},
            {"role": "assistant", "content": ""},
            {"role": "user", "content": "Thanks"},
        ])
        assert len(assistant_result) == 3
        assert assistant_result[1]["content"] == "Hello!\n\nHow can I help?"

        system_result = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "System A"},
            {"role": "system", "content": "System B"},
            {"role": "user", "content": "Hi"},
        ])
        assert len(system_result) == 3
        assert system_result[0]["content"] == "System A"
        assert system_result[1]["content"] == "System B"

        tool_result = LLMProvider._enforce_role_alternation([
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": None, "tool_calls": [{"id": "1"}]},
            {"role": "tool", "content": "result1", "tool_call_id": "1"},
            {"role": "tool", "content": "result2", "tool_call_id": "2"},
            {"role": "user", "content": "Next"},
        ])
        tool_msgs = [m for m in tool_result if m["role"] == "tool"]
        assert len(tool_msgs) == 2

    def test_consecutive_user_messages_preserve_multimodal_order(self):
        image = {
            "type": "image_url",
            "image_url": {"url": "data:image/png;base64,aW1hZ2U="},
        }

        text_before_image = LLMProvider._enforce_role_alternation([
            {"role": "user", "content": "Earlier unanswered question"},
            {
                "role": "user",
                "content": [image, {"type": "text", "text": "The error is here"}],
            },
        ])
        assert text_before_image == [{
            "role": "user",
            "content": [
                {"type": "text", "text": "Earlier unanswered question"},
                image,
                {"type": "text", "text": "The error is here"},
            ],
        }]

        image_before_text = LLMProvider._enforce_role_alternation([
            {
                "role": "user",
                "content": [image, {"type": "text", "text": "First question"}],
            },
            {"role": "user", "content": "Follow-up detail"},
        ])
        assert image_before_text == [{
            "role": "user",
            "content": [
                image,
                {"type": "text", "text": "First question"},
                {"type": "text", "text": "Follow-up detail"},
            ],
        }]

    def test_consecutive_assistant_preserves_tool_call_messages(self):
        cases = [
            (
                "keeps_later_tool_call_message",
                [
                    {"role": "user", "content": "Hi"},
                    {"role": "assistant", "content": "Previous reply"},
                    {"role": "assistant", "content": None, "tool_calls": [{"id": "1"}]},
                    {"role": "tool", "content": "result1", "tool_call_id": "1"},
                    {"role": "user", "content": "Next"},
                ],
            ),
            (
                "does_not_overwrite_existing_tool_call_message",
                [
                    {"role": "user", "content": "Hi"},
                    {"role": "assistant", "content": None, "tool_calls": [{"id": "1"}]},
                    {"role": "assistant", "content": "Later plain assistant"},
                    {"role": "tool", "content": "result1", "tool_call_id": "1"},
                    {"role": "user", "content": "Next"},
                ],
            ),
        ]
        for label, msgs in cases:
            result = LLMProvider._enforce_role_alternation(msgs)
            assert result[1]["role"] == "assistant", label
            assert result[1]["tool_calls"] == [{"id": "1"}], label
            assert result[1]["content"] is None, label
            assert result[2]["role"] == "tool", label

    def test_trailing_assistant_removal_and_recovery(self):
        multiple_trailing = LLMProvider._enforce_role_alternation([
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": "A"},
            {"role": "assistant", "content": "B"},
        ])
        assert len(multiple_trailing) == 1
        assert multiple_trailing[0]["role"] == "user"

        recovered = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "You are helpful."},
            {"role": "assistant", "content": "Subagent completed successfully."},
        ])
        assert len(recovered) == 2
        assert recovered[0]["role"] == "system"
        assert recovered[1]["role"] == "user"
        assert "Subagent completed successfully." in recovered[1]["content"]

        with_user = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "You are helpful."},
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": "Hello!"},
        ])
        assert len(with_user) == 2
        assert with_user[-1]["role"] == "user"

        with_tool = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "You are helpful."},
            {"role": "tool", "content": "result", "tool_call_id": "1"},
            {"role": "assistant", "content": "Done."},
        ])
        assert len(with_tool) == 2
        assert with_tool[-1]["role"] == "tool"

    def test_leading_non_system_message_handling(self):
        patched = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "sys"},
            {"role": "assistant", "content": "previous reply"},
            {"role": "tool", "tool_call_id": "tc_1", "content": "result"},
            {"role": "assistant", "content": "after tool"},
        ])
        non_system = [m for m in patched if m["role"] != "system"]
        assert non_system[0]["role"] == "user"
        assert non_system[0]["content"] == SYNTHETIC_USER_CONTENT
        assert non_system[1]["role"] == "assistant"

        tool_call_leading = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "sys"},
            {"role": "assistant", "content": None, "tool_calls": [
                {"id": "tc_1", "type": "function", "function": {"name": "ls", "arguments": "{}"}}
            ]},
            {"role": "tool", "tool_call_id": "tc_1", "content": "result"},
        ])
        non_system = [m for m in tool_call_leading if m["role"] != "system"]
        assert non_system[0]["role"] == "assistant"
        assert non_system[0].get("tool_calls") is not None

        user_leading = LLMProvider._enforce_role_alternation([
            {"role": "system", "content": "sys"},
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
        ])
        assert user_leading[1]["role"] == "user"
        assert user_leading[1]["content"] == "hello"


# --- Surrogate sanitization ---


class TestSanitizeSurrogates:
    def test_sanitize_surrogates_handles_paired_lone_clean_and_non_strings(self):
        paired = sanitize_surrogates("hello \ud83e\udd16 world")
        assert paired == "hello 🤖 world"
        paired.encode("utf-8")

        lone = sanitize_surrogates("hello \ud83e world")
        assert "\ud83e" not in lone
        assert "\ufffd" in lone
        lone.encode("utf-8")

        for clean in ("plain ascii", "中文 + 🤖", "\ud7ff\ue000"):
            assert sanitize_surrogates(clean) is clean

        assert sanitize_surrogates(None) is None  # type: ignore[arg-type]
        assert sanitize_surrogates(42) == 42  # type: ignore[arg-type]


class TestSanitizeSurrogatesDeep:
    def test_sanitize_surrogates_deep_preserves_clean_and_cleans_nested_structures(self):
        payload = {"role": "user", "content": [{"type": "text", "text": "hi 🤖"}]}
        assert sanitize_surrogates_deep(payload) is payload

        dirty = {
            "role": "user",
            "content": [
                {"type": "text", "text": "hello \ud83e world"},
                {"type": "text", "text": "normal 🤖"},
            ],
        }
        cleaned = sanitize_surrogates_deep(dirty)
        assert cleaned is not dirty
        assert "\ud83e" not in cleaned["content"][0]["text"]
        assert cleaned["content"][1]["text"] == "normal 🤖"
        json.dumps(cleaned, ensure_ascii=False).encode("utf-8")

        assert sanitize_surrogates_deep(["a", "b \ud83e\udd16", "c"]) == ["a", "b 🤖", "c"]

        dirty_tuple = (
            {"k": "\ud83e"},
            ["nested", "\ud83e\udd16"],
            "\ud83e clean",
        )
        cleaned_tuple = sanitize_surrogates_deep(dirty_tuple)
        assert isinstance(cleaned_tuple, tuple)
        assert "\ud83e" not in cleaned_tuple[0]["k"]
        assert cleaned_tuple[1][1] == "🤖"


class TestProviderSanitizeEmptyContent:
    def test_provider_sanitize_empty_content_scrubs_surrogates_and_preserves_clean(self):
        str_res = LLMProvider._sanitize_empty_content([
            {"role": "user", "content": "leak \ud83e here"},
        ])
        assert "\ud83e" not in str_res[0]["content"]
        str_res[0]["content"].encode("utf-8")

        block_res = LLMProvider._sanitize_empty_content([
            {
                "role": "assistant",
                "content": [{"type": "text", "text": "hi \ud83e there"}],
            },
        ])
        assert "\ud83e" not in block_res[0]["content"][0]["text"]
        block_res[0]["content"][0]["text"].encode("utf-8")

        paired_res = LLMProvider._sanitize_empty_content([
            {"role": "user", "content": "robot \ud83e\udd16 hello"},
        ])
        assert paired_res[0]["content"] == "robot 🤖 hello"

        clean_res = LLMProvider._sanitize_empty_content([
            {"role": "user", "content": "plain 🤖 content"},
            {"role": "assistant", "content": [{"type": "text", "text": "ok"}]},
        ])
        assert clean_res[0]["content"] == "plain 🤖 content"
        assert clean_res[1]["content"][0]["text"] == "ok"

        full_messages = [
            {"role": "system", "content": "You are a 🐱 assistant."},
            {"role": "user", "content": "🤖 fixed?"},
            {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "answer with a lone \ud83e half and paired \ud83e\udd16"},
                ],
            },
        ]
        cleaned = LLMProvider._sanitize_empty_content(full_messages)
        json.dumps({"model": "x", "messages": cleaned}, ensure_ascii=False).encode("utf-8")
        assert cleaned[0]["content"] == "You are a 🐱 assistant."
        assert cleaned[1]["content"] == "🤖 fixed?"
        assert cleaned[2]["content"][0]["text"] == "answer with a lone \ufffd half and paired 🤖"


# --- Prompt cache markers ---


def _openai_tools(*names: str) -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": name,
                "description": f"{name} tool",
                "parameters": {"type": "object", "properties": {}},
            },
        }
        for name in names
    ]


def _anthropic_tools(*names: str) -> list[dict[str, Any]]:
    return [
        {
            "name": name,
            "description": f"{name} tool",
            "input_schema": {"type": "object", "properties": {}},
        }
        for name in names
    ]


def _marked_openai_tool_names(tools: list[dict[str, Any]] | None) -> list[str]:
    if not tools:
        return []
    marked: list[str] = []
    for tool in tools:
        if "cache_control" in tool:
            marked.append((tool.get("function") or {}).get("name", ""))
    return marked


def _marked_anthropic_tool_names(tools: list[dict[str, Any]] | None) -> list[str]:
    if not tools:
        return []
    return [tool.get("name", "") for tool in tools if "cache_control" in tool]


@pytest.mark.parametrize(("content", "history_marker"), [
    ("", ("tool", "42")),
    ([{"type": "text", "text": ""}], ("tool", "42")),
    ("Checking.", ("assistant", "Checking.")),
])
def test_openai_compat_marks_builtin_boundary_and_tail_tool(content, history_marker) -> None:
    provider = OpenAICompatProvider(default_model="anthropic/claude-sonnet-4.5", spec=find_by_name("openrouter"))
    call = {"id": "c1", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}
    messages = [
        {"role": "system", "content": "system"},
        {"role": "user", "content": "user"},
        {"role": "assistant", "content": content, "tool_calls": [call]},
        {"role": "tool", "tool_call_id": "c1", "content": "42"},
    ]
    tools = _openai_tools("read_file", "write_file", "mcp_fs_ls", "mcp_git_status")
    kwargs = provider._build_kwargs(messages, tools, None, 128, 0, None, None)
    marked = [(m["role"], b["text"]) for m in kwargs["messages"] if isinstance(m["content"], list)
              for b in m["content"] if b.get("cache_control") == {"type": "ephemeral"}]
    assert marked == [("system", "system"), history_marker]
    assert _marked_openai_tool_names(kwargs["tools"]) == ["write_file", "mcp_git_status"]


def test_anthropic_marks_builtin_boundary_and_tail_tool() -> None:
    messages = [
        {"role": "user", "content": "u1"},
        {"role": "assistant", "content": "a1"},
        {"role": "user", "content": "u2"},
    ]
    _, _, marked_tools = AnthropicProvider._apply_cache_control(
        "system",
        messages,
        _anthropic_tools("read_file", "write_file", "mcp_fs_ls", "mcp_git_status"),
    )
    assert _marked_anthropic_tool_names(marked_tools) == ["write_file", "mcp_git_status"]


def test_openai_compat_marks_only_tail_without_mcp() -> None:
    messages = [
        {"role": "system", "content": "system"},
        {"role": "assistant", "content": "assistant"},
        {"role": "user", "content": "user"},
    ]
    _, marked_tools = OpenAICompatProvider._apply_cache_control(
        messages,
        _openai_tools("read_file", "write_file"),
    )
    assert _marked_openai_tool_names(marked_tools) == ["write_file"]


# --- Reasoning content extraction & sanitization ---


def test_parse_dict_extracts_reasoning_content() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    response = {
        "choices": [{
            "message": {
                "content": "42",
                "reasoning_content": "Let me think step by step…",
            },
            "finish_reason": "stop",
        }],
        "usage": {"prompt_tokens": 5, "completion_tokens": 10, "total_tokens": 15},
    }

    result = provider._parse(response)

    assert result.content == "42"
    assert result.reasoning_content == "Let me think step by step…"


def test_parse_dict_reasoning_content_none_when_absent() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    response = {
        "choices": [{
            "message": {"content": "hello"},
            "finish_reason": "stop",
        }],
    }

    result = provider._parse(response)

    assert result.reasoning_content is None


def test_parse_dict_reasoning_content_empty_string_preserved() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    response = {
        "choices": [{
            "message": {
                "content": "answer",
                "reasoning_content": "",
            },
            "finish_reason": "stop",
        }],
        "usage": {"prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8},
    }

    result = provider._parse(response)

    assert result.reasoning_content == ""


def test_parse_sdk_reasoning_content_empty_string_preserved() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    response = ChatCompletion.model_validate({
        "id": "chatcmpl-reasoning",
        "object": "chat.completion",
        "created": 0,
        "model": "test-model",
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": "answer", "reasoning_content": ""},
            "finish_reason": "stop",
        }],
    })

    result = provider._parse(response)

    assert result.content == "answer"
    assert result.reasoning_content == ""


def test_tool_call_history_preserves_empty_reasoning_content_after_sanitize() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    response = {
        "choices": [{
            "message": {
                "content": "",
                "reasoning_content": "",
                "tool_calls": [{
                    "id": "call_1",
                    "type": "function",
                    "function": {"name": "lookup", "arguments": "{}"},
                }],
            },
            "finish_reason": "tool_calls",
        }],
    }

    result = provider._parse(response)
    assistant_message = build_assistant_message(
        result.content or "",
        tool_calls=[tc.to_openai_tool_call() for tc in result.tool_calls],
        reasoning_content=result.reasoning_content,
    )
    sanitized = provider._sanitize_messages([
        {"role": "user", "content": "look something up"},
        assistant_message,
        {"role": "tool", "tool_call_id": "call_1", "content": "done"},
    ])

    assert sanitized[1]["reasoning_content"] == ""


def test_parse_chunks_dict_accumulates_reasoning_content() -> None:
    chunks = [
        {
            "choices": [{
                "finish_reason": None,
                "delta": {"content": None, "reasoning_content": "Step 1. "},
            }],
        },
        {
            "choices": [{
                "finish_reason": None,
                "delta": {"content": None, "reasoning_content": "Step 2."},
            }],
        },
        {
            "choices": [{
                "finish_reason": "stop",
                "delta": {"content": "answer"},
            }],
        },
    ]

    result = parse_chunks(chunks)

    assert result.content == "answer"
    assert result.reasoning_content == "Step 1. Step 2."


def test_parse_chunks_dict_reasoning_content_none_when_absent() -> None:
    chunks = [
        {"choices": [{"finish_reason": "stop", "delta": {"content": "hi"}}]},
    ]

    result = parse_chunks(chunks)

    assert result.content == "hi"
    assert result.reasoning_content is None


def _make_reasoning_chunk(
    reasoning: str | None, content: str | None, finish: str | None,
) -> ChatCompletionChunk:
    return ChatCompletionChunk.model_validate({
        "id": "chatcmpl-reasoning",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "test-model",
        "choices": [{
            "index": 0,
            "finish_reason": finish,
            "delta": {"content": content, "reasoning_content": reasoning},
        }],
    })


def test_parse_chunks_sdk_accumulates_reasoning_content() -> None:
    chunks = [
        _make_reasoning_chunk("Think… ", None, None),
        _make_reasoning_chunk("Done.", None, None),
        _make_reasoning_chunk(None, "result", "stop"),
    ]

    result = parse_chunks(chunks)

    assert result.content == "result"
    assert result.reasoning_content == "Think… Done."


def test_parse_chunks_sdk_reasoning_content_none_when_absent() -> None:
    chunks = [_make_reasoning_chunk(None, "hello", "stop")]

    result = parse_chunks(chunks)

    assert result.reasoning_content is None
