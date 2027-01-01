import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import aiohttp
import pytest

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import StreamDeltaEvent, StreamedResponseEvent, StreamEndEvent
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeEventContext, TurnCompleted
from nanobot.channels.manager import ChannelManager
from nanobot.channels.qq import streaming
from nanobot.channels.qq.runtime import QQ_AVAILABLE, QQChannel, QQConfig
from nanobot.channels.qq.streaming import ReplyStream, UnconfirmedDeliveryError
from nanobot.config.schema import Config

_REQUIRES_BOTPY = pytest.mark.skipif(not QQ_AVAILABLE, reason="requires qq-botpy")


@pytest.fixture
def channel(monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0)
    channel = QQChannel(QQConfig(allow_from=["*"], ack_message=""), MessageBus())
    http = SimpleNamespace(check_session=AsyncMock(), is_sandbox=True, _headers={"Authorization": "QQBot test"})
    api = SimpleNamespace(_http=http, post_c2c_message=AsyncMock(), post_group_message=AsyncMock())
    channel._client = SimpleNamespace(api=api, close=AsyncMock())
    channel._http = MagicMock(close=AsyncMock())
    channel._http.post.return_value.__aenter__.return_value = SimpleNamespace(
        status=200, json=AsyncMock(return_value={"id": "bubble"}),
    )
    return channel


async def inbound(channel, message_id="request", text="hello", *, group=False, guild_dm=False, attachments=None):
    await channel._on_message(SimpleNamespace(
        id=message_id, content=text, group_openid="group",
        author=SimpleNamespace(user_openid="user", member_openid="member"),
        attachments=attachments or [],
    ), is_group=group, guild_dm=guild_dm)
    return await asyncio.wait_for(channel.bus.consume_inbound(), timeout=1)


def frames(channel):
    return [call.kwargs["json"] for call in channel._http.post.call_args_list]


@pytest.fixture
def deliver(channel, tmp_path):
    manager = ChannelManager(Config(), channel.bus, config_path=tmp_path / "config.json")

    async def send(msg, *events):
        for event in events:
            final = isinstance(event, str)
            message = OutboundMessage(channel="qq", chat_id=msg.chat_id, metadata=msg.metadata,
                                      event=StreamedResponseEvent() if final else event,
                                      content=event if final else event.content)
            for part in await channel.prepare_reply(message, workspace=tmp_path, media_dir=tmp_path):
                await manager._send_with_retry(channel, part)
    return send


@_REQUIRES_BOTPY
async def test_streaming_default_and_opt_out(channel):
    assert QQChannel.default_config()["streaming"] is True
    assert (await inbound(channel)).metadata["_wants_stream"] is True
    channel.config.streaming = False
    assert "_wants_stream" not in (await inbound(channel, "disabled")).metadata


@_REQUIRES_BOTPY
@pytest.mark.parametrize("request_args", [
    pytest.param({"guild_dm": True}, id="guild-dm"),
    pytest.param({"text": "/help"}, id="command"),
    pytest.param({"attachments": [object()]}, id="attachment"),
    pytest.param(None, id="unsupported-sdk"),
])
async def test_ordinary_reply_uses_complete_text(channel, deliver, request_args):
    api = channel._client.api
    if request_args is None:
        api._http = None
        request_args = {}
    channel._handle_attachments = AsyncMock(return_value=([], [], []))
    msg = await inbound(channel, **request_args)
    assert msg.metadata["_wants_stream"] is True
    await deliver(msg, StreamDeltaEvent("Hel", "s"), StreamEndEvent(stream_id="s"), "Hello")
    channel._http.post.assert_not_called()
    api.post_c2c_message.assert_awaited_once()
    assert api.post_c2c_message.await_args.kwargs["content"] == "Hello"


@_REQUIRES_BOTPY
async def test_direct_stream_and_canonical_final_once(channel, deliver):
    await deliver(await inbound(channel), StreamDeltaEvent("A", "s"),
                  StreamEndEvent(resuming=True, merge_next=True, stream_id="s"),
                  StreamDeltaEvent("B", "s"), StreamEndEvent(stream_id="s"), "ABC", "ABC")
    for call in channel._http.post.call_args_list:
        assert call.args[0] == "https://sandbox.api.sgroup.qq.com/v2/users/user/stream_messages"
        assert call.kwargs["headers"] == {"Authorization": "QQBot test"}
        assert call.kwargs["allow_redirects"] is False
    assert [(f["input_state"], f["content_raw"]) for f in frames(channel)] == [(1, "A"), (1, "AB"), (10, "ABC")]
    assert len({f["msg_seq"] for f in frames(channel)}) == 1
    channel._client.api.post_c2c_message.assert_not_awaited()
    assert not channel._streams


