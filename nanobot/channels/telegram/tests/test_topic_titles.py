import asyncio
from unittest.mock import AsyncMock

import pytest

from nanobot.channels.telegram.topic_titles import generate_topic_title
from nanobot.providers.base import LLMProvider, LLMResponse


async def test_title_uses_supplied_model_and_only_the_first_message():
    provider = AsyncMock(spec=LLMProvider)
    provider.chat_stream_with_retry.return_value = LLMResponse(
        '<think>private</think>\n“Fix:  upload errors!”\nExtra commentary'
    )
    text = "Why does my upload fail?"
    title = await generate_topic_title(text, 32, provider=provider, model="active")

    assert title == "Fix upload errors"
    provider.chat_stream_with_retry.assert_awaited_once()
    kwargs = provider.chat_stream_with_retry.await_args.kwargs
    assert kwargs["model"] == "active"
    system, user = kwargs["messages"]
    assert system["role"] == "system" and "32" in system["content"]
    assert user == {"role": "user", "content": text}
    assert not kwargs.get("tools")


@pytest.mark.parametrize(("raw", "limit", "expected"), [
    ("Telegram bot setup", 14, "Telegram bot"),
    ("Telegram bot setup", 13, "Telegram bot"),
    ("Telegram bot setup", 12, "Telegram bot"),
    ("「自动生成话题标题。」", 4, "自动生成"),
    ("Bot 话题标题", 6, "Bot 话题"),
    ("Superlongword", 1, "S"),
    ("話" * 129, 128, "話" * 128),
    ("...！？", 48, None),
    ("<think>hidden", 48, None),
])
async def test_title_cleanup_and_word_boundaries(raw, limit, expected):
    provider = AsyncMock(spec=LLMProvider)
    provider.chat_stream_with_retry.return_value = LLMResponse(raw)
    assert await generate_topic_title("message", limit, provider=provider, model="m") == expected


@pytest.mark.parametrize(("text", "limit"), [(" \n ", 48), ("text", 0), ("text", 129)])
async def test_invalid_input_skips_provider(text, limit):
    provider = AsyncMock(spec=LLMProvider)
    assert await generate_topic_title(text, limit, provider=provider, model="m") is None
    provider.chat_stream_with_retry.assert_not_awaited()


async def test_provider_failures_are_not_titles_and_task_cancellation_propagates():
    provider = AsyncMock(spec=LLMProvider)
    provider.chat_stream_with_retry.side_effect = [
        LLMResponse("provider error details", finish_reason="error"),
        TimeoutError(),
        RuntimeError(),
        asyncio.CancelledError(),
    ]
    for _ in range(3):
        assert await generate_topic_title("text", 48, provider=provider, model="m") is None
    with pytest.raises(asyncio.CancelledError):
        await generate_topic_title("text", 48, provider=provider, model="m")
