from __future__ import annotations

import inspect
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from openai.resources.responses import AsyncResponses

from nanobot.providers.base import ProviderCallContext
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


def _fake_responses_output(text: str = "ok") -> SimpleNamespace:
    return SimpleNamespace(
        id="resp_1",
        status="completed",
        output=[
            SimpleNamespace(
                type="message",
                id="msg_1",
                role="assistant",
                content=[SimpleNamespace(type="output_text", text=text)],
            )
        ],
        usage=SimpleNamespace(input_tokens=5, output_tokens=3),
    )


class _FakeResponsesStream:
    def __init__(self, text: str = "streamed") -> None:
        self._events = [
            {"type": "response.output_text.delta", "delta": text},
            {
                "type": "response.completed",
                "response": {
                    "id": "resp_stream_1",
                    "status": "completed",
                    "output": [
                        {
                            "type": "message",
                            "id": "msg_1",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": text}],
                        }
                    ],
                    "usage": {"input_tokens": 5, "output_tokens": 2},
                },
            },
        ]

    async def __aenter__(self) -> _FakeResponsesStream:
        return self

    async def __aexit__(self, *_args: object) -> None:
        return None

    def __aiter__(self) -> _FakeResponsesStream:
        self._index = 0
        return self

    async def __anext__(self) -> dict[str, Any]:
        if self._index >= len(self._events):
            raise StopAsyncIteration
        event = self._events[self._index]
        self._index += 1
        return event


def _make_strict_responses_create(
    recorded: list[dict[str, Any]],
    *,
    side_effects: list[Any],
) -> Any:
    """Create a strict keyword-only fake matching AsyncResponses.create (no **kwargs)."""
    sdk_sig = inspect.signature(AsyncResponses.create)
    sdk_params = [p for name, p in sdk_sig.parameters.items() if name != "self"]
    assert not any(p.kind is inspect.Parameter.VAR_KEYWORD for p in sdk_params)

    async def strict_create(*args: Any, **kwargs: Any) -> Any:
        bound = sdk_sig.bind(None, *args, **kwargs)
        call_kwargs = {k: v for k, v in bound.arguments.items() if k != "self"}
        recorded.append(call_kwargs)
        effect = side_effects.pop(0)
        if isinstance(effect, BaseException):
            raise effect
        return effect

    strict_create.__signature__ = sdk_sig.replace(parameters=sdk_params)  # type: ignore[attr-defined]
    return strict_create


class TestResponsesSdkExtraBody:

    @pytest.mark.asyncio
    async def test_custom_extra_body_routed_via_sdk_extra_body_on_deepseek_responses(self) -> None:
        recorded: list[dict[str, Any]] = []
        strict_create = _make_strict_responses_create(
            recorded,
            side_effects=[_fake_responses_output("deepseek ok")],
        )
        with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_cls:
            mock_client_cls.return_value.responses.create = strict_create
            provider = OpenAICompatProvider(
                api_key="test-key",
                default_model="deepseek-v4-flash",
                spec=find_by_name("deepseek"),
                extra_body={"thinking": {"type": "enabled"}},
            )
            result = await provider.chat(messages=_simple_messages())

        assert result.finish_reason == "stop"
        assert result.content == "deepseek ok"
        assert len(recorded) == 1
        assert "thinking" not in recorded[0]
        assert recorded[0]["extra_body"] == {"thinking": {"type": "enabled"}}

    @pytest.mark.asyncio
    async def test_colliding_extra_body_keys_do_not_collide_during_streaming(self) -> None:
        recorded: list[dict[str, Any]] = []
        strict_create = _make_strict_responses_create(
            recorded,
            side_effects=[_FakeResponsesStream("stream ok")],
        )
        with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_cls:
            mock_client_cls.return_value.responses.create = strict_create
            provider = OpenAICompatProvider(
                api_key="test-key",
                default_model="gpt-5.6",
                spec=find_by_name("openai"),
                extra_body={
                    "timeout": 10,
                    "extra_headers": {"X-Test": "1"},
                    "extra_body": {"foo": "bar"},
                    "thinking": {"type": "enabled"},
                },
            )
            provider._opencode_session_affinity = True
            result = await provider.chat_stream(
                messages=_simple_messages(),
                provider_context=ProviderCallContext(
                    session_id="sess-1",
                    context_window_tokens=200_000,
                ),
            )

        assert result.finish_reason == "stop"
        assert result.content == "stream ok"
        assert len(recorded) == 1
        call = recorded[0]
        assert isinstance(call["timeout"], float)
        assert "x-opencode-session" in call["extra_headers"]
        assert call["extra_body"]["timeout"] == 10
        assert call["extra_body"]["extra_headers"] == {"X-Test": "1"}
        assert call["extra_body"]["extra_body"] == {"foo": "bar"}
        assert call["extra_body"]["thinking"] == {"type": "enabled"}
        assert "context_management" in call["extra_body"]

    @pytest.mark.asyncio
    async def test_compaction_fallback_retry_preserves_custom_extra_body(self) -> None:
        class _UnsupportedCompactionError(Exception):
            status_code = 400
            body = {"error": {"message": "Unknown parameter: context_management"}}

        recorded: list[dict[str, Any]] = []
        strict_create = _make_strict_responses_create(
            recorded,
            side_effects=[
                _UnsupportedCompactionError(),
                _fake_responses_output("retried ok"),
            ],
        )
        with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_cls:
            mock_client_cls.return_value.responses.create = strict_create
            provider = OpenAICompatProvider(
                api_key="test-key",
                default_model="gpt-5.6",
                spec=find_by_name("openai"),
                extra_body={"thinking": {"type": "enabled"}, "timeout": 10},
            )
            result = await provider.chat(
                messages=_simple_messages(),
                provider_context=ProviderCallContext(context_window_tokens=200_000),
            )

        assert result.finish_reason == "stop"
        assert result.content == "retried ok"
        assert len(recorded) == 2
        assert "context_management" in recorded[0]["extra_body"]
        assert recorded[0]["extra_body"]["thinking"] == {"type": "enabled"}
        assert recorded[0]["extra_body"]["timeout"] == 10
        assert "context_management" not in recorded[1]["extra_body"]
        assert recorded[1]["extra_body"] == {"thinking": {"type": "enabled"}, "timeout": 10}
