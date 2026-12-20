from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from openai import AsyncOpenAI
from openai.types.chat import ChatCompletion, ChatCompletionChunk

from nanobot.providers.base import ProviderCallContext
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import ModelAPICapabilities, ProviderModelSpec, find_by_name


def _fake_chat_response(content: str = "ok") -> ChatCompletion:
    """Build a minimal OpenAI chat completion response."""
    return ChatCompletion.model_validate({
        "id": "chatcmpl-test",
        "object": "chat.completion",
        "created": 0,
        "model": "test-model",
        "choices": [{
            "index": 0,
            "finish_reason": "stop",
            "message": {"role": "assistant", "content": content},
        }],
        "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
    })


def _fake_tool_call_response() -> ChatCompletion:
    """Build a minimal chat response that includes Gemini-style extra_content."""
    return ChatCompletion.model_validate({
        "id": "chatcmpl-tools",
        "object": "chat.completion",
        "created": 0,
        "model": "test-model",
        "choices": [{
            "index": 0,
            "finish_reason": "tool_calls",
            "message": {
                "role": "assistant",
                "content": None,
                "tool_calls": [{
                    "id": "call_123",
                    "type": "function",
                    "function": {
                        "name": "exec",
                        "arguments": '{"cmd":"ls"}',
                        "inner": "value",
                    },
                    "extra_content": {"google": {"thought_signature": "signed-token"}},
                }],
            },
        }],
        "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
    })


def _fake_tool_call_response_with_arguments(arguments: str) -> ChatCompletion:
    """Build a minimal chat response with caller-supplied tool arguments."""
    return ChatCompletion.model_validate({
        "id": "chatcmpl-arguments",
        "object": "chat.completion",
        "created": 0,
        "model": "test-model",
        "choices": [{
            "index": 0,
            "finish_reason": "tool_calls",
            "message": {
                "role": "assistant",
                "content": None,
                "tool_calls": [{
                    "id": "call_123",
                    "type": "function",
                    "function": {"name": "optional_tool", "arguments": arguments},
                }],
            },
        }],
    })


def _fake_responses_response(content: str = "ok") -> MagicMock:
    """Build a minimal Responses API response object."""
    resp = MagicMock()
    resp.model_dump.return_value = {
        "output": [{
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": content}],
        }],
        "status": "completed",
        "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
    }
    return resp


def _fake_responses_stream(text: str = "ok"):
    async def _stream():
        yield SimpleNamespace(type="response.output_text.delta", delta=text)
        yield SimpleNamespace(
            type="response.completed",
            response=SimpleNamespace(
                status="completed",
                usage=SimpleNamespace(input_tokens=10, output_tokens=5, total_tokens=15),
                output=[],
            ),
        )

    return _stream()


def _chat_chunk(delta, finish=None, usage=None) -> ChatCompletionChunk:
    return ChatCompletionChunk.model_validate({
        "id": "chatcmpl-stream",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "test-model",
        "choices": [{"index": 0, "finish_reason": finish, "delta": delta}],
        "usage": usage,
    })


class _FakeChatStream:
    def __init__(self, iterator):
        self.iterator = iterator
        self.close_error = None

    def __aiter__(self):
        return self.iterator.__aiter__()

    async def close(self):
        await self.iterator.aclose()
        if self.close_error is not None:
            raise self.close_error


def _fake_chat_stream(text: str = "ok"):
    async def _stream():
        yield _chat_chunk({"content": text})
        yield _chat_chunk({}, finish="stop", usage={
            "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15,
        })

    return _FakeChatStream(_stream())


def _fake_chat_stream_reasoning_chunks():
    """Mimic DeepSeek-style ``chat.completions`` stream: ``reasoning_content`` then ``content``."""

    async def _stream():
        yield _chat_chunk({"reasoning_content": "step1"})
        yield _chat_chunk({"reasoning_content": "step2"})
        yield _chat_chunk({"content": "answer"})
        yield _chat_chunk({}, finish="stop", usage={
            "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15,
        })

    return _FakeChatStream(_stream())


def _fake_chat_stream_tool_call_chunks():
    """Mimic OpenAI-compatible streaming tool-call argument deltas."""

    async def _stream():
        yield _chat_chunk({"tool_calls": [{
            "index": 0,
            "id": "call_write",
            "type": "function",
            "function": {"name": "write_file", "arguments": '{"path":"notes.md","content":"'},
        }]})
        yield _chat_chunk({"tool_calls": [{
            "index": 0,
            "function": {"arguments": 'line\\n"}'},
        }]})
        yield _chat_chunk({}, finish="tool_calls", usage={
            "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15,
        })

    return _FakeChatStream(_stream())


def _fake_chat_stream_legacy_function_call_chunks():
    """Mimic older OpenAI-compatible ``delta.function_call`` chunks."""

    async def _stream():
        yield _chat_chunk({"function_call": {
            "name": "write_file", "arguments": '{"path":"notes.md","content":"',
        }})
        yield _chat_chunk({"function_call": {"arguments": 'line\\n"}'}})
        yield _chat_chunk({}, finish="function_call", usage={
            "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15,
        })

    return _FakeChatStream(_stream())


class _FakeResponsesError(Exception):
    def __init__(self, status_code: int, text: str):
        super().__init__(text)
        self.status_code = status_code
        self.response = SimpleNamespace(status_code=status_code, text=text, headers={})


class _StalledStream:
    async def close(self):
        pass

    def __aiter__(self):
        return self

    async def __anext__(self):
        await asyncio.sleep(3600)
        raise StopAsyncIteration


def _tool_call(call_id: str) -> dict:
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": "my", "arguments": "{}"},
    }


def _deepseek_kwargs(messages: list[dict]) -> dict:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(
            api_key="sk-test",
            default_model="deepseek-v4-flash",
            spec=find_by_name("deepseek"),
        )

    return provider._build_kwargs(
        messages=messages,
        tools=None,
        model="deepseek-v4-flash",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort="high",
        tool_choice=None,
    )


def _build_kwargs_for(provider_name: str, model: str, reasoning_effort=None):
    spec = find_by_name(provider_name)
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        p = OpenAICompatProvider(api_key="k", default_model=model, spec=spec)
    return p._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model=model,
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=reasoning_effort,
        tool_choice=None,
    )


