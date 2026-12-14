from __future__ import annotations

from typing import Any

from nanobot.providers.openai_compat_provider import (
    OpenAICompatProvider,
    _deep_merge,
)
from nanobot.providers.registry import ProviderSpec, find_by_name


class TestDeepMerge:

    def test_deep_merge_semantics(self) -> None:
        assert _deep_merge({"outer": {"a": 1, "b": 2}}, {"outer": {"b": 3, "c": 4}}) == {
            "outer": {"a": 1, "b": 3, "c": 4}
        }
        assert _deep_merge({"l1": {"l2": {"a": 1}}}, {"l1": {"l2": {"b": 2}}}) == {
            "l1": {"l2": {"a": 1, "b": 2}}
        }
        assert _deep_merge({"a": 1}, {"a": {"nested": True}}) == {"a": {"nested": True}}
        assert _deep_merge({"a": {"nested": True}}, {"a": "flat"}) == {"a": "flat"}
        assert _deep_merge({}, {"a": 1}) == {"a": 1}
        assert _deep_merge({"a": 1}, {}) == {"a": 1}

        base = {"a": {"x": 1}}
        override = {"a": {"y": 2}}
        _deep_merge(base, override)
        assert base == {"a": {"x": 1}}
        assert override == {"a": {"y": 2}}


def _make_provider(extra_body: dict[str, Any] | None = None) -> OpenAICompatProvider:
    return OpenAICompatProvider(
        api_key="test-key",
        default_model="test-model",
        extra_body=extra_body,
    )


def _simple_messages() -> list[dict[str, Any]]:
    return [{"role": "user", "content": "hello"}]


class TestBuildKwargsExtraBody:

    def test_chat_completions_extra_body_injection_and_merging(self) -> None:
        # No extra_body -> key omitted
        kwargs = _make_provider()._build_kwargs(
            messages=_simple_messages(), tools=None, model=None, max_tokens=100,
            temperature=0.1, reasoning_effort=None, tool_choice=None,
        )
        assert "extra_body" not in kwargs

        # Basic extra_body injected verbatim
        kwargs = _make_provider({"chat_template_kwargs": {"enable_thinking": False}})._build_kwargs(
            messages=_simple_messages(), tools=None, model=None, max_tokens=100,
            temperature=0.1, reasoning_effort=None, tool_choice=None,
        )
        assert kwargs["extra_body"] == {"chat_template_kwargs": {"enable_thinking": False}}

        # extra_body.tools appends server tools without clobbering function tools
        function_tool = {
            "type": "function",
            "function": {
                "name": "write_file",
                "description": "Write a local file",
                "parameters": {"type": "object"},
            },
        }
        server_tool = {"type": "openrouter:web_search"}
        kwargs = _make_provider({"tools": [server_tool], "custom_param": "value"})._build_kwargs(
            messages=_simple_messages(), tools=[function_tool], model=None, max_tokens=100,
            temperature=0.1, reasoning_effort=None, tool_choice=None,
        )
        assert kwargs["tools"] == [function_tool, server_tool]
        assert kwargs["extra_body"] == {"custom_param": "value"}

        # Merges with provider thinking_type field
        spec = ProviderSpec(
            name="custom", keywords=(), env_key="",
            request_apis=("chat_completions", "responses"),
            thinking_style="thinking_type", is_local=True,
        )
        provider = OpenAICompatProvider(
            api_key="test", default_model="deepseek-v3", spec=spec,
            extra_body={"custom_param": "value"},
        )
        kwargs = provider._build_kwargs(
            messages=_simple_messages(), tools=None, model=None, max_tokens=100,
            temperature=0.1, reasoning_effort="high", tool_choice=None,
        )
        body = kwargs.get("extra_body", {})
        assert body.get("custom_param") == "value"
        assert body["thinking"] == {"type": "enabled"}

        # Guided JSON schema injected under extra_body
        schema = {"type": "object", "properties": {"name": {"type": "string"}}}
        kwargs = _make_provider({"guided_json": schema})._build_kwargs(
            messages=_simple_messages(), tools=None, model=None, max_tokens=100,
            temperature=0.1, reasoning_effort=None, tool_choice=None,
        )
        assert kwargs["extra_body"]["guided_json"] == schema


