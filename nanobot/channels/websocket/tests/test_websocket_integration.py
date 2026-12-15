from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
import websockets

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.channels.manager import ChannelManager
from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.webui.gateway_services import build_gateway_services

from .ws_test_client import WsTestClient, issue_token, issue_token_ok


def _ch(bus: Any, port: int, **kw: Any) -> WebSocketChannel:
    cfg: dict[str, Any] = {
        "enabled": True,
        "allowFrom": ["*"],
        "host": "127.0.0.1",
        "port": port,
        "path": "/",
        "websocketRequiresToken": False,
    }
    cfg.update(kw)
    parsed = WebSocketConfig.model_validate(cfg)
    gateway = build_gateway_services(
        config=parsed,
        bus=bus,
        session_manager=None,
        static_dist_path=None,
        workspace_path=Path.cwd(),
        default_restrict_to_workspace=False,
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
    )
    return WebSocketChannel(cfg, bus, gateway=gateway)


@pytest.fixture()
def bus() -> MagicMock:
    b = MagicMock()
    b.publish_inbound = AsyncMock()
    return b


@pytest.mark.asyncio
async def test_handshake_inbound_payloads_and_ordering(bus: MagicMock) -> None:
    ch = _ch(bus, 29901)
    t = asyncio.create_task(ch.start())
    try:
        # Ready event fields & anonymous client id & unique chat ids
        async with WsTestClient("ws://127.0.0.1:29901/", client_id="c1") as c1:
            r1 = await c1.recv_ready()
            assert r1.event == "ready"
            assert len(r1.chat_id) == 36
            assert r1.client_id == "c1"

            async with WsTestClient("ws://127.0.0.1:29901/", client_id="") as c_anon:
                r_anon = await c_anon.recv_ready()
                assert r_anon.client_id.startswith("anon-")
                assert r_anon.chat_id != r1.chat_id

        # Plain text, JSON content/text/message fields, empty ignored, invalid JSON as plain text, ordering
        async with WsTestClient("ws://127.0.0.1:29901/", client_id="p") as c:
            await c.recv_ready()

            await c.send_text("hello world")
            await asyncio.sleep(0.1)
            inbound = bus.publish_inbound.call_args[0][0]
            assert inbound.content == "hello world"
            assert inbound.sender_id == "p"

            await c.send_json({"content": "structured"})
            await asyncio.sleep(0.1)
            assert bus.publish_inbound.call_args[0][0].content == "structured"

            await c.send_json({"text": "via text"})
            await asyncio.sleep(0.1)
            assert bus.publish_inbound.call_args[0][0].content == "via text"

            await c.send_json({"message": "via message"})
            await asyncio.sleep(0.1)
            assert bus.publish_inbound.call_args[0][0].content == "via message"

            await c.send_text("{broken json")
            await asyncio.sleep(0.1)
            assert bus.publish_inbound.call_args[0][0].content == "{broken json"

            bus.publish_inbound.reset_mock()
            await c.send_text("   ")
            await c.send_json({})
            await asyncio.sleep(0.1)
            bus.publish_inbound.assert_not_awaited()

            bus.publish_inbound.reset_mock()
            for i in range(5):
                await c.send_text(f"msg-{i}")
            await asyncio.sleep(0.2)
            contents = [call[0][0].content for call in bus.publish_inbound.call_args_list]
            assert contents == [f"msg-{i}" for i in range(5)]
    finally:
        await ch.stop()
        await t


