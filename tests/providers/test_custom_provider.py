from __future__ import annotations

import json
from unittest.mock import patch

import httpx
import pytest
from openai import AsyncOpenAI
from openai.types.chat import ChatCompletion, ChatCompletionChunk
from providers.stream_helpers import parse_chunks
from pydantic import ValidationError

from nanobot.config.schema import Config, ProviderConfig, ProvidersConfig
from nanobot.providers.factory import provider_signature
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import create_dynamic_spec, find_by_name


@pytest.mark.parametrize("stream", [False, True], ids=["json", "sse"])
@pytest.mark.parametrize("field", ["refusal", "content"])
@pytest.mark.parametrize("with_tool", [False, True], ids=["text", "with-tool"])
async def test_chat_completion_preserves_refusal_text(stream: bool, field: str, with_tool: bool) -> None:
    parts = ["I cannot help ", "with that request."] if field == "refusal" else ["Hello ", "world."]
    call = {"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": "{}"}}
    finish = "tool_calls" if with_tool else "stop"
    usage = {"prompt_tokens": 5, "completion_tokens": 7, "total_tokens": 12}
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        assert request.url.path == "/v1/chat/completions"
        assert json.loads(request.content).get("stream", False) is stream
        envelope = {"id": "chatcmpl-test", "created": 0, "model": "gpt-4o"}
        if not stream:
            return httpx.Response(200, json={
                **envelope, "object": "chat.completion", "usage": usage,
                "choices": [{"index": 0, "finish_reason": finish, "message": {
                    "role": "assistant", "content": None, field: "".join(parts),
                    "tool_calls": [call] if with_tool else None,
                }}],
            })
        chunks = [
            {"choices": [{"index": 0, "finish_reason": None, "delta": {field: part}}]}
            for part in parts
        ] + [
            {"choices": [{"index": 0, "finish_reason": finish, "delta": {
                "tool_calls": [{"index": 0, **call}] if with_tool else None,
            }}]},
            {"choices": [], "usage": usage},
        ]
        body = "".join(
            f"data: {json.dumps({**envelope, 'object': 'chat.completion.chunk', **chunk})}\n\n"
            for chunk in chunks
        ) + "data: [DONE]\n\n"
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=body)

    provider = OpenAICompatProvider(api_key="test", default_model="gpt-4o")
    provider._client = AsyncOpenAI(
        api_key="test", base_url="https://example.com/v1", max_retries=0,
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )
    deltas: list[str] = []

    async def on_delta(text: str) -> None:
        deltas.append(text)

    try:
        messages = [{"role": "user", "content": "A request"}]
        if stream:
            result = await provider.chat_stream(messages, on_content_delta=on_delta)
        else:
            result = await provider.chat(messages)
    finally:
        await provider.aclose()

    assert len(requests) == 1
    assert [tc.name for tc in result.tool_calls] == (["lookup"] if with_tool else [])
    assert result.should_execute_tools is (with_tool and field != "refusal")
    assert result.content == "".join(parts)
    assert result.finish_reason == ("refusal" if field == "refusal" else finish)
    assert result.usage is not None and result.usage.total_tokens == 12
    assert deltas == (parts if stream else [])


def test_custom_provider_parse_handles_empty_choices() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()
    response = ChatCompletion(
        id="chatcmpl-empty", choices=[], created=0, model="test-model", object="chat.completion",
    )

    result = provider._parse(response)

    assert result.finish_reason == "error"
    assert "empty choices" in result.content


def test_custom_provider_parse_accepts_plain_string_response() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    result = provider._parse("hello from backend")

    assert result.finish_reason == "stop"
    assert result.content == "hello from backend"


def test_custom_provider_parse_accepts_dict_response() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    result = provider._parse({
        "choices": [{
            "message": {"content": "hello from dict"},
            "finish_reason": "stop",
        }],
        "usage": {
            "prompt_tokens": 1,
            "completion_tokens": 2,
            "total_tokens": 3,
        },
    })

    assert result.finish_reason == "stop"
    assert result.content == "hello from dict"
    assert result.usage is not None
    assert result.usage.total_tokens == 3


def test_custom_provider_parse_keeps_structured_tool_call_over_text_markup() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    result = provider._parse({
        "choices": [{
            "message": {
                "content": '<tool_call>{"name":"ignored","arguments":{}}</tool_call>',
                "tool_calls": [{
                    "id": "call_structured",
                    "function": {"name": "list_dir", "arguments": '{"path":"."}'},
                }],
            },
            "finish_reason": "tool_calls",
        }],
    })

    assert len(result.tool_calls) == 1
    assert result.tool_calls[0].id == "call_structured"
    assert result.tool_calls[0].name == "list_dir"


