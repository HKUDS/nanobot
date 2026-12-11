"""Tests for StepFun Plan API reasoning field fallback in OpenAICompatProvider.

StepFun Plan API returns response content in the 'reasoning' field when
the model is in thinking mode and 'content' is empty. This test module
verifies the fallback logic for all code paths.
"""

from unittest.mock import AsyncMock, patch

import pytest
from openai.types.chat import ChatCompletion, ChatCompletionChunk
from providers.stream_helpers import parse_chunks

from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import ProviderSpec

_STEPFUN_SPEC = ProviderSpec(
    name="stepfun",
    keywords=("stepfun", "step"),
    env_key="STEPFUN_API_KEY",
    request_apis=("chat_completions", "responses"),
    display_name="Step Fun",
    backend="openai_compat",
    default_api_base="https://api.stepfun.com/v1",
    reasoning_as_content=True,
)


def _make_sdk_response(content, reasoning=None, reasoning_content=None) -> ChatCompletion:
    return ChatCompletion.model_validate({
        "id": "chatcmpl-stepfun",
        "object": "chat.completion",
        "created": 0,
        "model": "step-3.5-flash",
        "choices": [{
            "index": 0,
            "finish_reason": "stop",
            "message": {
                "role": "assistant",
                "content": content,
                "reasoning": reasoning,
                "reasoning_content": reasoning_content,
            },
        }],
    })


def _make_sdk_chunk(
    reasoning_content=None, reasoning=None, content=None, finish=None,
) -> ChatCompletionChunk:
    return ChatCompletionChunk.model_validate({
        "id": "chatcmpl-stepfun",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "step-3.5-flash",
        "choices": [{
            "index": 0,
            "finish_reason": finish,
            "delta": {
                "content": content,
                "reasoning_content": reasoning_content,
                "reasoning": reasoning,
            },
        }],
    })


def test_parse_stepfun_reasoning_fallback_and_priority() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider(spec=_STEPFUN_SPEC)

    # Dict response: fallback promotes reasoning to content when content is None.
    dict_fallback = provider._parse({
        "choices": [{
            "message": {
                "content": None,
                "reasoning": "Let me think... The answer is 42.",
            },
            "finish_reason": "stop",
        }],
    })
    assert dict_fallback.content == "Let me think... The answer is 42."
    assert dict_fallback.reasoning_content == "Let me think... The answer is 42."

    # Dict response: reasoning fills empty content while reasoning_content keeps precedence.
    dict_priority = provider._parse({
        "choices": [{
            "message": {
                "content": None,
                "reasoning": "informal thinking",
                "reasoning_content": "formal reasoning content",
            },
            "finish_reason": "stop",
        }],
    })
    assert dict_priority.content == "informal thinking"
    assert dict_priority.reasoning_content == "formal reasoning content"

    # SDK response: fallback promotes reasoning to content when content is None.
    sdk_fallback = provider._parse(
        _make_sdk_response(content=None, reasoning="After analysis: result is 4.")
    )
    assert sdk_fallback.content == "After analysis: result is 4."
    assert sdk_fallback.reasoning_content == "After analysis: result is 4."

    # SDK response: reasoning fills empty content while reasoning_content keeps precedence.
    sdk_priority = provider._parse(
        _make_sdk_response(
            content=None,
            reasoning="thinking process",
            reasoning_content="formal reasoning",
        )
    )
    assert sdk_priority.content == "thinking process"
    assert sdk_priority.reasoning_content == "formal reasoning"


def test_parse_non_stepfun_models_keep_reasoning_separate_from_content() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        provider = OpenAICompatProvider()

    # Normal model with explicit content and reasoning_content.
    normal = provider._parse({
        "choices": [{
            "message": {
                "content": "The answer is 42.",
                "reasoning_content": "Let me think step by step...",
            },
            "finish_reason": "stop",
        }],
    })
    assert normal.content == "The answer is 42."
    assert normal.reasoning_content == "Let me think step by step..."

    # Standard model with no reasoning field.
    standard = provider._parse({
        "choices": [{
            "message": {"content": "Hello!"},
            "finish_reason": "stop",
        }],
    })
    assert standard.content == "Hello!"
    assert standard.reasoning_content is None

    # Dict response on non-StepFun spec must not promote reasoning into content.
    dict_non_stepfun = provider._parse({
        "choices": [{
            "message": {
                "content": None,
                "reasoning": "internal thought process that should NOT be shown to user",
            },
            "finish_reason": "stop",
        }],
    })
    assert dict_non_stepfun.content is None
    assert (
        dict_non_stepfun.reasoning_content
        == "internal thought process that should NOT be shown to user"
    )

    # SDK response on non-StepFun spec must not promote reasoning into content.
    sdk_non_stepfun = provider._parse(
        _make_sdk_response(content=None, reasoning="internal monologue")
    )
    assert sdk_non_stepfun.content is None
    assert sdk_non_stepfun.reasoning_content == "internal monologue"


