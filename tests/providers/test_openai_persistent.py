"""Lifecycle checks against the real SDK and an in-memory Responses transport."""

import asyncio
from contextlib import asynccontextmanager

import httpx
import pytest
from openai import AsyncOpenAI

from nanobot.providers import openai_persistent as persistent
from nanobot.providers.fallback_provider import FallbackProvider
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import find_by_name

CREATE = ("POST", "/v1/responses")
POLL = ("GET", "/v1/responses/resp_1")
CANCEL = ("POST", "/v1/responses/resp_1/cancel")


@pytest.fixture(autouse=True)
def fast_poll(monkeypatch):
    monkeypatch.setattr(persistent, "_POLL_S", 0)


def reply(status, **fields):
    return httpx.Response(200, json={"id": "resp_1", "status": status, **fields})


@asynccontextmanager
async def invoke(handler):
    requests = []

    async def dispatch(request):
        call = (request.method, request.url.path)
        requests.append(call)
        return await handler(call)

    async with AsyncOpenAI(api_key="fixture", base_url="https://api.openai.com/v1",
                           http_client=httpx.AsyncClient(transport=httpx.MockTransport(dispatch))) as client:
        provider = OpenAICompatProvider(
            spec=find_by_name("openai"), default_model="gpt-6.3-astra",
            extra_body={"reasoning": {"experimental": {"persistent": {"deadline": "24h"}}},
                        "background": True, "store": True},
        )
        provider._client = client

        async def chat():
            return await provider.chat_stream_with_retry([{"role": "user", "content": "test"}])

        yield chat, requests


@pytest.mark.parametrize(("responses", "expected", "message"), [
    ([httpx.Response(503, json={"error": {"message": "service unavailable"}})], [CREATE], "HTTP 503"),
    ([reply("queued", id=None)], [CREATE], "missing or invalid response id"),
    ([reply("queued"), reply("in_progress"), reply("incomplete", incomplete_details={"reason": "max_output_tokens"},
      output=[{"type": "function_call", "name": "no", "arguments": "{}"}])], [CREATE, POLL, POLL], "max_output_tokens"),
    ([reply("failed", error={"code": "server_error", "message": "insufficient_quota"})], [CREATE], "failed"),
    ([reply("cancelled")], [CREATE], "cancelled"),
    ([reply("queued"), reply("completed", id="another"), reply("cancelled")], [CREATE, POLL, CANCEL], "invalid poll"),
    ([reply("unknown"), reply("cancelled")], [CREATE, CANCEL], "invalid poll"),
    ([reply("queued"), httpx.Response(500), httpx.Response(503)], [CREATE, POLL, CANCEL], "Cancellation was not confirmed"),
])
async def test_errors_never_return_partial_tools_or_submit_again(responses, expected, message):
    sequence = iter(responses)

    async def handler(call):
        return next(sequence)

    async with invoke(handler) as (chat, requests):
        result = await chat()
    assert requests == expected
    assert result.finish_reason == "error" and result.error_should_retry is False
    assert not FallbackProvider._should_fallback(result)
    assert not result.tool_calls and result.provider_state is None
    assert message in result.content


@pytest.mark.parametrize("stage", [CREATE, POLL])
async def test_user_cancel_waits_for_ack_and_remote_cleanup(stage):
    started, release_ack = asyncio.Event(), asyncio.Event()
    cancelling, release_cancel = asyncio.Event(), asyncio.Event()

    async def handler(call):
        if call == stage:
            started.set()
            await release_ack.wait()  # In the POLL case the read is interrupted.
        if call == CANCEL:
            cancelling.set()
            await release_cancel.wait()
            return reply("cancelled")
        return reply("queued")

    async with invoke(handler) as (chat, requests):
        async with asyncio.timeout(3):
            task = asyncio.create_task(chat())
            await started.wait()
            task.cancel()
            if stage == CREATE:
                await asyncio.sleep(0)
                release_ack.set()
            await cancelling.wait()
            task.cancel()  # A second stop must not strand the cancel request.
            await asyncio.sleep(0)
            assert not task.done()
            release_cancel.set()
            with pytest.raises(asyncio.CancelledError):
                await task
    assert requests == ([CREATE, CANCEL] if stage == CREATE else [CREATE, POLL, CANCEL])


async def test_deadline_interrupts_retrieve_and_attempts_bounded_cancel(monkeypatch):
    monkeypatch.setattr(persistent, "_DEADLINE_S", 0.1)
    monkeypatch.setattr(persistent, "_CANCEL_S", 0.02)

    async def handler(call):
        if call != CREATE:
            await asyncio.Event().wait()  # Hung poll and hung cancel.
        return reply("queued")

    async with invoke(handler) as (chat, requests):
        result = await asyncio.wait_for(chat(), 3)
    assert requests == [CREATE, POLL, CANCEL]
    assert result.error_should_retry is False and "poll timed out" in result.content
    assert "Cancellation was not confirmed" in result.content


async def test_unacknowledged_submission_is_bounded_and_never_repeated(monkeypatch):
    monkeypatch.setattr(persistent, "_ACK_S", 0.02)

    async def handler(call):
        await asyncio.Event().wait()

    async with invoke(handler) as (chat, requests):
        result = await asyncio.wait_for(chat(), 3)
    assert requests == [CREATE]
    assert result.error_should_retry is False and "create timed out" in result.content
    assert "Cancellation was not confirmed" in result.content