@pytest.mark.asyncio
async def test_outbound_messages_tool_hints_media_sessions_and_cleanup(bus: MagicMock) -> None:
    ch = _ch(bus, 29909)
    t = asyncio.create_task(ch.start())
    try:
        # Basic message, tool hints, progress events, media/reply
        async with WsTestClient("ws://127.0.0.1:29909/", client_id="h") as c:
            ready = await c.recv_ready()

            await ch.send(OutboundMessage(channel="websocket", chat_id=ready.chat_id, content="reply"))
            plain = await c.recv_message()
            assert plain.text == "reply"
            assert plain.raw.get("kind") is None

            tool_start = {
                "phase": "start",
                "call_id": "call-weather",
                "name": "weather",
                "arguments": {"action": "get"},
            }
            msg = OutboundMessage(
                channel="websocket",
                chat_id=ready.chat_id,
                content="",
                event=ProgressEvent(tool_hint=True, tool_events=[tool_start]),
            )
            await ChannelManager._send_once(ch, ch.prepare_tool_events(msg))
            hint = await c.recv_message()
            assert hint.raw.get("kind") == "tool_hint"
            assert hint.text == ""
            assert hint.raw["tool_events"] == [tool_start]

            tool_end = {**tool_start, "phase": "end", "result": "sunny"}
            msg_end = OutboundMessage(
                channel="websocket",
                chat_id=ready.chat_id,
                content="",
                event=ProgressEvent(tool_events=[tool_end]),
            )
            await ChannelManager._send_once(ch, ch.prepare_tool_events(msg_end))
            result = await c.recv_message()
            assert result.raw.get("kind") == "progress"
            assert result.text == ""
            assert result.raw["tool_events"] == [tool_end]

            await ch.send(OutboundMessage(
                channel="websocket",
                chat_id=ready.chat_id,
                content="thinking…",
                event=ProgressEvent(content="thinking…"),
            ))
            prog = await c.recv_message()
            assert prog.raw.get("kind") == "progress"

            await ch.send(OutboundMessage(
                channel="websocket",
                chat_id=ready.chat_id,
                content="img",
                media=["/tmp/a.png"],
                reply_to="m1",
            ))
            media_msg = await c.recv_message()
            assert media_msg.text == "img"
            assert media_msg.media == ["/tmp/a.png"]
            assert media_msg.reply_to == "m1"

        # Independent sessions receive isolated messages
        async with WsTestClient("ws://127.0.0.1:29909/", client_id="u1") as c1:
            async with WsTestClient("ws://127.0.0.1:29909/", client_id="u2") as c2:
                r1, r2 = await c1.recv_ready(), await c2.recv_ready()
                await ch.send(OutboundMessage(channel="websocket", chat_id=r1.chat_id, content="for-u1"))
                assert (await c1.recv_message()).text == "for-u1"
                await ch.send(OutboundMessage(channel="websocket", chat_id=r2.chat_id, content="for-u2"))
                assert (await c2.recv_message()).text == "for-u2"

        # Disconnected client cleanup
        async with WsTestClient("ws://127.0.0.1:29909/", client_id="tmp") as c_tmp:
            orphan_chat_id = (await c_tmp.recv_ready()).chat_id
        await asyncio.sleep(0.1)
        await ch.send(OutboundMessage(channel="websocket", chat_id=orphan_chat_id, content="orphan"))
        assert orphan_chat_id not in ch._subs
    finally:
        await ch.stop()
        await t


@pytest.mark.asyncio
async def test_streaming_deltas_interleaved_and_shared_session_projection(bus: MagicMock) -> None:
    ch = _ch(bus, 29911, streaming=True)
    t = asyncio.create_task(ch.start())
    try:
        # Streaming deltas and end
        async with WsTestClient("ws://127.0.0.1:29911/", client_id="s") as c:
            cid = (await c.recv_ready()).chat_id
            for part in ("Hello", " ", "world", "!"):
                await ch.send_delta(cid, part, stream_id="s1")
            await ch.send_delta(cid, "", stream_id="s1", stream_end=True)

            msgs = await c.collect_stream()
            deltas = [m for m in msgs if m.event == "delta"]
            assert "".join(d.text for d in deltas) == "Hello world!"
            assert len([m for m in msgs if m.event == "stream_end"]) == 1

            # Interleaved streams
            await ch.send_delta(cid, "A1", stream_id="sa")
            await ch.send_delta(cid, "B1", stream_id="sb")
            await ch.send_delta(cid, "A2", stream_id="sa")
            await ch.send_delta(cid, "", stream_id="sa", stream_end=True)
            await ch.send_delta(cid, "B2", stream_id="sb")
            await ch.send_delta(cid, "", stream_id="sb", stream_end=True)

            interleaved = await c.recv_n(6)
            sa = "".join(m.text for m in interleaved if m.event == "delta" and m.stream_id == "sa")
            sb = "".join(m.text for m in interleaved if m.event == "delta" and m.stream_id == "sb")
            assert sa == "A1A2"
            assert sb == "B1B2"
    finally:
        await ch.stop()
        await t

    # Same session projects one turn to both attached clients
    ch_shared = _ch(bus, 29925)
    t_shared = asyncio.create_task(ch_shared.start())
    try:
        async with WsTestClient("ws://127.0.0.1:29925/", client_id="terminal-a") as a:
            async with WsTestClient("ws://127.0.0.1:29925/", client_id="terminal-b") as b:
                chat_id = (await a.recv_ready()).chat_id
                await b.recv_ready()
                await b.send_json({"type": "attach", "chat_id": chat_id})
                attached = await b.recv()
                assert attached.event == "attached"
                assert attached.chat_id == chat_id

                await a.send_json({
                    "type": "message",
                    "chat_id": chat_id,
                    "content": "hello from terminal A",
                    "webui": True,
                    "turn_id": "turn-a",
                })

                accepted = await a.recv()
                projected = await b.recv()
                assert accepted.event == "message_accepted"
                assert accepted.raw["turn_id"] == "turn-a"
                assert accepted.raw["starts_turn"] is True
                assert accepted.raw["active_turn_id"] == "turn-a"
                assert projected.raw == {
                    "event": "user_message",
                    "chat_id": chat_id,
                    "text": "hello from terminal A",
                    "starts_turn": True,
                    "turn_id": "turn-a",
                    "input_id": "user:turn-a",
                    "active_turn_id": "turn-a",
                    "started_at": projected.raw["started_at"],
                }

                await ch_shared.send_delta(chat_id, "shared reply", stream_id="stream-a")
                assert (await a.recv_delta()).text == "shared reply"
                assert (await b.recv_delta()).text == "shared reply"
                assert bus.publish_inbound.await_count == 1
    finally:
        await ch_shared.stop()
        await t_shared


