from __future__ import annotations

import pytest
from openai.types.chat import ChatCompletion, ChatCompletionChunk
from providers.stream_helpers import parse_chunks

from nanobot.providers.base import LLMUsage
from nanobot.providers.openai_compat_provider import OpenAICompatProvider


class FakeUsage:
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

    assert p._parse({"choices": [_DICT_CHOICE]}).usage is None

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

    res = p._parse({
        "choices": [_DICT_CHOICE],
        "usage": {"prompt_tokens": 1000, "completion_tokens": 200, "total_tokens": 1200},
    })
    assert res.usage is not None
    assert res.usage.cache_read_tokens is None
    assert res.usage.cache_write_tokens is None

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

    stepfun_usage = {
        "prompt_tokens": 591, "completion_tokens": 120, "total_tokens": 711, "cached_tokens": 512,
    }
    for response in ({"choices": [_DICT_CHOICE], "usage": stepfun_usage}, _sdk_response(stepfun_usage)):
        res = p._parse(response)
        assert res.usage is not None
        assert res.usage.cache_read_tokens == 512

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

    no_cache = AnthropicProvider._parse_response(FakeUsage(
        id="msg_1", type="message", stop_reason="end_turn", content=[content_block],
        usage=FakeUsage(input_tokens=800, output_tokens=200),
    ))
    assert no_cache.usage is not None
    assert no_cache.usage.input_tokens == 800
    assert no_cache.usage.cache_read_tokens is None
    assert no_cache.usage.cache_write_tokens is None


# --- LLMUsage contract ---


def test_reported_usage_derives_total_and_preserves_unreported_cache() -> None:
    usage = LLMUsage.reported(input_tokens=12, output_tokens=3)

    assert usage.total_tokens == 15
    assert usage.cache_read_tokens is None
    assert usage.cache_write_tokens is None
    assert usage.source == "reported"


def test_reported_usage_preserves_explicit_total_across_contract_operations() -> None:
    usage = LLMUsage.reported(input_tokens=15, output_tokens=18, total_tokens=175)

    assert usage.total_tokens == 175
    assert usage.reported_tokens == 175
    assert usage.estimated_tokens == 0
    assert LLMUsage.from_dict(usage.to_dict()) == usage
    assert usage.with_timing(generation_ms=25, ttft_ms=5).total_tokens == 175

    combined = usage + LLMUsage.estimated(input_tokens=2, output_tokens=1)
    assert combined.total_tokens == 178
    assert combined.reported_tokens == 175
    assert combined.estimated_tokens == 3


def test_reported_usage_normalizes_missing_or_underreported_total() -> None:
    missing = LLMUsage.reported(input_tokens=15, output_tokens=18)
    underreported = LLMUsage.reported(
        input_tokens=15,
        output_tokens=18,
        total_tokens=12,
    )

    assert missing.total_tokens == 33
    assert underreported.total_tokens == 33
    assert underreported.reported_tokens == 33


def test_reported_usage_preserves_explicit_zero_cache() -> None:
    usage = LLMUsage.reported(
        input_tokens=12,
        output_tokens=3,
        cache_read_tokens=0,
        cache_write_tokens=0,
    )

    assert usage.cache_read_tokens == 0
    assert usage.cache_write_tokens == 0


def test_usage_rejects_inconsistent_token_partitions_and_cache_totals() -> None:
    with pytest.raises(ValueError, match="must equal"):
        LLMUsage(input_tokens=10, output_tokens=2, total_tokens=12, reported_tokens=11)

    with pytest.raises(ValueError, match="at least"):
        LLMUsage(input_tokens=10, output_tokens=2, total_tokens=11, reported_tokens=11)

    with pytest.raises(ValueError, match="cache token counts"):
        LLMUsage.reported(input_tokens=10, output_tokens=2, cache_read_tokens=11)


def test_usage_serialization_is_strict_and_rejects_legacy_or_tampered_data() -> None:
    usage = LLMUsage.estimated(input_tokens=10, output_tokens=2)
    serialized = usage.to_dict()

    assert LLMUsage.from_dict(serialized) == usage
    assert LLMUsage.from_dict({"prompt_tokens": 10, "completion_tokens": 2}) is None
    assert LLMUsage.from_dict({**serialized, "total_tokens": 99}) is None
    assert LLMUsage.from_dict({**serialized, "source": "reported"}) is None
    assert LLMUsage.from_dict({**serialized, "legacy_alias": 12}) is None


def test_usage_aggregation_keeps_reported_estimated_split_and_unknown_cache() -> None:
    reported = LLMUsage.reported(
        input_tokens=10,
        output_tokens=2,
        total_tokens=20,
        cache_read_tokens=4,
    )
    estimated = LLMUsage.estimated(input_tokens=5, output_tokens=1)

    combined = reported + estimated

    assert combined.input_tokens == 15
    assert combined.output_tokens == 3
    assert combined.total_tokens == 26
    assert combined.reported_tokens == 20
    assert combined.estimated_tokens == 6
    assert combined.source == "mixed"
    assert combined.cache_read_tokens is None
    assert combined.context_tokens == 5
    assert combined.request_count == 2


def test_usage_projects_compact_turn_observability_shape() -> None:
    usage = LLMUsage.reported(
        input_tokens=12,
        output_tokens=3,
        total_tokens=20,
        cache_read_tokens=4,
    ).with_timing(generation_ms=250, ttft_ms=50) + LLMUsage.estimated(
        input_tokens=18,
        output_tokens=2,
    ).with_timing(generation_ms=100, ttft_ms=None)

    assert usage.to_turn_dict() == {
        "prompt_tokens": 30,
        "completion_tokens": 5,
        "total_tokens": 40,
        "context_tokens": 18,
        "request_count": 2,
        "estimated_tokens": 20,
        "generation_ms": 350,
        "measured_completion_tokens": 5,
        "ttft_ms": 50,
        "timed_requests": 1,
    }


def test_empty_request_counts_without_replacing_last_context() -> None:
    usage = LLMUsage.reported(input_tokens=12, output_tokens=3) + LLMUsage.empty_request()

    assert usage.total_tokens == 15
    assert usage.context_tokens == 12
    assert usage.request_count == 2