@_REQUIRES_BOTPY
async def test_tool_boundary_flushes_pending_text_without_mixing_turns(channel, deliver, monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0.05)
    one, two = await inbound(channel, "one"), await inbound(channel, "two")
    await deliver(one, StreamDeltaEvent("Let", "s"), StreamDeltaEvent(" me", "s"),
                  StreamEndEvent(content=" check", stream_id="s", resuming=True))
    await deliver(two, StreamDeltaEvent("B", "second"))
    await deliver(one, StreamDeltaEvent("A", "first"), "Answer")
    await deliver(two, "Body")
    assert [(f["msg_id"], f["content_raw"]) for f in frames(channel) if f["input_state"] == 10] == [
        ("one", "Let me check"), ("one", "Answer"), ("two", "Body"),
    ]
    assert len({f["msg_seq"] for f in frames(channel)}) == 3
    assert not channel._streams


@_REQUIRES_BOTPY
@pytest.mark.parametrize("failure,partial", [
    ("auth", False), ("auth", True), ("connect", False), ("connect", True), ("length", True),
])
async def test_only_unsent_text_and_media_fall_back(channel, deliver, tmp_path, monkeypatch, failure, partial):
    msg = await inbound(channel)
    api = channel._client.api
    image = tmp_path / "plot.png"
    image.touch()
    channel._send_media = AsyncMock(return_value=True)
    answer = "这里是图表 ![plot](plot.png)"
    if failure == "length":
        monkeypatch.setattr(streaming, "MAX_CHARS", 2)
    if partial:
        await deliver(msg, StreamDeltaEvent(answer if failure == "length" else "这里", "s"))
    if failure == "auth":
        api._http.check_session.side_effect = TimeoutError()
    elif failure == "connect":
        channel._http.post.return_value.__aenter__.side_effect = aiohttp.ClientConnectorError(
            MagicMock(), ConnectionRefusedError(),
        )
    if not partial:
        await deliver(msg, StreamDeltaEvent("这里", "s"))
    await deliver(msg, StreamEndEvent(stream_id="s"), answer, answer)
    if failure == "length":
        assert frames(channel)[-1]["content_raw"] == "这里"
    elif failure == "auth":
        assert channel._http.post.call_count == (1 if partial else 0)
    else:
        assert channel._http.post.call_count == (2 if partial else 1)
    api.post_c2c_message.assert_awaited_once()
    assert api.post_c2c_message.await_args.kwargs["content"] == ("是图表" if partial else "这里是图表")
    channel._send_media.assert_awaited_once()
    assert channel._send_media.await_args.kwargs["media_ref"] == str(image)


@_REQUIRES_BOTPY
@pytest.mark.parametrize("status", [403, 500, 200])
async def test_manager_never_retries_uncertain_frames_or_repeats_final(channel, deliver, status):
    post = channel._http.post
    post.return_value.__aenter__.return_value = SimpleNamespace(status=status, json=AsyncMock(return_value={}))
    channel.send = AsyncMock(wraps=channel.send)
    await deliver(await inbound(channel), StreamDeltaEvent("A", "s"), "Answer", "Answer")
    assert channel.send.await_count == 2
    post.assert_called_once()
    regular = channel._client.api.post_c2c_message
    if status == 403:
        regular.assert_awaited_once()
        assert regular.await_args.kwargs["content"] == "Answer"
    else:
        regular.assert_not_awaited()


@_REQUIRES_BOTPY
async def test_cancel_closes_only_visible_prefix_in_fifo_order(channel, deliver, monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0.1)
    msg = await inbound(channel)
    await deliver(msg, StreamDeltaEvent("Hello", "s"))
    await channel.bus.publish_event(StreamDeltaEvent(" world", "s"), channel="qq", chat_id="user", metadata=msg.metadata)
    ctx = RuntimeEventContext("qq", "user", "test", metadata=msg.metadata)
    await channel._turn_completed(TurnCompleted(ctx, outcome="cancelled"))
    assert channel.bus.outbound_size == 2
    for _ in range(2):
        await ChannelManager._send_once(channel, await channel.bus.consume_outbound())
    assert not channel._streams and not channel._reply_images
    await deliver(msg, "late answer")
    assert [(f["input_state"], f["content_raw"]) for f in frames(channel)] == [(1, "Hello"), (10, "Hello")]
    channel._client.api.post_c2c_message.assert_not_awaited()