@pytest.mark.asyncio
async def test_stream_close_error_and_stall_handling(monkeypatch) -> None:
    close_errors = (
        ("close-error", httpx.CloseError("connection reset")),
        ("close-timeout", TimeoutError("cleanup deadline")),
    )
    for err_id, close_error in close_errors:
        for with_image in (False, True):
            stream = _fake_chat_stream("complete")
            stream.close_error = close_error
            content = [{"type": "text", "text": "work"}]
            if with_image:
                content.append({"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}})
            messages = [{"role": "user", "content": content}]
            with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_openai:
                create = AsyncMock(return_value=stream)
                mock_openai.return_value.chat.completions.create = create
                provider = OpenAICompatProvider(
                    api_key="synthetic",
                    default_model="synthetic",
                    model_api=ModelAPICapabilities(("chat_completions",), "chat_completions"),
                )
                provider._CHAT_RETRY_DELAYS = (0,)
                result = await provider.chat_stream_with_retry(messages)

            ctx = f"err={err_id}, with_image={with_image}"
            assert result.finish_reason == "error" and str(close_error) in result.content, ctx
            assert result.error_kind == "cleanup" and result.error_should_retry is False, ctx
            assert create.await_count == 1, ctx
            assert messages[0]["content"] == content, ctx

    # Stream idle watchdog returns error on stall
    with monkeypatch.context() as mp:
        mp.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "0.01")
        mock_create = AsyncMock(return_value=_StalledStream())
        with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
            mock_client_class.return_value.chat.completions.create = mock_create
            provider = OpenAICompatProvider(
                api_key="sk-test-key",
                default_model="gpt-4o",
                spec=find_by_name("openai"),
            )
            result = await provider.chat_stream(
                messages=[{"role": "user", "content": "hello"}],
                model="gpt-4o",
            )

        assert result.finish_reason == "error"
        assert result.content is not None
        assert "stream stalled" in result.content


@pytest.mark.asyncio
async def test_chat_stream_forwards_reasoning_and_tool_call_deltas() -> None:
    # DeepSeek-style reasoning_content then content deltas
    mock_chat = AsyncMock(return_value=_fake_chat_stream_reasoning_chunks())
    thinking: list[str] = []
    content: list[str] = []

    async def on_thinking(d: str) -> None:
        thinking.append(d)

    async def on_content(d: str) -> None:
        content.append(d)

    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_openai:
        mock_openai.return_value.chat.completions.create = mock_chat
        provider = OpenAICompatProvider(
            api_key="sk-test",
            default_model="deepseek-v4-pro",
            spec=find_by_name("deepseek"),
            model_api=ModelAPICapabilities(("chat_completions",), "chat_completions"),
        )
        result = await provider.chat_stream(
            messages=[{"role": "user", "content": "hi"}],
            model="deepseek-v4-pro",
            reasoning_effort="high",
            on_content_delta=on_content,
            on_thinking_delta=on_thinking,
        )

    assert thinking == ["step1", "step2"]
    assert content == ["answer"]
    assert result.reasoning_content == "step1step2"
    assert result.content == "answer"
    mock_chat.assert_awaited_once()

    # Streaming tool-call argument deltas across providers (and Zhipu tool_stream flag)
    for provider_name, model in (
        ("openai", "gpt-4o"),
        ("deepseek", "deepseek-chat"),
        ("minimax", "MiniMax-M2.7"),
        ("zhipu", "glm-4.6"),
    ):
        mock_chat = AsyncMock(return_value=_fake_chat_stream_tool_call_chunks())
        deltas: list[dict] = []

        async def on_tool_delta(delta: dict, _buf=deltas) -> None:
            _buf.append(delta)

        with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_openai:
            mock_openai.return_value.chat.completions.create = mock_chat
            provider = OpenAICompatProvider(
                api_key="sk-test",
                default_model=model,
                spec=find_by_name(provider_name),
            )
            result = await provider.chat_stream(
                messages=[{"role": "user", "content": "write"}],
                tools=[{"type": "function", "function": {"name": "write_file"}}],
                model=model,
                on_tool_call_delta=on_tool_delta,
            )

        ctx = f"provider={provider_name}, model={model}"
        assert deltas == [
            {
                "index": 0,
                "call_id": "call_write",
                "name": "write_file",
                "arguments_delta": '{"path":"notes.md","content":"',
            },
            {"index": 0, "call_id": "", "name": "", "arguments_delta": 'line\\n"}'},
        ], ctx
        assert result.tool_calls[0].name == "write_file", ctx
        assert result.tool_calls[0].arguments == {"path": "notes.md", "content": "line\n"}, ctx
        kwargs = mock_chat.await_args.kwargs
        if provider_name == "zhipu":
            assert kwargs["extra_body"]["tool_stream"] is True, ctx
        else:
            assert kwargs.get("extra_body", {}).get("tool_stream") is None, ctx

    # Legacy delta.function_call chunks
    mock_chat = AsyncMock(return_value=_fake_chat_stream_legacy_function_call_chunks())
    legacy_deltas: list[dict] = []

    async def on_legacy_delta(delta: dict) -> None:
        legacy_deltas.append(delta)

    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_openai:
        mock_openai.return_value.chat.completions.create = mock_chat
        provider = OpenAICompatProvider(
            api_key="sk-test",
            default_model="deepseek-chat",
            spec=find_by_name("deepseek"),
        )
        result = await provider.chat_stream(
            messages=[{"role": "user", "content": "write"}],
            tools=[{"type": "function", "function": {"name": "write_file"}}],
            model="deepseek-chat",
            on_tool_call_delta=on_legacy_delta,
        )

    assert legacy_deltas == [
        {
            "index": 0,
            "call_id": "",
            "name": "write_file",
            "arguments_delta": '{"path":"notes.md","content":"',
        },
        {"index": 0, "call_id": "", "name": "", "arguments_delta": 'line\\n"}'},
    ]
    assert result.tool_calls[0].name == "write_file"
    assert result.tool_calls[0].arguments == {"path": "notes.md", "content": "line\n"}


def test_provider_specs_and_default_model_passthrough() -> None:
    openrouter = find_by_name("openrouter")
    assert openrouter is not None
    assert openrouter.is_gateway is True
    assert openrouter.default_api_base == "https://openrouter.ai/api/v1"

    novita = find_by_name("novita")
    assert novita is not None
    assert novita.is_gateway is True
    assert novita.backend == "openai_compat"
    assert novita.env_key == "NOVITA_API_KEY"
    assert novita.default_api_base == "https://api.novita.ai/openai"

    # gemma models auto-route to Gemini; Gemini keeps OpenAI-compat base URL
    gemini = find_by_name("gemini")
    assert gemini is not None
    assert "gemma" in gemini.keywords
    assert gemini.default_api_base == "https://generativelanguage.googleapis.com/v1beta/openai/"

    openai_spec = find_by_name("openai")
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(
            api_key="sk-test-key",
            default_model="gpt-4o",
            spec=openai_spec,
        )
    assert provider.get_default_model() == "gpt-4o"


@pytest.mark.asyncio
async def test_gateway_headers_and_model_name_routing() -> None:
    openrouter_spec = find_by_name("openrouter")

    # OpenRouter default attribution headers
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_cls:
        provider = OpenAICompatProvider(
            api_key="sk-or-test-key",
            api_base="https://openrouter.ai/api/v1",
            default_model="anthropic/claude-sonnet-4-5",
            spec=openrouter_spec,
        )
        await provider._ensure_client()

    headers = mock_client_cls.call_args.kwargs["default_headers"]
    assert headers["HTTP-Referer"] == "https://github.com/HKUDS/nanobot"
    assert headers["X-OpenRouter-Title"] == "nanobot"
    assert headers["X-OpenRouter-Categories"] == "cli-agent,personal-agent"
    assert "x-session-affinity" in headers

    # OpenRouter user headers override defaults while preserving unspecified defaults
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_cls:
        provider = OpenAICompatProvider(
            api_key="sk-or-test-key",
            api_base="https://openrouter.ai/api/v1",
            default_model="anthropic/claude-sonnet-4-5",
            extra_headers={
                "HTTP-Referer": "https://nanobot.ai",
                "X-OpenRouter-Title": "Nanobot Pro",
                "X-Custom-App": "enabled",
            },
            spec=openrouter_spec,
        )
        await provider._ensure_client()

    override_headers = mock_client_cls.call_args.kwargs["default_headers"]
    assert override_headers["HTTP-Referer"] == "https://nanobot.ai"
    assert override_headers["X-OpenRouter-Title"] == "Nanobot Pro"
    assert override_headers["X-OpenRouter-Categories"] == "cli-agent,personal-agent"
    assert override_headers["X-Custom-App"] == "enabled"

    # Model name prefix handling: OpenRouter keeps intact, AiHubMix strips, DeepSeek passes through
    routing_cases = (
        ("openrouter", "sk-or-test-key", "https://openrouter.ai/api/v1", "anthropic/claude-sonnet-4-5", "anthropic/claude-sonnet-4-5", "anthropic/claude-sonnet-4-5"),
        ("aihubmix", "sk-aihub-test-key", "https://aihubmix.com/v1", "claude-sonnet-4-5", "anthropic/claude-sonnet-4-5", "claude-sonnet-4-5"),
        ("deepseek", "sk-deepseek-test-key", None, "deepseek-chat", "deepseek-chat", "deepseek-chat"),
    )
    for provider_name, api_key, api_base, default_model, req_model, expected_model in routing_cases:
        mock_create = AsyncMock(return_value=_fake_chat_response())
        with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
            mock_client_class.return_value.chat.completions.create = mock_create
            provider = OpenAICompatProvider(
                api_key=api_key,
                api_base=api_base,
                default_model=default_model,
                spec=find_by_name(provider_name),
            )
            await provider.chat(messages=[{"role": "user", "content": "hello"}], model=req_model)

        assert mock_create.call_args.kwargs["model"] == expected_model, f"provider={provider_name}"


@pytest.mark.asyncio
async def test_tool_call_parsing_preserves_extra_content_and_raw_arguments() -> None:
    mock_create = AsyncMock(return_value=_fake_tool_call_response())
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
        mock_client_class.return_value.chat.completions.create = mock_create
        provider = OpenAICompatProvider(
            api_key="test-key",
            api_base="https://generativelanguage.googleapis.com/v1beta/openai/",
            default_model="google/gemini-3.1-pro-preview",
            spec=find_by_name("gemini"),
        )
        result = await provider.chat(
            messages=[{"role": "user", "content": "run exec"}],
            model="google/gemini-3.1-pro-preview",
        )

    assert len(result.tool_calls) == 1
    tool_call = result.tool_calls[0]
    assert tool_call.id == "call_123"
    assert tool_call.extra_content == {"google": {"thought_signature": "signed-token"}}
    assert tool_call.function_provider_specific_fields == {"inner": "value"}

    serialized = tool_call.to_openai_tool_call()
    assert serialized["extra_content"] == {"google": {"thought_signature": "signed-token"}}
    assert serialized["function"]["provider_specific_fields"] == {"inner": "value"}

    # Malformed string and JSON array tool arguments are preserved by _parse
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        plain_provider = OpenAICompatProvider()

    malformed = plain_provider._parse(_fake_tool_call_response_with_arguments('{path:"foo.txt"}'))
    assert malformed.tool_calls[0].arguments == '{path:"foo.txt"}'

    array_args = plain_provider._parse(_fake_tool_call_response_with_arguments('["foo.txt"]'))
    assert array_args.tool_calls[0].arguments == ["foo.txt"]


@pytest.mark.asyncio
async def test_responses_api_routing_and_request_shaping() -> None:
    # DeepSeek V4 Pro uses Responses API with reasoning effort and without tools/include
    mock_chat = AsyncMock(return_value=_fake_chat_response())
    mock_responses = AsyncMock(return_value=_fake_responses_response("from responses"))
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
        mock_client_class.return_value.chat.completions.create = mock_chat
        mock_client_class.return_value.responses.create = mock_responses
        provider = OpenAICompatProvider(
            api_key="sk-test",
            default_model="deepseek-v4-pro",
            spec=find_by_name("deepseek"),
        )
        result = await provider.chat(
            messages=[{"role": "user", "content": "hello"}],
            model="deepseek-v4-pro",
            reasoning_effort="none",
        )
    assert result.content == "from responses"
    mock_responses.assert_awaited_once()
    mock_chat.assert_not_awaited()
    call_kwargs = mock_responses.call_args.kwargs
    assert call_kwargs["model"] == "deepseek-v4-pro"
    assert call_kwargs["reasoning"] == {"effort": "none"}
    assert "tools" not in call_kwargs
    assert "include" not in call_kwargs

    # DeepSeek vision converts image_url blocks to Responses API input_image
    mock_chat = AsyncMock(return_value=_fake_chat_response())
    mock_responses = AsyncMock(return_value=_fake_responses_response("vision response"))
    vision_content = [
        {"type": "text", "text": "describe this image"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}},
    ]
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
        mock_client_class.return_value.chat.completions.create = mock_chat
        mock_client_class.return_value.responses.create = mock_responses
        provider = OpenAICompatProvider(
            api_key="sk-test-key",
            default_model="deepseek-v4-flash-vision-exp",
            spec=find_by_name("deepseek"),
        )
        result = await provider.chat(
            messages=[{"role": "user", "content": vision_content}],
            model="deepseek-v4-flash-vision-exp",
        )
    assert result.content == "vision response"
    mock_chat.assert_not_awaited()
    assert mock_responses.call_args.kwargs["input"] == [{
        "role": "user",
        "content": [
            {"type": "input_text", "text": "describe this image"},
            {"type": "input_image", "image_url": "data:image/png;base64,AA==", "detail": "auto"},
        ],
    }]

    # Direct OpenAI GPT-5 uses Responses API with encrypted reasoning include
    mock_chat = AsyncMock(return_value=_fake_chat_response())
    mock_responses = AsyncMock(return_value=_fake_responses_response("from responses"))
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
        mock_client_class.return_value.chat.completions.create = mock_chat
        mock_client_class.return_value.responses.create = mock_responses
        provider = OpenAICompatProvider(
            api_key="sk-test-key",
            default_model="gpt-5-chat",
            spec=find_by_name("openai"),
        )
        result = await provider.chat(
            messages=[{"role": "user", "content": "hello"}],
            model="gpt-5-chat",
        )
    assert result.content == "from responses"
    mock_responses.assert_awaited_once()
    mock_chat.assert_not_awaited()
    gpt5_kwargs = mock_responses.call_args.kwargs
    assert gpt5_kwargs["model"] == "gpt-5-chat"
    assert gpt5_kwargs["max_output_tokens"] == 4096
    assert "input" in gpt5_kwargs
    assert "messages" not in gpt5_kwargs
    assert gpt5_kwargs["include"] == ["reasoning.encrypted_content"]

    # Direct OpenAI reasoning on gpt-4o prefers Responses API
    mock_chat = AsyncMock(return_value=_fake_chat_response())
    mock_responses = AsyncMock(return_value=_fake_responses_response("reasoned"))
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
        mock_client_class.return_value.chat.completions.create = mock_chat
        mock_client_class.return_value.responses.create = mock_responses
        provider = OpenAICompatProvider(
            api_key="sk-test-key",
            default_model="gpt-4o",
            spec=find_by_name("openai"),
        )
        await provider.chat(
            messages=[{"role": "user", "content": "hello"}],
            model="gpt-4o",
            reasoning_effort="medium",
        )
    mock_responses.assert_awaited_once()
    mock_chat.assert_not_awaited()
    assert mock_responses.call_args.kwargs["reasoning"] == {"effort": "medium"}
    assert mock_responses.call_args.kwargs["include"] == ["reasoning.encrypted_content"]

    # Direct OpenAI gpt-4o without reasoning and OpenRouter openai/gpt-5 stay on Chat Completions
    for provider_name, api_base, model in (
        ("openai", None, "gpt-4o"),
        ("openrouter", "https://openrouter.ai/api/v1", "openai/gpt-5"),
    ):
        mock_chat = AsyncMock(return_value=_fake_chat_response())
        mock_responses = AsyncMock(return_value=_fake_responses_response())
        with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
            mock_client_class.return_value.chat.completions.create = mock_chat
            mock_client_class.return_value.responses.create = mock_responses
            provider = OpenAICompatProvider(
                api_key="sk-test-key",
                api_base=api_base,
                default_model=model,
                spec=find_by_name(provider_name),
            )
            await provider.chat(messages=[{"role": "user", "content": "hello"}], model=model)
        mock_chat.assert_awaited_once()
        mock_responses.assert_not_awaited()

    # Responses API preserves optional tool fields with strict=False
    mock_responses = AsyncMock(return_value=_fake_responses_response())
    parameters = {
        "type": "object",
        "properties": {"query": {"type": "string"}},
        "required": [],
    }
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client:
        mock_client.return_value.responses.create = mock_responses
        provider = OpenAICompatProvider(
            api_key="sk-test",
            default_model="gpt-5",
            spec=find_by_name("openai"),
        )
        result = await provider.chat(
            messages=[{"role": "user", "content": "Search issues"}],
            tools=[{"type": "function", "function": {"name": "list_issues", "parameters": parameters}}],
        )
    assert result.content == "ok"
    mock_responses.assert_awaited_once()
    tool = mock_responses.call_args.kwargs["tools"][0]
    assert tool["strict"] is False
    assert tool["parameters"] == parameters