def test_parse_chunks_reasoning_fallback_and_precedence() -> None:
    # Dict chunks: accumulates reasoning delta when reasoning_content is absent.
    dict_fallback = parse_chunks([
        {
            "choices": [{
                "finish_reason": None,
                "delta": {"content": None, "reasoning": "Thinking step 1... "},
            }],
        },
        {
            "choices": [{
                "finish_reason": None,
                "delta": {"content": None, "reasoning": "step 2."},
            }],
        },
        {
            "choices": [{
                "finish_reason": "stop",
                "delta": {"content": "final answer"},
            }],
        },
    ])
    assert dict_fallback.content == "final answer"
    assert dict_fallback.reasoning_content == "Thinking step 1... step 2."

    # Dict chunks: reasoning_content takes precedence over reasoning.
    dict_precedence = parse_chunks([
        {
            "choices": [{
                "finish_reason": None,
                "delta": {
                    "content": None,
                    "reasoning_content": "formal: ",
                    "reasoning": "informal: ",
                },
            }],
        },
        {
            "choices": [{
                "finish_reason": "stop",
                "delta": {"content": "result"},
            }],
        },
    ])
    assert dict_precedence.reasoning_content == "formal: "

    # SDK chunks: accumulates reasoning delta when reasoning_content is absent.
    sdk_fallback = parse_chunks([
        _make_sdk_chunk(reasoning="Thinking... ", content=None, finish=None),
        _make_sdk_chunk(reasoning=None, content="answer", finish="stop"),
    ])
    assert sdk_fallback.content == "answer"
    assert sdk_fallback.reasoning_content == "Thinking... "

    # SDK chunks: reasoning_content takes precedence over reasoning.
    sdk_precedence = parse_chunks([
        _make_sdk_chunk(reasoning_content="formal: ", reasoning="informal: ", content=None),
        _make_sdk_chunk(reasoning_content=None, reasoning=None, content="result", finish="stop"),
    ])
    assert sdk_precedence.reasoning_content == "formal: "


class _AsyncChunkStream:
    def __init__(self, chunks: list[ChatCompletionChunk]) -> None:
        self._chunks = chunks

    async def __aenter__(self) -> "_AsyncChunkStream":
        return self

    async def __aexit__(self, *_args: object) -> None:
        return None

    async def close(self) -> None:
        return None

    def __aiter__(self) -> "_AsyncChunkStream":
        self._iter = iter(self._chunks)
        return self

    async def __anext__(self) -> ChatCompletionChunk:
        try:
            return next(self._iter)
        except StopIteration:
            raise StopAsyncIteration from None


@pytest.mark.asyncio
async def test_chat_stream_stepfun_promotes_reasoning_to_content_when_content_empty() -> None:
    # StepFun: promotes reasoning to content when content is None across chunks.
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_cls:
        mock_client_cls.return_value.chat.completions.create = AsyncMock(
            return_value=_AsyncChunkStream([
                _make_sdk_chunk(content=None, reasoning="The answer is ", finish=None),
                _make_sdk_chunk(content=None, reasoning="42.", finish="stop"),
            ])
        )
        provider = OpenAICompatProvider(api_key="test-key", spec=_STEPFUN_SPEC)
        content_deltas: list[str] = []

        async def _on_content(delta: str) -> None:
            content_deltas.append(delta)

        result = await provider.chat_stream(
            messages=[{"role": "user", "content": "What is the answer?"}],
            on_content_delta=_on_content,
        )

    assert result.content == "The answer is 42."
    assert result.reasoning_content == "The answer is 42."
    assert "".join(content_deltas) == "The answer is 42."

    # StepFun with both reasoning and reasoning_content: content gets reasoning,
    # while reasoning_content keeps precedence.
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_cls:
        mock_client_cls.return_value.chat.completions.create = AsyncMock(
            return_value=_AsyncChunkStream([
                _make_sdk_chunk(
                    content=None,
                    reasoning="informal answer",
                    reasoning_content="formal reasoning",
                    finish="stop",
                ),
            ])
        )
        provider = OpenAICompatProvider(api_key="test-key", spec=_STEPFUN_SPEC)
        result = await provider.chat_stream(messages=[{"role": "user", "content": "hi"}])

    assert result.content == "informal answer"
    assert result.reasoning_content == "formal reasoning"

    # StepFun with explicit content keeps content and does not overwrite with reasoning.
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_cls:
        mock_client_cls.return_value.chat.completions.create = AsyncMock(
            return_value=_AsyncChunkStream([
                _make_sdk_chunk(content=None, reasoning="thinking...", finish=None),
                _make_sdk_chunk(content="explicit answer", reasoning=None, finish="stop"),
            ])
        )
        provider = OpenAICompatProvider(api_key="test-key", spec=_STEPFUN_SPEC)
        content_deltas = []

        async def _on_explicit_content(delta: str) -> None:
            content_deltas.append(delta)

        result = await provider.chat_stream(
            messages=[{"role": "user", "content": "hi"}],
            on_content_delta=_on_explicit_content,
        )

    assert result.content == "explicit answer"
    assert result.reasoning_content == "thinking..."
    assert content_deltas == ["explicit answer"]

    # Non-StepFun control: content stays None when only reasoning arrives.
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client_cls:
        mock_client_cls.return_value.chat.completions.create = AsyncMock(
            return_value=_AsyncChunkStream([
                _make_sdk_chunk(content=None, reasoning="internal monologue", finish="stop"),
            ])
        )
        provider = OpenAICompatProvider(api_key="test-key")
        content_deltas = []

        async def _on_control_content(delta: str) -> None:
            content_deltas.append(delta)

        result = await provider.chat_stream(
            messages=[{"role": "user", "content": "hi"}],
            on_content_delta=_on_control_content,
        )

    assert result.content is None
    assert result.reasoning_content == "internal monologue"
    assert content_deltas == []