def test_custom_provider_parse_chunks_accepts_plain_text_chunks() -> None:
    result = parse_chunks(["hello ", "world"])

    assert result.finish_reason == "stop"
    assert result.content == "hello world"


@pytest.mark.parametrize("as_sdk", [False, True], ids=["dict", "sdk"])
def test_custom_provider_parse_chunks_deduplicates_parallel_tool_call_ids(as_sdk: bool) -> None:
    chunks = [{
        "id": "chatcmpl-parallel",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "test-model",
        "choices": [{
            "index": 0,
            "finish_reason": "tool_calls",
            "delta": {
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "call_dup",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": '{"path":"a.txt"}'},
                    },
                    {
                        "index": 1,
                        "id": "call_dup",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": '{"path":"b.txt"}'},
                    },
                ],
            },
        }],
    }]

    if as_sdk:
        chunks = [ChatCompletionChunk.model_validate(chunk) for chunk in chunks]
    result = parse_chunks(chunks)
    ids = [tool_call.id for tool_call in result.tool_calls or []]

    assert ids[0] == "call_dup"
    assert len(ids) == 2
    assert len(set(ids)) == 2
    assert [tc.arguments for tc in result.tool_calls] == [{"path": "a.txt"}, {"path": "b.txt"}]


def test_local_provider_502_error_includes_reachability_hint() -> None:
    spec = find_by_name("ollama")
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(api_base="http://localhost:11434/v1", spec=spec)

    result = provider._handle_error(
        Exception("Error code: 502"),
        spec=spec,
        api_base="http://localhost:11434/v1",
    )

    assert result.finish_reason == "error"
    assert "local model endpoint" in result.content
    assert "http://localhost:11434/v1" in result.content
    assert "proxy/tunnel" in result.content


class TestCustomProviderThinkingStyle:

    def test_dynamic_spec_thinking_style_defaults_and_variants(self) -> None:
        assert create_dynamic_spec("custom").thinking_style == ""
        for style in ("thinking_type", "enable_thinking", "reasoning_split"):
            assert create_dynamic_spec("custom", thinking_style=style).thinking_style == style

    def test_provider_config_thinking_style_parsing_and_validation(self) -> None:
        assert ProviderConfig().thinking_style is None
        assert ProviderConfig.model_validate({"thinkingStyle": "thinking_type"}).thinking_style == "thinking_type"

        pc = ProvidersConfig.model_validate({
            "custom": {
                "apiKey": "sk-test",
                "apiBase": "https://example.com/v1",
                "thinkingStyle": "enable_thinking",
            }
        })
        assert pc.custom.thinking_style == "enable_thinking"

        with pytest.raises(ValidationError) as exc_info:
            ProviderConfig.model_validate({"thinkingStyle": "thinking_typ"})
        message = str(exc_info.value)
        assert "Invalid thinking_style" in message
        assert "thinking_type" in message
        assert "enable_thinking" in message
        assert "reasoning_split" in message

    def test_provider_signature_tracks_dynamic_primary_and_fallback_thinking_style(self) -> None:
        primary_before = Config.model_validate(
            {
                "agents": {"defaults": {"modelPreset": "primary"}},
                "modelPresets": {
                    "primary": {"model": "tenant-model", "provider": "tenant"},
                },
                "providers": {
                    "tenant": {
                        "apiBase": "https://example.com/v1",
                        "thinkingStyle": "thinking_type",
                    },
                },
            }
        )
        primary_after = primary_before.model_copy(deep=True)
        primary_after.providers.model_extra["tenant"].thinking_style = "enable_thinking"
        assert provider_signature(primary_before) != provider_signature(primary_after)

        fallback_before = Config.model_validate(
            {
                "agents": {
                    "defaults": {
                        "modelPreset": "primary",
                        "fallbackModels": ["fallback"],
                    }
                },
                "modelPresets": {
                    "primary": {"model": "openai/gpt-4.1", "provider": "openai"},
                    "fallback": {"model": "tenant-model", "provider": "tenant"},
                },
                "providers": {
                    "openai": {"apiKey": "sk-openai"},
                    "tenant": {
                        "apiBase": "https://example.com/v1",
                        "thinkingStyle": "thinking_type",
                    },
                },
            }
        )
        fallback_after = fallback_before.model_copy(deep=True)
        fallback_after.providers.model_extra["tenant"].thinking_style = "enable_thinking"
        assert provider_signature(fallback_before) != provider_signature(fallback_after)