@pytest.mark.asyncio
async def test_responses_api_streaming_and_compaction_retry() -> None:
    # Streaming GPT-5 uses Responses API and closes stream cleanly
    mock_chat = AsyncMock(return_value=_StalledStream())
    stream = MagicMock()
    stream.__aiter__.side_effect = lambda: _fake_responses_stream("hi")
    mock_responses = AsyncMock(return_value=stream)
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
        mock_client_class.return_value.chat.completions.create = mock_chat
        mock_client_class.return_value.responses.create = mock_responses
        provider = OpenAICompatProvider(
            api_key="sk-test-key",
            default_model="gpt-5-chat",
            spec=find_by_name("openai"),
        )
        result = await provider.chat_stream(
            messages=[{"role": "user", "content": "hello"}],
            model="gpt-5-chat",
        )
    assert result.content == "hi"
    assert result.finish_reason == "stop"
    stream.__aexit__.assert_awaited_once()
    mock_responses.assert_awaited_once()
    mock_chat.assert_not_awaited()

    # Direct OpenAI retries without unsupported server compaction parameter and remembers capability
    mock_chat = AsyncMock(return_value=_fake_chat_response())
    mock_responses = AsyncMock(side_effect=[
        _FakeResponsesError(400, "Unknown parameter: context_management"),
        _fake_responses_response("compaction fallback"),
    ])
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
        mock_client_class.return_value.chat.completions.create = mock_chat
        mock_client_class.return_value.responses.create = mock_responses
        provider = OpenAICompatProvider(
            api_key="sk-test-key",
            default_model="gpt-5.6",
            spec=find_by_name("openai"),
        )
        result = await provider.chat_with_context(
            messages=[{"role": "user", "content": "hello"}],
            model="gpt-5.6",
            provider_context=ProviderCallContext(context_window_tokens=200_000),
        )
    assert result.content == "compaction fallback"
    assert result.provider_state is not None
    assert mock_responses.await_count == 2
    assert "context_management" in mock_responses.call_args_list[0].kwargs["extra_body"]
    assert "context_management" not in mock_responses.call_args_list[1].kwargs
    assert provider.supports_native_compaction("gpt-5.6") is False
    mock_chat.assert_not_awaited()