@pytest.mark.asyncio
async def test_token_authentication_and_issue_flow(bus: MagicMock) -> None:
    # Static token accepted and rejected
    ch_static = _ch(bus, 29915, token="secret")
    t_static = asyncio.create_task(ch_static.start())
    try:
        async with WsTestClient("ws://127.0.0.1:29915/", client_id="a", token="secret") as c:
            assert (await c.recv_ready()).client_id == "a"

        with pytest.raises(websockets.exceptions.InvalidStatus) as exc:
            async with WsTestClient("ws://127.0.0.1:29915/", client_id="b", token="wrong"):
                pass
        assert exc.value.response.status_code == 401
    finally:
        await ch_static.stop()
        await t_static

    # One-time token issue flow
    ch_issue = _ch(
        bus, 29917, path="/ws",
        tokenIssuePath="/auth/token", tokenIssueSecret="s",
        websocketRequiresToken=True,
    )
    t_issue = asyncio.create_task(ch_issue.start())
    try:
        _, status = await issue_token(port=29917, issue_path="/auth/token")
        assert status == 401

        token = await issue_token_ok(port=29917, issue_path="/auth/token", secret="s")

        with pytest.raises(websockets.exceptions.InvalidStatus) as exc:
            async with WsTestClient("ws://127.0.0.1:29917/ws", client_id="x"):
                pass
        assert exc.value.response.status_code == 401

        async with WsTestClient("ws://127.0.0.1:29917/ws", client_id="ok", token=token) as c:
            assert (await c.recv_ready()).client_id == "ok"

        with pytest.raises(websockets.exceptions.InvalidStatus) as exc:
            async with WsTestClient("ws://127.0.0.1:29917/ws", client_id="r", token=token):
                pass
        assert exc.value.response.status_code == 401
    finally:
        await ch_issue.stop()
        await t_issue


@pytest.mark.asyncio
async def test_path_routing_and_normalization(bus: MagicMock) -> None:
    ch_custom = _ch(bus, 29918, path="/my-chat")
    t_custom = asyncio.create_task(ch_custom.start())
    try:
        async with WsTestClient("ws://127.0.0.1:29918/my-chat", client_id="p") as c:
            assert (await c.recv_ready()).event == "ready"
    finally:
        await ch_custom.stop()
        await t_custom

    ch_ws = _ch(bus, 29920, path="/ws")
    t_ws = asyncio.create_task(ch_ws.start())
    try:
        with pytest.raises(websockets.exceptions.InvalidStatus) as exc:
            async with WsTestClient("ws://127.0.0.1:29920/wrong", client_id="x"):
                pass
        assert exc.value.response.status_code == 404

        async with WsTestClient("ws://127.0.0.1:29920/ws/", client_id="s") as c:
            assert (await c.recv_ready()).event == "ready"
    finally:
        await ch_ws.stop()
        await t_ws


@pytest.mark.asyncio
async def test_large_unicode_and_rapid_fire_throughput(bus: MagicMock) -> None:
    ch = _ch(bus, 29921)
    t = asyncio.create_task(ch.start())
    try:
        async with WsTestClient("ws://127.0.0.1:29921/", client_id="perf") as c:
            ready = await c.recv_ready()

            # Large 100KB message
            big = "x" * 100_000
            await c.send_text(big)
            await asyncio.sleep(0.2)
            assert bus.publish_inbound.call_args[0][0].content == big

            # Unicode roundtrip
            text = "你好世界 🌍 日本語テスト"
            await c.send_text(text)
            await asyncio.sleep(0.1)
            assert bus.publish_inbound.call_args[0][0].content == text
            await ch.send(OutboundMessage(channel="websocket", chat_id=ready.chat_id, content=text))
            assert (await c.recv_message()).text == text

            # Rapid-fire 50 inbound + 50 outbound
            bus.publish_inbound.reset_mock()
            for i in range(50):
                await c.send_text(f"in-{i}")
            await asyncio.sleep(0.5)
            assert bus.publish_inbound.await_count == 50
            for i in range(50):
                await ch.send(OutboundMessage(
                    channel="websocket", chat_id=ready.chat_id, content=f"out-{i}",
                ))
            received = [(await c.recv_message()).text for _ in range(50)]
            assert received == [f"out-{i}" for i in range(50)]
    finally:
        await ch.stop()
        await t
