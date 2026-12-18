import asyncio
from unittest.mock import AsyncMock

import pytest

from nanobot.channels.qq import streaming
from nanobot.channels.qq.streaming import ReplyStream, UnconfirmedDeliveryError

OK = (200, {"id": "bubble"})


def reply(post, age=0):
    return ReplyStream("request", 7, asyncio.get_running_loop().time() - age, post)


async def test_coalesced_frames_are_cumulative_and_finish_with_canonical_text():
    post = AsyncMock(return_value=OK)
    stream = reply(post)
    await stream.append(" Hello ")
    await stream.append("there")
    assert post.await_count == 1
    assert await stream.finish("Hello there!") == ""
    first, last = [call.args[0] for call in post.await_args_list]
    assert first == {
        "input_mode": "replace", "input_state": 1, "content_type": "markdown",
        "content_raw": "Hello", "msg_id": "request", "event_id": "request",
        "msg_seq": 7, "index": 0,
    }
    assert last == {**first, "content_raw": "Hello there!", "input_state": 10,
                    "stream_msg_id": "bubble", "index": 1}


@pytest.mark.parametrize("response", [TimeoutError(), (500, {}), (200, {}), (200, {"id": " "}), (408, {})])
async def test_ambiguous_first_post_is_never_replayed(response):
    post = AsyncMock(side_effect=[response])
    stream = reply(post)
    await stream.append("hello")
    await stream.append(" again")
    with pytest.raises(UnconfirmedDeliveryError):
        await stream.finish("hello again")
    post.assert_awaited_once()


async def test_throttled_text_reaches_qq_even_when_provider_pauses(monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0.02)
    post = AsyncMock(return_value=OK)
    stream = reply(post)
    await stream.append("A")
    await stream.append("B")
    await stream.append("C")
    async with asyncio.timeout(1):
        while post.await_count < 2:
            await asyncio.sleep(0.01)
    assert [call.args[0]["content_raw"] for call in post.await_args_list] == ["A", "ABC"]
    assert await stream.finish("ABCD") == ""
    assert post.await_count == 3


async def test_only_definite_initial_rejection_or_unopened_stream_allows_fallback():
    post = AsyncMock(return_value=(403, {}))
    for stream in [reply(post), reply(post, age=streaming.OPEN_BEFORE)]:
        await stream.append("a")
        await stream.append("b")
        assert await stream.finish("ab") == "ab"
    post.assert_awaited_once()


@pytest.mark.parametrize("response", [(400, {}), (200, {"id": "other"}), TimeoutError()])
async def test_missing_final_receipt_forbids_replay(response, monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0)
    post = AsyncMock(side_effect=[OK, response])
    stream = reply(post)
    await stream.append("a")
    with pytest.raises(UnconfirmedDeliveryError):
        await stream.finish("ab")
    assert post.await_count == 2


async def test_never_rewrite_accepted_prefix(monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0)
    post = AsyncMock(return_value=OK)
    stream = reply(post)
    await stream.append("accepted")
    with pytest.raises(UnconfirmedDeliveryError):
        await stream.finish("different")
    assert post.await_args.args[0]["content_raw"] == "accepted"


async def test_guard_closes_before_slow_final_and_returns_only_suffix(monkeypatch):
    monkeypatch.setattr(streaming, "SEAL_AT", 0)
    monkeypatch.setattr(streaming, "INTERVAL", 0)
    post = AsyncMock(return_value=OK)
    stream = reply(post)
    await stream.append("a")
    async with asyncio.timeout(1):
        while post.await_count < 2:
            await asyncio.sleep(0)
    assert post.await_args.args[0]["input_state"] == 10
    await stream.append("b")
    assert await stream.finish("abc") == "bc"
    assert post.await_count == 2


async def test_cancelled_post_is_uncertain():
    async def interrupted(frame):
        raise asyncio.CancelledError

    stream = reply(interrupted)
    with pytest.raises(asyncio.CancelledError):
        await stream.append("a")
    with pytest.raises(UnconfirmedDeliveryError):
        await stream.finish("ab")


async def test_bounded_prefix_returns_exact_tail_once(monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0)
    monkeypatch.setattr(streaming, "MAX_CHARS", 4)
    post = AsyncMock(return_value=OK)
    stream = reply(post)
    await stream.append("a")
    await stream.append("bcdef")
    assert await stream.finish("abcdef") == "ef"
    frames = [call.args[0] for call in post.await_args_list]
    assert [frame["content_raw"] for frame in frames] == ["a", "abcd", "abcd"]
    assert [frame["index"] for frame in frames] == [0, 1, 2]


async def test_seal_racing_final_sends_one_closing_frame(monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0)
    post = AsyncMock(return_value=OK)
    stream = reply(post)
    await stream.append("a")
    _, tail = await asyncio.gather(stream.seal(), stream.finish("abc"))
    assert stream.visible + tail == "abc"
    assert post.await_count == 2