@pytest.mark.asyncio
async def test_responses_api_fallback_and_circuit_breaker() -> None:
    openai_spec = find_by_name("openai")

    # 404 from Responses endpoint falls back to Chat Completions
    mock_chat = AsyncMock(return_value=_fake_chat_response("from chat"))
    mock_responses = AsyncMock(side_effect=_FakeResponsesError(404, "Responses endpoint not supported"))
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
        mock_client_class.return_value.chat.completions.create = mock_chat
        mock_client_class.return_value.responses.create = mock_responses
        provider = OpenAICompatProvider(api_key="sk-test-key", default_model="gpt-5-chat", spec=openai_spec)
        result = await provider.chat(messages=[{"role": "user", "content": "hello"}], model="gpt-5-chat")
    assert result.content == "from chat"
    mock_responses.assert_awaited_once()
    mock_chat.assert_awaited_once()

    # Open circuit skips Responses API directly
    mock_chat = AsyncMock(return_value=_fake_chat_response("from chat"))
    mock_responses = AsyncMock(return_value=_fake_responses_response("from responses"))
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
        mock_client_class.return_value.chat.completions.create = mock_chat
        mock_client_class.return_value.responses.create = mock_responses
        provider = OpenAICompatProvider(api_key="sk-test-key", default_model="gpt-5-chat", spec=openai_spec)
        for _ in range(3):
            provider._record_responses_failure("gpt-5-chat", None)
        result = await provider.chat(messages=[{"role": "user", "content": "hello"}], model="gpt-5-chat")
    assert result.content == "from chat"
    mock_responses.assert_not_awaited()
    mock_chat.assert_awaited_once()

    # Streaming Responses API unsupported parameter falls back to Chat Completions stream
    mock_chat = AsyncMock(return_value=_fake_chat_stream("fallback stream"))
    mock_responses = AsyncMock(
        side_effect=_FakeResponsesError(400, "Unknown parameter: max_output_tokens for Responses API")
    )
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
        mock_client_class.return_value.chat.completions.create = mock_chat
        mock_client_class.return_value.responses.create = mock_responses
        provider = OpenAICompatProvider(api_key="sk-test-key", default_model="gpt-5-chat", spec=openai_spec)
        result = await provider.chat_stream(messages=[{"role": "user", "content": "hello"}], model="gpt-5-chat")
    assert result.content == "fallback stream"
    mock_responses.assert_awaited_once()
    mock_chat.assert_awaited_once()

    # 429 rate limit does NOT fall back to Chat Completions
    mock_chat = AsyncMock(return_value=_fake_chat_response("from chat"))
    mock_responses = AsyncMock(side_effect=_FakeResponsesError(429, "rate limit"))
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_class:
        mock_client_class.return_value.chat.completions.create = mock_chat
        mock_client_class.return_value.responses.create = mock_responses
        provider = OpenAICompatProvider(api_key="sk-test-key", default_model="gpt-5-chat", spec=openai_spec)
        result = await provider.chat(messages=[{"role": "user", "content": "hello"}], model="gpt-5-chat")
    assert result.finish_reason == "error"
    mock_responses.assert_awaited_once()
    mock_chat.assert_not_awaited()


def test_temperature_and_max_completion_tokens_rules() -> None:
    assert OpenAICompatProvider._supports_temperature("gpt-4o") is True
    assert OpenAICompatProvider._supports_temperature("gpt-5-chat") is False
    assert OpenAICompatProvider._supports_temperature("o3-mini") is False

    # Compatible providers keep temperature even when reasoning_effort is set
    for provider_name, model, responses in (
        ("deepseek", "deepseek-v4-flash", False),
        ("deepseek", "deepseek-v4-flash", True),
        ("mistral", "mistral-medium-3-5", False),
    ):
        with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
            provider = OpenAICompatProvider(
                api_key="sk-test-key",
                default_model=model,
                spec=find_by_name(provider_name),
            )
        build_request = provider._build_responses_body if responses else provider._build_kwargs
        request = build_request(
            messages=[{"role": "user", "content": "hello"}],
            tools=None,
            model=model,
            max_tokens=4096,
            temperature=0.2,
            reasoning_effort="high",
            tool_choice=None,
        )
        ctx = f"provider={provider_name}, model={model}, responses={responses}"
        assert request["temperature"] == 0.2, ctx
        if responses:
            assert request["reasoning"] == {"effort": "high"}, ctx
        else:
            assert request["reasoning_effort"] == "high", ctx

    # GPT-5 safe parameters: max_completion_tokens and no temperature
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        openai_provider = OpenAICompatProvider(
            api_key="sk-test-key",
            default_model="gpt-5-chat",
            spec=find_by_name("openai"),
        )
    gpt5_kwargs = openai_provider._build_kwargs(
        messages=[{"role": "user", "content": "hello"}],
        tools=None,
        model="gpt-5-chat",
        max_tokens=4096,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )
    assert gpt5_kwargs["model"] == "gpt-5-chat"
    assert gpt5_kwargs["max_completion_tokens"] == 4096
    assert "max_tokens" not in gpt5_kwargs
    assert "temperature" not in gpt5_kwargs

    # max_completion_tokens vs max_tokens selection by model name on custom provider
    custom_spec = find_by_name("custom")
    for model_name, expected_key in (
        ("gpt-5.4", "max_completion_tokens"),
        ("o1-mini", "max_completion_tokens"),
        ("o3-mini", "max_completion_tokens"),
        ("o4-mini", "max_completion_tokens"),
        ("gpt-4", "max_tokens"),
        ("foo3-mini", "max_tokens"),
        ("foo4-mini", "max_tokens"),
    ):
        with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
            provider = OpenAICompatProvider(
                api_key="sk-test-key",
                default_model=model_name,
                spec=custom_spec,
            )
        kwargs = provider._build_kwargs(
            messages=[{"role": "user", "content": "hello"}],
            tools=None,
            model=model_name,
            max_tokens=2048,
            temperature=0.7,
            reasoning_effort=None,
            tool_choice=None,
        )
        other_key = "max_tokens" if expected_key == "max_completion_tokens" else "max_completion_tokens"
        assert kwargs[expected_key] == 2048, f"model={model_name}"
        assert other_key not in kwargs, f"model={model_name}"


@pytest.mark.asyncio
async def test_gpt6_temperature_requires_explicit_none_effort() -> None:
    cases = (
        ("gpt-6.1-sol", "high", False),
        ("gpt-6-sol", "high", False),
        ("gpt-6-sol", None, False),
        ("gpt-6-sol", "none", True),
    )
    for api_type in ("chat_completions", "responses"):
        for model, effort, supports_temperature in cases:
            mock_chat = AsyncMock(return_value=_fake_chat_response())
            mock_responses = AsyncMock(return_value=_fake_responses_response())
            with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client:
                mock_client.return_value.chat.completions.create = mock_chat
                mock_client.return_value.responses.create = mock_responses
                provider = OpenAICompatProvider(
                    api_key="sk-test-key",
                    default_model=model,
                    spec=find_by_name("openai"),
                    model_api=ModelAPICapabilities((api_type,), api_type),
                )
                result = await provider.chat(
                    messages=[{"role": "user", "content": "hello"}],
                    temperature=0.2,
                    reasoning_effort=effort,
                )

            ctx = f"api_type={api_type}, model={model}, effort={effort!r}"
            assert result.content == "ok", ctx
            request_mock = mock_responses if api_type == "responses" else mock_chat
            other_mock = mock_chat if api_type == "responses" else mock_responses
            request_mock.assert_awaited_once()
            other_mock.assert_not_awaited()
            request = request_mock.call_args.kwargs
            if supports_temperature:
                assert request["temperature"] == 0.2, ctx
            else:
                assert "temperature" not in request, ctx
                if api_type == "responses":
                    assert request["include"] == ["reasoning.encrypted_content"], ctx


