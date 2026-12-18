import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import StreamDeltaEvent, StreamedResponseEvent, StreamEndEvent
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeEventContext, TurnCompleted
from nanobot.channels.manager import ChannelManager
from nanobot.channels.qq import streaming
from nanobot.channels.qq.runtime import QQ_AVAILABLE, QQChannel, QQConfig
from nanobot.config.schema import Config

pytestmark = pytest.mark.skipif(not QQ_AVAILABLE, reason="requires qq-botpy")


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


def envelope(msg, event, content=None):
    return OutboundMessage(channel="qq", chat_id=msg.chat_id, metadata=msg.metadata,
                           event=event, content=event.content if content is None else content)


async def dispatch(channel, message, tmp_path):
    for part in await channel.prepare_reply(message, workspace=tmp_path, media_dir=tmp_path):
        await ChannelManager._send_once(channel, part)


async def test_streaming_default_and_opt_out(channel):
    assert QQChannel.default_config()["streaming"] is True
    assert (await inbound(channel)).metadata["_wants_stream"] is True
    channel.config.streaming = False
    assert "_wants_stream" not in (await inbound(channel, "disabled")).metadata


@pytest.mark.parametrize("request_args", [
    pytest.param({"group": True}, id="group"),
    pytest.param({"guild_dm": True}, id="guild-dm"),
    pytest.param({"text": "/help"}, id="command"),
    pytest.param({"attachments": [object()]}, id="attachment"),
    pytest.param(None, id="unsupported-sdk"),
])
async def test_non_streaming_destination_gets_one_complete_reply(channel, tmp_path, request_args):
    api = channel._client.api
    if request_args is None:
        api._http = None
        request_args = {}
    channel._handle_attachments = AsyncMock(return_value=([], [], []))
    msg = await inbound(channel, **request_args)
    assert msg.metadata["_wants_stream"] is True
    await dispatch(channel, envelope(msg, StreamDeltaEvent("Hel", "s")), tmp_path)
    await dispatch(channel, envelope(msg, StreamEndEvent(stream_id="s")), tmp_path)
    await dispatch(channel, envelope(msg, StreamedResponseEvent(), "Hello"), tmp_path)
    channel._http.post.assert_not_called()
    send = api.post_group_message if request_args.get("group") else api.post_c2c_message
    send.assert_awaited_once()
    assert send.await_args.kwargs["content"] == "Hello"


async def test_direct_stream_and_canonical_final_once(channel, tmp_path):
    msg = await inbound(channel)
    for event in [StreamDeltaEvent("A", "s"), StreamEndEvent(resuming=True, merge_next=True, stream_id="s"),
                  StreamDeltaEvent("B", "s"), StreamEndEvent(stream_id="s")]:
        await dispatch(channel, envelope(msg, event), tmp_path)
    final = envelope(msg, StreamedResponseEvent(), "ABC")
    await dispatch(channel, final, tmp_path)
    await dispatch(channel, final, tmp_path)
    calls = channel._http.post.call_args_list
    assert all(call.kwargs["headers"] == {"Authorization": "QQBot test"} for call in calls)
    assert all(call.args[0] == "https://sandbox.api.sgroup.qq.com/v2/users/user/stream_messages" for call in calls)
    assert all(call.kwargs["allow_redirects"] is False for call in calls)
    frames = [call.kwargs["json"] for call in calls]
    assert [f["content_raw"] for f in frames] == ["A", "AB", "ABC"]
    assert [f["input_state"] for f in frames] == [1, 1, 10]
    assert len({f["msg_seq"] for f in frames}) == 1
    channel._client.api.post_c2c_message.assert_not_awaited()
    assert not channel._streams


async def test_tool_boundary_includes_throttled_and_coalesced_text(channel, tmp_path, monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0.05)
    msg = await inbound(channel)
    for event in [StreamDeltaEvent("Let", "s"), StreamDeltaEvent(" me", "s"),
                  StreamEndEvent(content=" check", stream_id="s", resuming=True)]:
        await dispatch(channel, envelope(msg, event), tmp_path)
    last = channel._http.post.call_args.kwargs["json"]
    assert last["input_state"] == 10
    assert last["content_raw"] == "Let me check"


async def test_session_refresh_failure_before_first_post_allows_one_ordinary_reply(channel, tmp_path):
    api = channel._client.api
    api._http.check_session.side_effect = TimeoutError()
    msg = await inbound(channel)
    await dispatch(channel, envelope(msg, StreamDeltaEvent("A", "s")), tmp_path)
    await dispatch(channel, envelope(msg, StreamedResponseEvent(), "Answer"), tmp_path)
    channel._http.post.assert_not_called()
    api.post_c2c_message.assert_awaited_once()
    assert api.post_c2c_message.await_args.kwargs["content"] == "Answer"


