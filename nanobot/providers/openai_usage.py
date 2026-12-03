"""Normalize OpenAI wire counts without assuming how a gateway accounts for cache hits."""

from nanobot.llm_usage.types import LLMUsage


def openai_usage(
    *, input_tokens: int, output_tokens: int, total_tokens: int | None,
    cache_read_tokens: int | None, cache_write_tokens: int | None,
) -> LLMUsage:
    cache_floor = (cache_read_tokens or 0) + (cache_write_tokens or 0)
    if cache_floor > input_tokens or (input_tokens == 0 and (output_tokens or total_tokens)):
        # The full prompt is unknown. Keep its lower bound until the caller can
        # count the messages and tools; never add cache hits to a full prompt estimate.
        total = max(total_tokens or 0, cache_floor + output_tokens)
        return LLMUsage(
            input_tokens=cache_floor, output_tokens=output_tokens, total_tokens=total,
            cache_read_tokens=cache_read_tokens, cache_write_tokens=cache_write_tokens,
            estimated_tokens=cache_floor, reported_tokens=total - cache_floor,
            context_tokens=None, request_count=1,
        )
    return LLMUsage.reported(
        input_tokens=input_tokens, output_tokens=output_tokens, total_tokens=total_tokens,
        cache_read_tokens=cache_read_tokens, cache_write_tokens=cache_write_tokens,
    )