@pytest.mark.parametrize("stream", [False, True])
async def test_chat_wire_preserves_tools_and_options(stream):
    requests = []
    call = {"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": '{"id":7}'}}
    tools = [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object"}}}]

    def handler(request):
        requests.append(request)
        message = {"role": "assistant", "tool_calls": [call]}
        usage = {"prompt_tokens": 13, "completion_tokens": 3}
        if stream:
            chunk = {"choices": [{"delta": message, "finish_reason": "tool_calls"}]}
            last = {"choices": [], "usage": usage}
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"},
                                  text=f"data: {json.dumps(chunk)}\n\ndata: {json.dumps(last)}\n\ndata: [DONE]\n\n")
        return httpx.Response(200, json={
            "choices": [{"message": message, "finish_reason": "tool_calls"}], "usage": usage,
        })

    provider = OpenAICompatProvider(api_key="fixture", default_model="example", extra_body={"vendor": {"flag": True}})
    messages = [{"role": "user", "content": "查一下"}]
    async with AsyncOpenAI(api_key="fixture", base_url="https://example.invalid/v1", default_query={"v": "2"},
                           http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler))) as client:
        provider._client = client
        result = await (provider.chat_stream if stream else provider.chat)(messages, tools=tools)
    request, = requests
    assert request.url.path == "/v1/chat/completions"
    assert request.url.params["v"] == "2"
    assert request.headers["authorization"] == "Bearer fixture"
    body = json.loads(request.content)
    assert (body["messages"], body["tools"], body["vendor"]) == (messages, tools, {"flag": True})
    if stream:
        assert body["stream_options"] == {"include_usage": True}
        assert "timeout" not in body
        assert request.extensions["timeout"]["read"] > 0
    assert result.finish_reason == "tool_calls"
    assert result.tool_calls[0].arguments == {"id": 7}
    assert result.usage and result.usage.input_tokens == 13


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("opt_in", [False, True])
async def test_astra_persistent_reasoning_wire_request(stream, opt_in):
    requests = []

    def handler(request):
        requests.append(request)
        response = {"id": "resp_test", "status": "completed", "output": []}
        if stream:
            event = {"type": "response.completed", "response": response}
            return httpx.Response(200, text=f"data: {json.dumps(event)}\n\n", headers={"content-type": "text/event-stream"})
        return httpx.Response(200, json=response)

    async def async_handler(request):
        if opt_in and stream:
            await asyncio.sleep(0.05)
        return handler(request)

    reasoning = {"experimental": {"persistent": {"deadline": "24h"}}}
    extra = {"reasoning": reasoning} if opt_in else {}
    if opt_in and stream:
        extra["tools"] = [{"type": "clock"}]
    from nanobot.config.schema import Config
    from nanobot.providers.factory import make_provider

    config = Config.model_validate({
        "providers": {"openai": {"apiKey": "fixture"}},
        "modelPresets": {"astra": {"provider": "openai", "model": "gpt-6.3-astra", "extraBody": extra}},
    })
    provider = make_provider(config, preset=config.model_presets["astra"])
    assert isinstance(provider, OpenAICompatProvider)
    with patch.dict("os.environ", {"NANOBOT_STREAM_IDLE_TIMEOUT_S": "0.02"} if opt_in and stream else {}):
        async with AsyncOpenAI(api_key="fixture", base_url="https://api.openai.com/v1",
                               http_client=httpx.AsyncClient(transport=httpx.MockTransport(async_handler))) as client:
            provider._client = client
            invoke = provider.chat_stream if stream else provider.chat
            result = await invoke([{"role": "user", "content": "test"}], tools=[
                {"type": "function", "function": {"name": "local_check", "parameters": {"type": "object"}}},
            ])
    assert result.finish_reason != "error", result.content
    request, = requests
    assert request.url.path == "/v1/responses"
    if opt_in:
        assert request.extensions["timeout"]["read"] == 24 * 60 * 60.0
    body = json.loads(request.content)
    assert body["model"] == "gpt-6.3-astra"
    assert body.get("reasoning") == (reasoning if opt_in else None)
    assert not body.get("background")
    assert body["store"] is False
    assert [t["type"] for t in body["tools"]] == (["function", "clock"] if opt_in else ["function"])
    assert body["tools"][0]["name"] == "local_check"


@pytest.mark.asyncio
async def test_persistent_reasoning_accepts_another_capable_catalog_model():
    model = ProviderModelSpec(id="synthetic-model", supports_persistent_reasoning=True)
    spec = find_by_name("openai")
    assert spec is not None
    provider = OpenAICompatProvider(
        spec=replace(spec, builtin_models=(*spec.builtin_models, model)), default_model=model.id,
        model_api=ModelAPICapabilities(("responses", "chat_completions"), "responses"),
        extra_body={"reasoning": {"experimental": {"persistent": {"deadline": "24h"}}}},
    )
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as factory:
        client = factory.return_value
        client.base_url = "https://api.openai.com/v1/"
        client.responses.create = AsyncMock(return_value=_fake_responses_response())
        result = await provider.chat(
            [{"role": "user", "content": "test"}],
            tools=[
                {"type": "function", "function": {"name": "clock", "parameters": {"type": "object"}}},
                {"type": "function", "function": {"name": "local_check", "parameters": {"type": "object"}}},
            ],
        )
        client.responses.create.assert_awaited_once()
        body = client.responses.create.call_args.kwargs
        assert body["model"] == model.id
        assert body["tools"] == [
            {"type": "function", "name": "local_check", "description": "", "parameters": {"type": "object"}, "strict": False},
            {"type": "clock"},
        ]
        client.chat.completions.create.assert_not_called()
    assert result.content == "ok"


@pytest.mark.asyncio
@pytest.mark.parametrize(("overrides", "error"), [
    ({"effort": "high"}, "effort"),
    ({"effort": "none"}, "effort"),
    ({"extra_effort": "low"}, "effort"),
    ({"deadline": "1h"}, "24h"),
    ({"background": True}, "foreground"),
    ({"model": "gpt-6.2-astra"}, "does not support persistent reasoning"),
    ({"model": "other/gpt-6.3-astra"}, "does not support persistent reasoning"),
    ({"extra": {"model": "gpt-6.2-astra"}}, "model override"),
    ({"provider": "custom"}, "direct OpenAI"),
    ({"base": "https://api.openai.com.example.test/v1"}, "direct OpenAI"),
    ({"chat_only": True}, "Responses"),
])
async def test_persistent_reasoning_rejects_incompatible_request_before_sending(overrides, error):
    reasoning = {"experimental": {"persistent": {"deadline": overrides.get("deadline", "24h")}}}
    if "extra_effort" in overrides:
        reasoning["effort"] = overrides["extra_effort"]
    provider = OpenAICompatProvider(
        spec=find_by_name(overrides.get("provider", "openai")), default_model="gpt-6.3-astra",
        model_api=ModelAPICapabilities() if overrides.get("chat_only") else None,
        extra_body={
            "reasoning": reasoning, "background": overrides.get("background", False), **overrides.get("extra", {}),
        },
    )
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as factory:
        client = factory.return_value
        client.base_url = overrides.get("base", "https://api.openai.com/v1/")
        result = await provider.chat([{"role": "user", "content": "test"}],
                                     model=overrides.get("model"), reasoning_effort=overrides.get("effort"))
        client.responses.create.assert_not_called()
        client.chat.completions.create.assert_not_called()
    assert result.finish_reason == "error" and error in result.content
    assert result.error_should_retry is False


@pytest.mark.asyncio
async def test_unrelated_experimental_reasoning_passes_through_on_custom_provider():
    extra = {"reasoning": {"experimental": {"vendor_option": True}}}
    provider = OpenAICompatProvider(spec=find_by_name("custom"), default_model="custom-model", extra_body=extra)
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as factory:
        client = factory.return_value
        client.chat.completions.create = AsyncMock(return_value=_fake_chat_response())
        result = await provider.chat([{"role": "user", "content": "test"}])
        client.chat.completions.create.assert_awaited_once()
        assert client.chat.completions.create.call_args.kwargs["extra_body"] == extra
        client.responses.create.assert_not_called()
    assert result.content == "ok"


@pytest.mark.asyncio
async def test_persistent_reasoning_does_not_fall_back_after_responses_rejection():
    provider = OpenAICompatProvider(
        spec=find_by_name("openai"), default_model="gpt-6.3-astra",
        extra_body={"reasoning": {"experimental": {"persistent": {"deadline": "24h"}}}},
    )
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as factory:
        client = factory.return_value
        client.base_url = "https://api.openai.com/v1/"
        client.responses.create = AsyncMock(side_effect=httpx.ReadTimeout("timed out"))
        timeout_result = await provider.chat([{"role": "user", "content": "test"}])
        assert timeout_result.finish_reason == "error" and timeout_result.error_should_retry is False
        client.responses.create = AsyncMock(side_effect=_FakeResponsesError(400, "Unsupported endpoint: responses"))
        result = await provider.chat([{"role": "user", "content": "test"}])
        client.responses.create.assert_awaited_once()
        client.chat.completions.create.assert_not_called()
    assert result.finish_reason == "error" and result.error_should_retry is False