async def test_tool_boundary_and_concurrent_turns(channel, tmp_path):
    one, two = await inbound(channel, "one"), await inbound(channel, "two")
    await dispatch(channel, envelope(one, StreamDeltaEvent("checking", "stage")), tmp_path)
    await dispatch(channel, envelope(one, StreamEndEvent(stream_id="stage", resuming=True)), tmp_path)
    await dispatch(channel, envelope(two, StreamDeltaEvent("B", "second")), tmp_path)
    await dispatch(channel, envelope(one, StreamDeltaEvent("A", "first")), tmp_path)
    await dispatch(channel, envelope(one, StreamedResponseEvent(), "Answer"), tmp_path)
    await dispatch(channel, envelope(two, StreamedResponseEvent(), "Body"), tmp_path)
    frames = [c.kwargs["json"] for c in channel._http.post.call_args_list]
    assert [(f["msg_id"], f["content_raw"]) for f in frames if f["input_state"] == 10] == [
        ("one", "checking"), ("one", "Answer"), ("two", "Body"),
    ]
    assert len({f["msg_seq"] for f in frames}) == 3
    assert not channel._streams


@pytest.mark.parametrize("status", [403, 500, 200])
async def test_manager_never_retries_uncertain_frames_or_repeats_final(channel, tmp_path, status):
    manager = ChannelManager(Config(), channel.bus, config_path=tmp_path / "config.json")
    msg = await inbound(channel)
    api = channel._client.api
    post = channel._http.post
    post.return_value.__aenter__.return_value = SimpleNamespace(status=status, json=AsyncMock(return_value={}))
    await manager._send_with_retry(channel, envelope(msg, StreamDeltaEvent("A", "s")))
    final = envelope(msg, StreamedResponseEvent(), "Answer")
    parts = await channel.prepare_reply(final, workspace=tmp_path, media_dir=tmp_path)
    for part in parts:
        await manager._send_with_retry(channel, part)
        await manager._send_with_retry(channel, part)
    post.assert_called_once()
    if status == 403:
        api.post_c2c_message.assert_awaited_once()
        assert api.post_c2c_message.await_args.kwargs["content"] == "Answer"
    else:
        api.post_c2c_message.assert_not_awaited()


async def test_cancel_closes_only_visible_prefix_in_fifo_order(channel, tmp_path, monkeypatch):
    monkeypatch.setattr(streaming, "INTERVAL", 0.1)
    msg = await inbound(channel)
    await dispatch(channel, envelope(msg, StreamDeltaEvent("Hello", "s")), tmp_path)
    await channel.bus.publish_event(StreamDeltaEvent(" world", "s"), channel="qq", chat_id="user", metadata=msg.metadata)
    ctx = RuntimeEventContext("qq", "user", "test", metadata=msg.metadata)
    await channel._turn_completed(TurnCompleted(ctx, outcome="cancelled"))
    assert channel.bus.outbound_size == 2
    await dispatch(channel, await channel.bus.consume_outbound(), tmp_path)
    await ChannelManager._send_once(channel, await channel.bus.consume_outbound())
    assert not channel._streams
    assert not channel._reply_images
    await dispatch(channel, envelope(msg, StreamedResponseEvent(), "late answer"), tmp_path)
    frames = [c.kwargs["json"] for c in channel._http.post.call_args_list]
    assert [(f["input_state"], f["content_raw"]) for f in frames] == [(1, "Hello"), (10, "Hello")]
    channel._client.api.post_c2c_message.assert_not_awaited()


async def test_ordinary_delivery_of_tail_and_media(channel, tmp_path, monkeypatch):
    monkeypatch.setattr(streaming, "MAX_CHARS", 5)
    msg = await inbound(channel)
    image = tmp_path / "file.png"
    image.write_bytes(b"image")
    channel._send_media = AsyncMock(return_value=True)
    answer = "Hello world ![plot](file.png)"
    await dispatch(channel, envelope(msg, StreamDeltaEvent(answer, "s")), tmp_path)
    await dispatch(channel, envelope(msg, StreamEndEvent(stream_id="s")), tmp_path)
    await dispatch(channel, envelope(msg, StreamedResponseEvent(), answer), tmp_path)
    assert channel._http.post.call_args.kwargs["json"]["content_raw"] == "Hello"
    channel._send_media.assert_awaited_once()
    assert channel._send_media.await_args.kwargs["media_ref"] == str(image)
    assert channel._client.api.post_c2c_message.await_args.kwargs["content"] == "world"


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
    provider = MagicMock(chat_stream_with_retry=generate)
    provider.get_default_model.return_value = "test-model"
    loop = make_agent_loop(bus=bus, provider=provider, workspace=tmp_path, model="test-model")
    loop.tools.get_definitions = MagicMock(return_value=[])
    unsubscribe = bus.subscribe(channel._turn_completed, TurnCompleted)
    dispatcher = asyncio.create_task(manager._dispatch_outbound())
    try:
        await run_session(loop, await inbound(channel, group=group))
        async with asyncio.timeout(3):
            while manager.has_pending_delivery:
                await asyncio.sleep(0.01)
    finally:
        unsubscribe()
        dispatcher.cancel()
        await asyncio.gather(dispatcher, return_exceptions=True)
    frames = [c.kwargs["json"] for c in channel._http.post.call_args_list]
    if group:
        assert not frames
        channel._client.api.post_group_message.assert_awaited_once()
        assert channel._client.api.post_group_message.await_args.kwargs["content"] == "Hello"
    else:
        assert [f["content_raw"] for f in frames if f["input_state"] == 10] == ["Hello"]
    channel._client.api.post_c2c_message.assert_not_awaited()
    assert not channel._streams
