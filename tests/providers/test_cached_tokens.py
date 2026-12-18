from __future__ import annotations

from openai.types.chat import ChatCompletion, ChatCompletionChunk
from providers.stream_helpers import parse_chunks

from nanobot.providers.openai_compat_provider import OpenAICompatProvider


class FakeUsage:
    """Attribute-based fixture for the Anthropic response tests."""
    def __init__(self, **kwargs):
        for k, v in kwargs.items():
            setattr(self, k, v)


def _provider() -> OpenAICompatProvider:
    return OpenAICompatProvider(api_key="test-key")


_DICT_CHOICE = {"message": {"content": "Hello"}}


def _sdk_response(usage) -> ChatCompletion:
    return ChatCompletion.model_validate({
        "id": "chatcmpl-usage",
        "object": "chat.completion",
        "created": 0,
        "model": "test-model",
        "choices": [{
            "index": 0,
            "finish_reason": "stop",
            "message": {"role": "assistant", "content": "Hello"},
        }],
        "usage": usage,
    })


def test_extract_usage_cached_tokens_dict_and_sdk():
    p = _provider()

    # Missing usage returns None
    assert p._parse({"choices": [_DICT_CHOICE]}).usage is None

    # OpenAI cached tokens (dict)
    res = p._parse({
        "choices": [_DICT_CHOICE],
        "usage": {
            "prompt_tokens": 2000, "completion_tokens": 300, "total_tokens": 2300,
            "prompt_tokens_details": {"cached_tokens": 1200},
        },
    })
    assert res.usage is not None
    assert res.usage.cache_read_tokens == 1200
    assert res.usage.input_tokens == 2000

    # DeepSeek cached tokens (dict & SDK)
    for response in (
        {
            "choices": [_DICT_CHOICE],
            "usage": {
                "prompt_tokens": 1500, "completion_tokens": 200, "total_tokens": 1700,
                "prompt_cache_hit_tokens": 1200, "prompt_cache_miss_tokens": 300,
            },
        },
        _sdk_response({
            "prompt_tokens": 1500, "completion_tokens": 200, "total_tokens": 1700,
            "prompt_cache_hit_tokens": 1200,
        }),
    ):
        res = p._parse(response)
        assert res.usage is not None
        assert res.usage.cache_read_tokens == 1200

    # No cached tokens (dict)
    res = p._parse({
        "choices": [_DICT_CHOICE],
        "usage": {"prompt_tokens": 1000, "completion_tokens": 200, "total_tokens": 1200},
    })
    assert res.usage is not None
    assert res.usage.cache_read_tokens is None
    assert res.usage.cache_write_tokens is None

    # Zero cached tokens (dict) and OpenAI cached tokens (SDK)
    res = p._parse({
        "choices": [_DICT_CHOICE],
        "usage": {
            "prompt_tokens": 2000, "completion_tokens": 300, "total_tokens": 2300,
            "prompt_tokens_details": {"cached_tokens": 0, "cache_write_tokens": 0},
        },
    })
    assert res.usage is not None
    assert res.usage.cache_read_tokens == 0
    assert res.usage.cache_write_tokens == 0

    for cache_read, cache_write in ((1200, None), (0, 0)):
        res = p._parse(_sdk_response({
            "prompt_tokens": 2000, "completion_tokens": 300, "total_tokens": 2300,
            "prompt_tokens_details": {"cached_tokens": cache_read, "cache_write_tokens": cache_write},
        }))
        assert res.usage is not None
        assert res.usage.cache_read_tokens == cache_read
        assert res.usage.cache_write_tokens == cache_write

    # Preserves reported total and cache_write (dict & SDK)
    reported_usage = {
        "prompt_tokens": 15, "completion_tokens": 18, "total_tokens": 175,
        "prompt_tokens_details": {"cached_tokens": 0, "cache_write_tokens": 7},
    }
    for response in ({"choices": [_DICT_CHOICE], "usage": reported_usage}, _sdk_response(reported_usage)):
        res = p._parse(response)
        assert res.usage is not None
        assert res.usage.total_tokens == 175
        assert res.usage.reported_tokens == 175
        assert res.usage.cache_read_tokens == 0
        assert res.usage.cache_write_tokens == 7

    # StepFun top-level cached_tokens (dict & SDK)
    stepfun_usage = {
        "prompt_tokens": 591, "completion_tokens": 120, "total_tokens": 711, "cached_tokens": 512,
    }
    for response in ({"choices": [_DICT_CHOICE], "usage": stepfun_usage}, _sdk_response(stepfun_usage)):
        res = p._parse(response)
        assert res.usage is not None
        assert res.usage.cache_read_tokens == 512

    # Priority: nested prompt_tokens_details wins over top-level cached_tokens
    res = p._parse({
        "choices": [_DICT_CHOICE],
        "usage": {
            "prompt_tokens": 2000, "completion_tokens": 300, "total_tokens": 2300,
            "prompt_tokens_details": {"cached_tokens": 100},
            "cached_tokens": 500,
        },
    })
    assert res.usage is not None
    assert res.usage.cache_read_tokens == 100


def test_parse_chunks_preserves_usage_only_chunk() -> None:
    for as_sdk in (False, True):
        for prompt, cached in ((15, 0), (0, 34560)):
            chunks = [
                {"choices": [{"index": 0, "delta": {"content": "Hello"}, "finish_reason": "stop"}]},
                {
                    "choices": [],
                    "usage": {
                        "prompt_tokens": prompt,
                        "completion_tokens": 18,
                        "total_tokens": 175,
                        "prompt_tokens_details": {"cached_tokens": cached, "cache_write_tokens": 0},
                    },
                },
            ]
            if as_sdk:
                chunks = [ChatCompletionChunk.model_validate({
                    "id": "chatcmpl-usage",
                    "object": "chat.completion.chunk",
                    "created": 0,
                    "model": "test-model",
                    **chunk,
                }) for chunk in chunks]

            result = parse_chunks(chunks)

            assert result.content == "Hello"
            assert result.finish_reason == "stop"
            assert result.usage is not None
            assert result.usage.input_tokens == prompt
            assert result.usage.output_tokens == 18
            assert result.usage.total_tokens == 175
            assert result.usage.reported_tokens == 175
            assert result.usage.cache_read_tokens == (cached if cached <= prompt else None)
            assert result.usage.cache_write_tokens == (0 if cached <= prompt else None)


def test_anthropic_cache_usage_extraction():
    from nanobot.providers.anthropic_provider import AnthropicProvider

    content_block = FakeUsage(type="text", text="hello")

    # Adds native cache read/write fields into logical input_tokens and total_tokens
    with_cache = AnthropicProvider._parse_response(FakeUsage(
        id="msg_1", type="message", stop_reason="end_turn", content=[content_block],
        usage=FakeUsage(
            input_tokens=800, output_tokens=200,
            cache_creation_input_tokens=300, cache_read_input_tokens=1200,
        ),
    ))
    assert with_cache.usage is not None
    assert with_cache.usage.cache_read_tokens == 1200
    assert with_cache.usage.cache_write_tokens == 300
    assert with_cache.usage.input_tokens == 2300
    assert with_cache.usage.total_tokens == 2500

    # Without cache fields, cache counters stay None
    no_cache = AnthropicProvider._parse_response(FakeUsage(
        id="msg_1", type="message", stop_reason="end_turn", content=[content_block],
        usage=FakeUsage(input_tokens=800, output_tokens=200),
    ))
    assert no_cache.usage is not None
    assert no_cache.usage.input_tokens == 800
    assert no_cache.usage.cache_read_tokens is None
    assert no_cache.usage.cache_write_tokens is None