def test_message_sanitization_preserves_reasoning_commentary_and_tool_call_ids() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    # Message-level reasoning_content, extra_content, and tool_call extra_content are preserved
    sanitized = provider._sanitize_messages([
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": "done",
            "reasoning_content": "hidden",
            "extra_content": {"debug": True},
            "tool_calls": [
                {
                    "id": "call_1",
                    "type": "function",
                    "function": {"name": "fn", "arguments": "{}"},
                    "extra_content": {"google": {"thought_signature": "sig"}},
                }
            ],
        },
        {"role": "user", "content": "thanks"},
    ])
    assert sanitized[1]["content"] == "done"
    assert sanitized[1]["reasoning_content"] == "hidden"
    assert sanitized[1]["extra_content"] == {"debug": True}
    assert sanitized[1]["tool_calls"][0]["extra_content"] == {"google": {"thought_signature": "sig"}}

    # Assistant commentary alongside tool_calls is replayed
    openai_spec = find_by_name("openai")
    assert openai_spec is not None
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        openai_provider = OpenAICompatProvider(spec=openai_spec)
    kwargs = openai_provider._build_kwargs(
        messages=[
            {"role": "user", "content": "check the files"},
            {
                "role": "assistant",
                "content": "I am checking the profile first.",
                "tool_calls": [_tool_call("call_1")],
            },
            {"role": "tool", "tool_call_id": "call_1", "content": "done"},
        ],
        tools=None,
        model="gpt-5",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort="high",
        tool_choice=None,
    )
    assert kwargs["messages"][1]["content"] == "I am checking the profile first."

    # Consecutive assistant messages: default preserves tool_call_id, Mistral normalizes to 9-char id
    consecutive_history = [
        {"role": "user", "content": "不错"},
        {"role": "assistant", "content": "对，破 4 万指日可待"},
        {
            "role": "assistant",
            "content": "<think>我再查一下</think>",
            "tool_calls": [
                {
                    "id": "call_function_akxp3wqzn7ph_1",
                    "type": "function",
                    "function": {"name": "exec", "arguments": "{}"},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_function_akxp3wqzn7ph_1", "name": "exec", "content": "ok"},
        {"role": "user", "content": "多少star了呢"},
    ]
    default_sanitized = provider._sanitize_messages(consecutive_history)
    assert default_sanitized[1]["role"] == "assistant"
    assert default_sanitized[1]["content"] == "<think>我再查一下</think>"
    assert default_sanitized[1]["tool_calls"][0]["id"] == "call_function_akxp3wqzn7ph_1"
    assert default_sanitized[2]["tool_call_id"] == "call_function_akxp3wqzn7ph_1"

    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        mistral_provider = OpenAICompatProvider(spec=find_by_name("mistral"))
    mistral_sanitized = mistral_provider._sanitize_messages(consecutive_history)
    assert mistral_sanitized[1]["role"] == "assistant"
    assert mistral_sanitized[1]["content"] == "<think>我再查一下</think>"
    assert mistral_sanitized[1]["tool_calls"][0]["id"] == "3ec83c30d"
    assert mistral_sanitized[2]["tool_call_id"] == "3ec83c30d"

    # Duplicate tool_call IDs in history are deduplicated and matched to tool results
    deduped = provider._sanitize_messages([
        {"role": "user", "content": "check both files"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "ab1b45c2a",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": '{"path":"a.txt"}'},
                },
                {
                    "id": "ab1b45c2a",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": '{"path":"b.txt"}'},
                },
            ],
        },
        {"role": "tool", "tool_call_id": "ab1b45c2a", "name": "read_file", "content": "a"},
        {"role": "tool", "tool_call_id": "ab1b45c2a", "name": "read_file", "content": "b"},
        {"role": "user", "content": "continue"},
    ])
    tool_call_ids = [tc["id"] for tc in deduped[1]["tool_calls"]]
    tool_result_ids = [deduped[2]["tool_call_id"], deduped[3]["tool_call_id"]]
    assert tool_call_ids[0] == "ab1b45c2a"
    assert len(tool_call_ids) == len(set(tool_call_ids)) == 2
    assert tool_result_ids == tool_call_ids


def test_message_sanitization_normalizes_history_tool_arguments() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    cases = (
        ("dict-args", {"name": "exec", "arguments": {"cmd": "ls -la"}}, '{"cmd": "ls -la"}'),
        ("single-quoted-obj", {"name": "exec", "arguments": "{'cmd': 'pwd'}"}, '{"cmd": "pwd"}'),
        ("missing-args", {"name": "exec"}, "{}"),
    )
    for case_id, fn_payload, expected_args in cases:
        sanitized = provider._sanitize_messages([
            {"role": "user", "content": "hi"},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [{"id": "call_1", "type": "function", "function": fn_payload}],
            },
            {"role": "tool", "tool_call_id": "call_1", "name": "exec", "content": "ok"},
            {"role": "user", "content": "done"},
        ])
        assert sanitized[1]["tool_calls"][0]["function"]["arguments"] == expected_args, f"case={case_id}"


def test_deepseek_reasoning_content_backfill_for_v4_and_chat() -> None:
    # deepseek-v4-flash backfills missing reasoning_content on tool history (#3554, #3584)
    kw_missing = _deepseek_kwargs([
        {"role": "system", "content": "system"},
        {"role": "user", "content": "can we use wechat?"},
        {"role": "assistant", "content": "", "tool_calls": [_tool_call("call_bad")]},
        {"role": "tool", "tool_call_id": "call_bad", "name": "my", "content": "channels"},
        {"role": "user", "content": "continue"},
    ])
    assert [m["role"] for m in kw_missing["messages"]] == [
        "system", "user", "assistant", "tool", "user",
    ]
    assert kw_missing["messages"][2]["reasoning_content"] == ""
    assert kw_missing["messages"][2]["tool_calls"][0]["function"]["name"] == "my"

    # deepseek-v4-flash preserves existing reasoning_content on tool history
    kw_present = _deepseek_kwargs([
        {"role": "user", "content": "can we use wechat?"},
        {
            "role": "assistant",
            "content": "",
            "reasoning_content": "I should inspect supported channels.",
            "tool_calls": [_tool_call("call_good")],
        },
        {"role": "tool", "tool_call_id": "call_good", "name": "my", "content": "channels"},
        {"role": "user", "content": "continue"},
    ])
    assert kw_present["messages"][1]["role"] == "assistant"
    assert kw_present["messages"][1]["reasoning_content"] == "I should inspect supported channels."
    assert kw_present["messages"][2]["role"] == "tool"

    spec = find_by_name("deepseek")
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        v4_pro = OpenAICompatProvider(api_key="k", default_model="deepseek-v4-pro", spec=spec)

    # deepseek-v4-pro backfills legacy tool-call and plain assistant messages when thinking is high
    kw_legacy = v4_pro._build_kwargs(
        messages=[
            {"role": "user", "content": "search for news"},
            {"role": "assistant", "content": "", "tool_calls": [
                {"id": "tc1", "type": "function", "function": {"name": "web_search", "arguments": "{}"}}
            ]},
            {"role": "tool", "tool_call_id": "tc1", "content": "result"},
            {"role": "assistant", "content": "Here are the results."},
            {"role": "user", "content": "hi"},
        ],
        tools=None,
        model="deepseek-v4-pro",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort="high",
        tool_choice=None,
    )
    for msg in kw_legacy["messages"]:
        if msg.get("role") == "assistant":
            assert "reasoning_content" in msg, "legacy assistant message missing reasoning_content"
            assert msg["reasoning_content"] == ""

    # deepseek-v4-pro does not backfill tool-call or plain assistant messages when effort="none"
    kw_off_tools = v4_pro._build_kwargs(
        messages=[
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "", "tool_calls": [
                {"id": "tc1", "type": "function", "function": {"name": "web_search", "arguments": "{}"}}
            ]},
            {"role": "tool", "tool_call_id": "tc1", "content": "result"},
            {"role": "user", "content": "thanks"},
        ],
        tools=None,
        model="deepseek-v4-pro",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort="none",
        tool_choice=None,
    )
    for msg in kw_off_tools["messages"]:
        if msg.get("role") == "assistant" and msg.get("tool_calls"):
            assert "reasoning_content" not in msg

    kw_off_plain = v4_pro._build_kwargs(
        messages=[
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "ok"},
            {"role": "user", "content": "continue"},
        ],
        tools=None,
        model="deepseek-v4-pro",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort="none",
        tool_choice=None,
    )
    assert "reasoning_content" not in kw_off_plain["messages"][1]

    # deepseek-v4-pro backfills incomplete reasoning history when effort is implicit (None)
    kw_implicit = v4_pro._build_kwargs(
        messages=[
            {"role": "system", "content": "system"},
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "", "tool_calls": [
                {"id": "tc1", "type": "function", "function": {"name": "web_search", "arguments": "{}"}}
            ]},
            {"role": "tool", "tool_call_id": "tc1", "content": "result"},
            {"role": "user", "content": "thanks"},
        ],
        tools=None,
        model="deepseek-v4-pro",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )
    assert [msg["role"] for msg in kw_implicit["messages"]] == [
        "system", "user", "assistant", "tool", "user",
    ]
    assert kw_implicit["messages"][2]["reasoning_content"] == ""
    assert kw_implicit["messages"][-1]["content"] == "thanks"

    # Non-thinking deepseek-chat keeps history untouched without backfilling reasoning_content
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        ds_chat = OpenAICompatProvider(api_key="k", default_model="deepseek-chat", spec=spec)
    kw_chat = ds_chat._build_kwargs(
        messages=[
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "", "tool_calls": [
                {"id": "tc1", "type": "function", "function": {"name": "web_search", "arguments": "{}"}}
            ]},
            {"role": "tool", "tool_call_id": "tc1", "content": "result"},
            {"role": "user", "content": "thanks"},
        ],
        tools=None,
        model="deepseek-chat",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )
    assert [msg["role"] for msg in kw_chat["messages"]] == ["user", "assistant", "tool", "user"]
    assert kw_chat["messages"][1]["tool_calls"]
    assert "reasoning_content" not in kw_chat["messages"][1]