@_REQUIRES_BOTPY
@pytest.mark.parametrize("group", [False, True])
async def test_agent_to_dispatcher_confirms_one_bubble(channel, tmp_path, group):
    from agent.session_helpers import make_agent_loop, run_session

    from nanobot.providers.base import LLMResponse

    async def generate(*, on_content_delta, **kwargs):
        await on_content_delta("Hel")
        await on_content_delta("lo")
        return LLMResponse(content="Hello", tool_calls=[])

    bus = channel.bus
    manager = ChannelManager(Config(), bus, config_path=tmp_path / "config.json")
    manager.channels["qq"] = channel
    provider = MagicMock(chat_stream_with_retry=generate, aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    loop = make_agent_loop(bus=bus, provider=provider, workspace=tmp_path, model="test-model")
    loop.tools.get_definitions = MagicMock(return_value=[])
    unsubscribe = bus.subscribe(channel._turn_completed, TurnCompleted)
    dispatcher = asyncio.create_task(manager._dispatch_outbound())
    try:
        msg = await inbound(channel, group=group)
        assert msg.metadata["_wants_stream"] is True
        await run_session(loop, msg)
        async with asyncio.timeout(3):
            while manager.has_pending_delivery:
                await asyncio.sleep(0.01)
    finally:
        unsubscribe()
        dispatcher.cancel()
        await asyncio.gather(dispatcher, return_exceptions=True)
        await loop.aclose()
    if group:
        assert not frames(channel)
        channel._client.api.post_group_message.assert_awaited_once()
        assert channel._client.api.post_group_message.await_args.kwargs["content"] == "Hello"
    else:
        assert [f["content_raw"] for f in frames(channel) if f["input_state"] == 10] == ["Hello"]
    channel._client.api.post_c2c_message.assert_not_awaited()
    assert not channel._streams


_STREAM_OK = (200, {"id": "bubble"})


def _reply_stream(post, age=0):
    return ReplyStream("request", 7, asyncio.get_running_loop().time() - age, post, "s")


async def test_coalesced_frames_are_cumulative_and_finish_with_canonical_text():
    post = AsyncMock(return_value=_STREAM_OK)
    stream = _reply_stream(post)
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


@pytest.mark.parametrize("responses", [
    [TimeoutError()], [(500, {})], [(200, {})], [(200, {"id": " "})], [(408, {})],
    [_STREAM_OK, (400, {})], [_STREAM_OK, (200, {"id": "other"})], [_STREAM_OK, TimeoutError()],
])
async def test_unconfirmed_first_or_closing_frame_forbids_replay(responses, monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0)
    post = AsyncMock(side_effect=responses)
    stream = _reply_stream(post)
    await stream.append("hello")
    if len(responses) == 1:
        await stream.append(" again")
    with pytest.raises(UnconfirmedDeliveryError):
        await stream.finish("hello again")
    assert post.await_count == len(responses)


async def test_throttled_text_reaches_qq_even_when_provider_pauses(monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0.02)
    post = AsyncMock(return_value=_STREAM_OK)
    stream = _reply_stream(post)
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
    for stream in [_reply_stream(post), _reply_stream(post, age=streaming.OPEN_BEFORE)]:
        await stream.append("a")
        await stream.append("b")
        assert await stream.finish("ab") == "ab"
    post.assert_awaited_once()


async def test_never_rewrite_accepted_prefix(monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0)
    post = AsyncMock(return_value=_STREAM_OK)
    stream = _reply_stream(post)
    await stream.append("accepted")
    with pytest.raises(UnconfirmedDeliveryError):
        await stream.finish("different")
    assert post.await_args.args[0]["content_raw"] == "accepted"


async def test_guard_closes_before_slow_final_and_returns_only_suffix(monkeypatch):
    monkeypatch.setattr(streaming, "SEAL_AT", 0)
    monkeypatch.setattr(streaming, "INTERVAL", 0)
    post = AsyncMock(return_value=_STREAM_OK)
    stream = _reply_stream(post)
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

    stream = _reply_stream(interrupted)
    with pytest.raises(asyncio.CancelledError):
        await stream.append("a")
    with pytest.raises(UnconfirmedDeliveryError):
        await stream.finish("ab")


async def test_bounded_prefix_returns_exact_tail_once(monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0)
    monkeypatch.setattr(streaming, "MAX_CHARS", 4)
    post = AsyncMock(return_value=_STREAM_OK)
    stream = _reply_stream(post)
    await stream.append("a")
    await stream.append("bcdef")
    assert await stream.finish("abcdef") == "ef"
    frames = [call.args[0] for call in post.await_args_list]
    assert [frame["content_raw"] for frame in frames] == ["a", "abcd", "abcd"]
    assert [frame["index"] for frame in frames] == [0, 1, 2]


async def test_seal_racing_final_sends_one_closing_frame(monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0)
    post = AsyncMock(return_value=_STREAM_OK)
    stream = _reply_stream(post)
    await stream.append("a")
    _, tail = await asyncio.gather(stream.finish(), stream.finish("abc"))
    assert stream.visible + tail == "abc"
    assert post.await_count == 2
