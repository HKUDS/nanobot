from __future__ import annotations

from typing import Any
from unittest.mock import MagicMock, patch

from nanobot.config.schema import Config, ProviderConfig
from nanobot.providers.factory import provider_signature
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
        kwargs = _make_provider()._build_kwargs(
            messages=_simple_messages(), tools=None, model=None, max_tokens=100,
            temperature=0.1, reasoning_effort=None, tool_choice=None,
        )
        assert "extra_body" not in kwargs

        kwargs = _make_provider({"chat_template_kwargs": {"enable_thinking": False}})._build_kwargs(
            messages=_simple_messages(), tools=None, model=None, max_tokens=100,
            temperature=0.1, reasoning_effort=None, tool_choice=None,
        )
        assert kwargs["extra_body"] == {"chat_template_kwargs": {"enable_thinking": False}}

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

        schema = {"type": "object", "properties": {"name": {"type": "string"}}}
        kwargs = _make_provider({"guided_json": schema})._build_kwargs(
            messages=_simple_messages(), tools=None, model=None, max_tokens=100,
            temperature=0.1, reasoning_effort=None, tool_choice=None,
        )
        assert kwargs["extra_body"]["guided_json"] == schema


class TestBuildResponsesBodyExtraBody:

    def test_responses_extra_body_tools_and_include(self) -> None:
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
        assert ProviderConfig().extra_body is None
        assert ProviderConfig(extra_body={"guided_json": {"type": "object"}}).extra_body == {
            "guided_json": {"type": "object"}
        }
        nested = ProviderConfig(extra_body={"chat_template_kwargs": {"enable_thinking": False}})
        assert nested.extra_body["chat_template_kwargs"]["enable_thinking"] is False


class TestExtraQuerySchema:

    def test_default_is_none(self) -> None:
        config = ProviderConfig()
        assert config.extra_query is None

    def test_accepts_dict(self) -> None:
        config = ProviderConfig(extra_query={"api-version": "2024-02-01"})
        assert config.extra_query == {"api-version": "2024-02-01"}


class TestExtraQueryBuildClient:

    def test_build_client_passes_default_query(self) -> None:
        mock_client = MagicMock()
        with patch(
            "nanobot.providers.openai_compat_provider.AsyncOpenAI",
            return_value=mock_client,
        ) as mock_async_openai:
            provider = OpenAICompatProvider(
                api_key="test",
                extra_query={"api-version": "v1"},
            )
            provider._build_client()

        assert provider._client is mock_client
        assert mock_async_openai.call_args.kwargs["default_query"] == {"api-version": "v1"}

    def test_build_client_passes_no_default_query_when_empty(self) -> None:
        mock_client = MagicMock()
        with patch(
            "nanobot.providers.openai_compat_provider.AsyncOpenAI",
            return_value=mock_client,
        ) as mock_async_openai:
            provider = OpenAICompatProvider(api_key="test")
            provider._build_client()

        assert provider._client is mock_client
        kwargs = mock_async_openai.call_args.kwargs
        assert "default_query" not in kwargs or kwargs["default_query"] is None


class TestProviderSignatureIncludesExtraQuery:

    def test_provider_signature_tracks_extra_query(self) -> None:
        base = {
            "agents": {"defaults": {"modelPreset": "fast"}},
            "modelPresets": {
                "fast": {"model": "custom/test-model", "provider": "custom"},
            },
            "providers": {
                "custom": {
                    "apiKey": "test-key",
                    "extra_query": None,
                },
            },
        }
        changed_query = {
            **base,
            "providers": {
                "custom": {
                    "apiKey": "test-key",
                    "extra_query": {"api-version": "v1"},
                },
            },
        }

        signature = provider_signature(Config.model_validate(base))

        assert signature != provider_signature(Config.model_validate(changed_query))