def test_deepseek_flash_backfills_missing_tool_history_reasoning() -> None:
    tools = [{
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read a file.",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string"}},
                "required": ["path"],
            },
        },
    }]
    spec = find_by_name("deepseek")
    for model in ("deepseek-flash", "deepseek/deepseek-flash"):
        provider = OpenAICompatProvider(api_key="k", default_model=model, spec=spec)
        for effort in (None, "high", "none", "minimal"):
            for history_reasoning in (None, "", "Existing reasoning."):
                assistant = {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{
                        "id": "call_read_file",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": '{"path": "example.txt"}'},
                    }],
                }
                if history_reasoning is not None:
                    assistant["reasoning_content"] = history_reasoning
                messages = [
                    {"role": "user", "content": "Read example.txt and tell me its contents."},
                    assistant,
                    {"role": "tool", "tool_call_id": "call_read_file", "content": "hello world"},
                ]
                kwargs = provider._build_kwargs(
                    messages=messages,
                    tools=tools,
                    model=model,
                    max_tokens=128,
                    temperature=0.7,
                    reasoning_effort=effort,
                    tool_choice=None,
                )
                ctx = f"model={model}, effort={effort!r}, history_reasoning={history_reasoning!r}"
                sent_assistant = kwargs["messages"][1]
                if history_reasoning is not None:
                    assert sent_assistant["reasoning_content"] == history_reasoning, ctx
                elif effort == "none":
                    assert "reasoning_content" not in sent_assistant, ctx
                else:
                    assert sent_assistant["reasoning_content"] == "", ctx
                assert sent_assistant["tool_calls"] == assistant["tool_calls"], ctx
                assert kwargs["messages"][2] == messages[2], ctx
                assert ("reasoning_content" in assistant) == (history_reasoning is not None), ctx
                if effort is None:
                    assert "reasoning_effort" not in kwargs, ctx
                    assert "extra_body" not in kwargs, ctx


def test_deepseek_content_coercion_and_multimodal_preservation() -> None:
    deepseek_spec = find_by_name("deepseek")

    # Text-only list content is coerced to string on deepseek-chat, but kept as list on OpenAI
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        ds_chat = OpenAICompatProvider(api_key="k", default_model="deepseek-chat", spec=deepseek_spec)
        openai_p = OpenAICompatProvider(api_key="k", default_model="gpt-4o", spec=find_by_name("openai"))

    kw_ds = ds_chat._build_kwargs(
        messages=[{
            "role": "user",
            "content": [{"type": "text", "text": "hello "}, {"type": "text", "text": "world"}],
        }],
        tools=None,
        model="deepseek-chat",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )
    assert isinstance(kw_ds["messages"][0]["content"], str)
    assert "hello" in kw_ds["messages"][0]["content"]
    assert "world" in kw_ds["messages"][0]["content"]

    kw_openai = openai_p._build_kwargs(
        messages=[{"role": "user", "content": [{"type": "text", "text": "hello"}]}],
        tools=None,
        model="gpt-4o",
        max_tokens=1024,
        temperature=0.7,
        reasoning_effort=None,
        tool_choice=None,
    )
    assert isinstance(kw_openai["messages"][0]["content"], list)

    # DeepSeek vision models preserve multimodal image_url / input_image content
    urls = ["data:image/png;base64,AA==", "https://example.com/image.png"]
    for base_model in ("deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"):
        for prefixed in (False, True):
            model = f"deepseek/{base_model}" if prefixed else base_model
            with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
                p = OpenAICompatProvider(api_key="k", default_model=model, spec=deepseek_spec)
            for with_text in (False, True):
                content = [{"type": "text", "text": "describe these images"}] if with_text else []
                content.extend({"type": "image_url", "image_url": {"url": url}} for url in urls)
                for responses in (False, True):
                    build_request = p._build_responses_body if responses else p._build_kwargs
                    kw = build_request(
                        messages=[{"role": "user", "content": content}],
                        tools=None,
                        model=model,
                        max_tokens=1024,
                        temperature=0.7,
                        reasoning_effort=None,
                        tool_choice=None,
                    )
                    ctx = f"model={model}, with_text={with_text}, responses={responses}"
                    if responses:
                        expected = [{"type": "input_text", "text": "describe these images"}] if with_text else []
                        expected.extend(
                            {"type": "input_image", "image_url": url, "detail": "auto"} for url in urls
                        )
                        assert kw["input"] == [{"role": "user", "content": expected}], ctx
                    else:
                        assert kw["messages"][0]["content"] == content, ctx

    # DeepSeek V4 Pro text coercion preserves image content on both Chat Completions and Responses
    v4_provider = OpenAICompatProvider(api_key="k", default_model="deepseek-v4-pro", spec=deepseek_spec)
    for responses in (False, True):
        build_request = v4_provider._build_responses_body if responses else v4_provider._build_kwargs
        body = build_request(
            messages=[{"role": "user", "content": [
                {"type": "text", "text": "describe the image"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}},
            ]}],
            tools=None,
            model="deepseek-v4-pro",
            max_tokens=1024,
            temperature=0.7,
            reasoning_effort=None,
            tool_choice=None,
        )
        if responses:
            assert body["input"] == [{
                "role": "user",
                "content": [
                    {"type": "input_text", "text": "describe the image"},
                    {"type": "input_image", "image_url": "data:image/png;base64,AA==", "detail": "auto"},
                ],
            }]
        else:
            assert body["messages"][0]["content"] == [
                {"type": "text", "text": "describe the image"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}},
            ]


def test_zhipu_and_dashscope_qwen_thinking_controls() -> None:
    # Zhipu GLM thinking controls
    for provider, model, effort, thinking_type in (
        ("zhipu", "glm-4.6", "none", "disabled"),
        ("zhipu", "glm-4.7", "none", "disabled"),
        ("zhipu", "glm-5", "none", "disabled"),
        ("zhipu", "glm-5.1", "none", "disabled"),
        ("zhipu", "glm-5.2", "none", "disabled"),
        ("zhipu", "glm-5.2", "minimal", "disabled"),
        ("zhipu", "glm-4.7", "high", "enabled"),
        ("zhipu", "glm-4.7", None, None),
        ("zhipu", "glm-5.3", "none", None),
        ("zhipu", "glm-5.3-flash", "none", None),
        ("custom", "glm-4.7", "none", None),
    ):
        kw = _build_kwargs_for(provider, model, reasoning_effort=effort)
        ctx = f"provider={provider}, model={model}, effort={effort!r}"
        assert kw.get("extra_body", {}).get("thinking", {}).get("type") == thinking_type, ctx
        if effort == "none":
            assert "reasoning_effort" not in kw, ctx

    # DashScope thinking enable/disable & minimal/minimum retranslation
    kw_ds_med = _build_kwargs_for("dashscope", "qwen3-plus", reasoning_effort="medium")
    assert kw_ds_med["extra_body"] == {"enable_thinking": True}

    for effort in ("minimal", "minimum"):
        kw_ds_min = _build_kwargs_for("dashscope", "qwen3-plus", reasoning_effort=effort)
        assert kw_ds_min["reasoning_effort"] == "minimum", f"effort={effort}"
        assert kw_ds_min["extra_body"] == {"enable_thinking": False}, f"effort={effort}"

    kw_ds_none = _build_kwargs_for("dashscope", "qwen3.6-plus", reasoning_effort="none")
    assert kw_ds_none.get("extra_body") == {"enable_thinking": False}
    assert "reasoning_effort" not in kw_ds_none

    kw_openai_min = _build_kwargs_for("openai", "gpt-5", reasoning_effort="minimal")
    assert kw_openai_min["reasoning_effort"] == "minimal"

    # Model-level Qwen enable_thinking on non-DashScope providers (e.g. OpenRouter)
    kw_or_qwen_on = _build_kwargs_for("openrouter", "qwen/qwen3.6-flash", reasoning_effort="medium")
    assert kw_or_qwen_on["extra_body"] == {"enable_thinking": True, "reasoning": {"effort": "medium"}}

    kw_or_qwen_off = _build_kwargs_for("openrouter", "qwen/qwen3.5-flash", reasoning_effort="none")
    assert kw_or_qwen_off["extra_body"] == {"enable_thinking": False, "reasoning": {"effort": "none"}}