class TestBuildResponsesBodyExtraBody:

    def test_responses_extra_body_tools_and_include(self) -> None:
        # Merges top-level fields
        provider = OpenAICompatProvider(
            api_key="test-key", default_model="gpt-5", spec=find_by_name("openai"),
            extra_body={"metadata": {"source": "test"}, "parallel_tool_calls": False},
        )
        body = provider._build_responses_body(
            messages=_simple_messages(), tools=None, model=None, max_tokens=100,
            temperature=0.1, reasoning_effort=None, tool_choice=None,
        )
        assert body["metadata"] == {"source": "test"}
        assert body["parallel_tool_calls"] is False

        # Appends extra_body tools alongside function tools
        read_tool = {
            "type": "function",
            "function": {"name": "read_file", "description": "Read a file", "parameters": {"type": "object"}},
        }
        web_search_fn = {
            "type": "function",
            "function": {
                "name": "web_search",
                "description": "Search with nanobot's configured backend",
                "parameters": {"type": "object"},
            },
        }
        provider = OpenAICompatProvider(
            api_key="test-key", default_model="gpt-5", spec=find_by_name("openai"),
            extra_body={"tools": [{"type": "web_search"}]},
        )
        body = provider._build_responses_body(
            messages=_simple_messages(), tools=[read_tool], model=None, max_tokens=100,
            temperature=0.1, reasoning_effort=None, tool_choice=None,
        )
        assert body["tools"] == [
            {
                "type": "function", "name": "read_file", "description": "Read a file",
                "parameters": {"type": "object"}, "strict": False,
            },
            {"type": "web_search"},
        ]

        # OpenAI hosted web_search owns the local web_search function and adds include
        provider = OpenAICompatProvider(
            api_key="test-key", default_model="gpt-4o", spec=find_by_name("openai"),
            extra_body={"tools": [{"type": "web_search"}]},
        )
        body = provider._build_responses_body(
            messages=_simple_messages(), tools=[web_search_fn, read_tool], model=None, max_tokens=100,
            temperature=0.1, reasoning_effort=None, tool_choice=None,
        )
        assert body["tools"] == [
            {
                "type": "function", "name": "read_file", "description": "Read a file",
                "parameters": {"type": "object"}, "strict": False,
            },
            {"type": "web_search"},
        ]
        assert body["include"] == ["web_search_call.action.sources"]
        assert provider._should_use_responses_api(None, None) is True

        # DeepSeek preserves the local web_search function regardless of extra_body tools
        for extra_body in (None, {"tools": []}, {"tools": [{"type": "web_search"}]}):
            ds_provider = OpenAICompatProvider(
                api_key="test-key", default_model="deepseek-v4-flash",
                spec=find_by_name("deepseek"), extra_body=extra_body,
            )
            ds_body = ds_provider._build_responses_body(
                messages=_simple_messages(), tools=[web_search_fn], model=None, max_tokens=100,
                temperature=0.1, reasoning_effort=None, tool_choice=None,
            )
            assert ds_body["tools"] == [{
                "type": "function", "name": "web_search",
                "description": "Search with nanobot's configured backend",
                "parameters": {"type": "object"}, "strict": False,
            }], extra_body

        # Merges include without duplicates
        provider = OpenAICompatProvider(
            api_key="test-key", default_model="gpt-5", spec=find_by_name("openai"),
            extra_body={"include": ["reasoning.encrypted_content", "web_search_call.action.sources"]},
        )
        body = provider._build_responses_body(
            messages=_simple_messages(), tools=None, model=None, max_tokens=100,
            temperature=0.1, reasoning_effort="high", tool_choice=None,
        )
        assert body["include"] == [
            "reasoning.encrypted_content",
            "web_search_call.action.sources",
        ]


class TestSchemaConfig:

    def test_provider_config_extra_body_schema(self) -> None:
        from nanobot.config.schema import ProviderConfig

        assert ProviderConfig().extra_body is None
        assert ProviderConfig(extra_body={"guided_json": {"type": "object"}}).extra_body == {
            "guided_json": {"type": "object"}
        }
        nested = ProviderConfig(extra_body={"chat_template_kwargs": {"enable_thinking": False}})
        assert nested.extra_body["chat_template_kwargs"]["enable_thinking"] is False