def test_minimax_thinking_and_model_metadata() -> None:
    from nanobot.webui.settings_models import reasoning_effort_values_for

    kw_med = _build_kwargs_for("minimax", "MiniMax-M2.7", reasoning_effort="medium")
    assert kw_med["extra_body"] == {"reasoning_split": True}

    # Off presets map to low effort with reasoning_split=True (M3.1-Flash rejects reasoning_split=false)
    for model in ("MiniMax-M2.7", "MiniMax-M3.1-Flash", "MiniMax-M4"):
        for effort in ("none", "minimal"):
            kw = _build_kwargs_for("minimax", model, reasoning_effort=effort)
            ctx = f"model={model}, effort={effort}"
            assert kw["reasoning_effort"] == "low", ctx
            assert kw["extra_body"] == {"reasoning_split": True}, ctx

    for model in ("MiniMax-M2.7", "MiniMax-M3"):
        assert reasoning_effort_values_for("minimax", model) == ["", "low", "medium", "high"], f"model={model}"

    minimax_spec = find_by_name("minimax")
    for model in ("MiniMax-M3.1-Flash", "MiniMax-M4"):
        meta = minimax_spec.model_metadata(model)
        assert meta is not None, f"model={model}"
        assert meta.context_window == 1_000_000, f"model={model}"
        assert meta.reasoning_efforts == ("low", "medium", "high", "xhigh", "max"), f"model={model}"
        assert meta.default_reasoning_effort == "max", f"model={model}"
        assert meta.input_modalities == ("text", "image"), f"model={model}"


def test_volcengine_byteplus_deepseek_and_default_thinking_controls() -> None:
    # Providers omit extra_body when reasoning_effort is None
    for provider_name, model in (
        ("dashscope", "qwen-turbo"),
        ("minimax", "MiniMax-M2.7"),
        ("byteplus", "doubao-seed-2-0-pro"),
        ("deepseek", "deepseek-chat"),
        ("moonshot", "kimi-k2.5"),
        ("openrouter", "moonshotai/kimi-k2.5"),
        ("openrouter", "qwen/qwen3.6-flash"),
    ):
        kw = _build_kwargs_for(provider_name, model, reasoning_effort=None)
        assert "extra_body" not in kw, f"provider={provider_name}, model={model}"

    assert "extra_body" not in _build_kwargs_for("openai", "gpt-4o", reasoning_effort="medium")

    # Volcengine & BytePlus thinking and max_completion_tokens
    kw_volc_think = _build_kwargs_for("volcengine", "doubao-seed-2-0-pro", reasoning_effort="high")
    assert kw_volc_think["extra_body"] == {"thinking": {"type": "enabled"}}

    for provider_name in ("volcengine", "volcengine_coding_plan"):
        kw_volc = _build_kwargs_for(provider_name, "doubao-seed-2-0-pro")
        assert kw_volc["max_completion_tokens"] == 1024, f"provider={provider_name}"
        assert "max_tokens" not in kw_volc, f"provider={provider_name}"

    kw_bp = _build_kwargs_for("byteplus", "doubao-seed-2-0-pro", reasoning_effort="minimal")
    assert kw_bp["extra_body"] == {"thinking": {"type": "disabled"}}

    # DeepSeek V4 Pro & DeepSeek Flash thinking / reasoning_effort controls
    kw_ds_high = _build_kwargs_for("deepseek", "deepseek-v4-pro", reasoning_effort="high")
    assert kw_ds_high["extra_body"] == {"thinking": {"type": "enabled"}}

    kw_ds_none = _build_kwargs_for("deepseek", "deepseek-v4-pro", reasoning_effort="none")
    assert kw_ds_none.get("extra_body") == {"thinking": {"type": "disabled"}}
    assert "reasoning_effort" not in kw_ds_none

    for effort, wire_effort, thinking_type in (
        ("minimal", "low", "enabled"),
        ("low", "low", "enabled"),
        ("none", None, "disabled"),
        (None, None, None),
    ):
        kw = _build_kwargs_for("deepseek", "deepseek-flash", reasoning_effort=effort)
        ctx = f"effort={effort!r}"
        if wire_effort is None:
            assert "reasoning_effort" not in kw, ctx
        else:
            assert kw["reasoning_effort"] == wire_effort, ctx
        if thinking_type is None:
            assert "extra_body" not in kw, ctx
        else:
            assert kw["extra_body"] == {"thinking": {"type": thinking_type}}, ctx


def test_moonshot_kimi_k2_thinking_and_temperature_controls() -> None:
    # Moonshot thinking type mapping (rejects sending both reasoning_effort and thinking, #3939)
    for model, effort, thinking_type in (
        ("kimi-k2.5", "medium", "enabled"),
        ("kimi-k2.5", "minimal", "disabled"),
        ("kimi-k2.5", "none", "disabled"),
        ("kimi-k2.6", "medium", "enabled"),
        ("kimi-k2.7-code", "medium", "enabled"),
        ("k2.6-code-preview", "high", "enabled"),
    ):
        kw = _build_kwargs_for("moonshot", model, reasoning_effort=effort)
        ctx = f"model={model}, effort={effort}"
        assert kw.get("extra_body") == {"thinking": {"type": thinking_type}}, ctx
        assert "reasoning_effort" not in kw, ctx

    # OpenRouter Kimi thinking + reasoning.effort mapping
    for model, effort in (
        ("moonshotai/kimi-k2.5", "medium"),
        ("moonshotai/kimi-k2.6", "medium"),
        ("moonshotai/kimi-k2.7-code", "high"),
    ):
        kw = _build_kwargs_for("openrouter", model, reasoning_effort=effort)
        ctx = f"openrouter model={model}, effort={effort}"
        assert kw.get("extra_body") == {
            "thinking": {"type": "enabled"},
            "reasoning": {"effort": effort},
        }, ctx
        assert "reasoning_effort" not in kw, ctx

    # Kimi K2.7 Code is always-thinking; effort="none" omits disabled thinking on both direct & OpenRouter
    for provider_name, model in (
        ("moonshot", "kimi-k2.7-code"),
        ("openrouter", "moonshotai/kimi-k2.7-code"),
    ):
        kw = _build_kwargs_for(provider_name, model, reasoning_effort="none")
        assert "extra_body" not in kw, f"provider={provider_name}"
        assert "reasoning_effort" not in kw, f"provider={provider_name}"

    # Kimi K2.5 and K2.6 omit temperature across all efforts; K2.7 Code overrides temperature to 1.0
    for model in ("kimi-k2.5", "kimi-k2.6"):
        for reasoning_effort in (None, "none", "minimal", "medium", "high"):
            kw = _build_kwargs_for("moonshot", model, reasoning_effort=reasoning_effort)
            assert "temperature" not in kw, f"model={model}, effort={reasoning_effort!r}"

    assert _build_kwargs_for("moonshot", "kimi-k2.7-code", reasoning_effort=None)["temperature"] == 1.0

    # Kimi K2 and K2-thinking series do not inject thinking extra_body
    for model in ("kimi-k2", "kimi-k2-thinking"):
        assert "extra_body" not in _build_kwargs_for("moonshot", model, reasoning_effort="high"), f"model={model}"


def test_moonshot_kimi_k3_reasoning_controls() -> None:
    for model in ("kimi-k3", "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"):
        # Native defaults
        kw_default = _build_kwargs_for("moonshot", model, reasoning_effort=None)
        assert "temperature" not in kw_default, f"default model={model}"
        assert "max_tokens" not in kw_default, f"default model={model}"
        assert kw_default["max_completion_tokens"] == 1024, f"default model={model}"
        assert "reasoning_effort" not in kw_default, f"default model={model}"
        assert "extra_body" not in kw_default, f"default model={model}"

        # Supported reasoning efforts preserved
        for effort in ("low", "high", "max"):
            kw = _build_kwargs_for("moonshot", model, reasoning_effort=effort)
            ctx = f"model={model}, effort={effort}"
            assert kw["reasoning_effort"] == effort, ctx
            assert "temperature" not in kw, ctx
            assert "extra_body" not in kw, ctx

        # Legacy medium effort normalized to max
        kw_med = _build_kwargs_for("moonshot", model, reasoning_effort="medium")
        assert kw_med["reasoning_effort"] == "max", f"medium model={model}"
        assert "extra_body" not in kw_med, f"medium model={model}"

        # Disabled efforts omitted
        for effort in ("none", "minimal"):
            kw = _build_kwargs_for("moonshot", model, reasoning_effort=effort)
            ctx = f"model={model}, disabled effort={effort}"
            assert "reasoning_effort" not in kw, ctx
            assert "temperature" not in kw, ctx
            assert "extra_body" not in kw, ctx


@pytest.mark.parametrize("effort", ["none", "minimal", "xhigh", "max"])
def test_minimax_responses_uses_supported_reasoning_effort(effort):
    provider = OpenAICompatProvider(
        api_key="test", api_base="https://api.minimax.cn/v1",
        default_model="MiniMax-Internal-Model", spec=find_by_name("minimax"),
    )
    assert provider._should_use_responses_api(None, effort)
    body = provider._build_responses_body(
        messages=[{"role": "user", "content": "hello"}], tools=None, model=None,
        max_tokens=1024, temperature=1.0, reasoning_effort=effort, tool_choice=None,
    )
    assert body["reasoning"] == {"effort": "low" if effort in ("none", "minimal") else effort}
