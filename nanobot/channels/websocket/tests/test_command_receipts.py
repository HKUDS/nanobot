import asyncio
import json
import re
import sqlite3
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import append_session_history
from websockets.datastructures import Headers

from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.manager import ChannelManager
from nanobot.channels.websocket.runtime import WebSocketChannel
from nanobot.command.application import register_builtin_commands
from nanobot.command.builtin import (
    cmd_dream_log,
    cmd_model,
    cmd_new,
    cmd_restart,
    cmd_skill,
    cmd_stop,
)
from nanobot.command.results import command_reply, line, message_text
from nanobot.command.router import CommandContext, CommandRouter
from nanobot.config.schema import Config
from nanobot.providers.generation import GenerationSettings
from nanobot.session.display_history import (
    HISTORY_GENERATION_METADATA_KEY,
    MAX_HISTORY_FACT_BYTES,
    HistoryFact,
    HistoryKind,
)
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import RECOVERY_METADATA_KEY
from nanobot.session.state import SessionOperationQueueFullError
from nanobot.triggers.local_store import LocalTriggerStore
from nanobot.utils.gitstore import CommitInfo
from nanobot.webui.metadata import WEBUI_RESTART_CONTROL_METADATA_KEY
from nanobot.webui.session_list_index import list_webui_sessions

from .test_websocket_channel import _basic_handler, _restart_agent, _sent_ws_payloads
from .test_websocket_media_route import _fake_media_dir


@pytest.fixture
async def chat(history):
    bus = MessageBus()
    gateway = _basic_handler(bus, session_manager=history.sessions, workspace_path=history.sessions.workspace)
    channel = WebSocketChannel({"enabled": True, "allowFrom": ["*"]}, bus, gateway=gateway)
    connection = AsyncMock()
    channel._attach(connection, "chat")
    try:
        yield channel, connection
    finally:
        await channel._cleanup_connection(connection)


@pytest.mark.parametrize("raw", ["/skill", "/SKILL@nanobot list"])
async def test_ui_skill_list_rejected_before_dispatch_but_skill_reference_is_sent(chat, raw):
    channel, connection = chat
    envelope = {"type": "message", "chat_id": "chat", "webui": True}
    await channel._dispatch_envelope(connection, "user", {**envelope, "turn_id": "list", "content": raw})
    rejection, = _sent_ws_payloads(connection)
    assert (rejection["event"], rejection["detail"], rejection["turn_id"]) == ("error", "message_rejected", "list")
    assert channel.bus.inbound_size == 0
    await channel._dispatch_envelope(connection, "user", {**envelope, "turn_id": "use", "content": "$weather Tokyo"})
    assert channel.bus.inbound_size == 1
    assert (await channel.bus.consume_inbound()).content == "$weather Tokyo"


async def _command(history, raw):
    msg = InboundMessage("websocket", "user", "chat", raw, metadata=await history.metadata("chat"))
    return CommandContext(msg=msg, session=None, key=msg.session_key, raw=raw, loop=MagicMock())


async def test_ui_silences_only_successful_stop(history, chat):
    channel, connection = chat
    ctx = await _command(history, "/stop")
    ctx.msg.metadata.update(webui=True, locale="en")
    ctx.loop._cancel_active_tasks = AsyncMock()
    done = await cmd_stop(ctx)
    await channel.send_command_result(done)
    invalid = command_reply(ctx.msg, "/stop", line("invalid.args", command="/stop"))
    await channel.send_command_result(invalid)

    live, = _sent_ws_payloads(connection)
    replay, = history.build(ctx.key)["events"]
    assert live["text"] == replay["text"] == message_text(invalid)

    await channel.send_command_result(replace(done, metadata={**done.metadata, "webui": False}))
    assert _sent_ws_payloads(connection)[-1]["text"] == "Stopped."


def test_stored_structured_receipt_replays_the_original_text(history):
    key = "websocket:chat"
    text = "已切换到 `Fast`。"
    append_session_history(history.sessions, key, [HistoryFact(HistoryKind.ANSWER, {
        "text": text, "side_channel": True, "command_result": {"command": "/model", "parts": [
            line("model.switched", preset="Fast"),
        ]},
    })])
    replay, = history.build(key)["events"]
    assert replay["text"] == text and replay["side_channel"] is True


async def test_model_switch_confirms_canonical_preset_to_requester(history, chat):
    channel, connection = chat
    ctx = await _command(history, "/model fast")
    ctx.args = "fast"
    ctx.loop.set_session_model_preset = AsyncMock(return_value=MagicMock(
        model_preset="Fast", model="test-model", context_window_tokens=1000,
        provider=MagicMock(provider_name="custom"), generation=GenerationSettings(max_tokens=100),
    ))
    await channel.send_command_result(await cmd_model(ctx))
    reply, = _sent_ws_payloads(connection)
    assert reply["command_result"] == {"command": "/model", "switched_preset": "Fast"}


async def _deliver_trigger(chat, store, raw, turn_id, **fields):
    channel, connection = chat
    connection.remote_address = None
    channel._webui_connections.add(connection)
    await channel._dispatch_envelope(connection, "user", {
        "type": "message", "chat_id": "chat", "content": raw, "webui": True, "turn_id": turn_id, **fields,
    })
    msg = await channel.bus.consume_inbound()
    ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw=raw, loop=MagicMock())
    ctx.loop.local_trigger_store = store
    router = CommandRouter()
    register_builtin_commands(router)
    await channel.send_command_result(await router.dispatch(ctx))
    live, = (e for e in _sent_ws_payloads(connection) if e["event"] == "message")
    return ctx, live


@pytest.mark.parametrize(("raw", "turn_id", "extra", "reply_text"), [
    ("/trigger update webui", "ordinary", {}, "Trigger created: update webui"),
    ("/trigger", "usage", {}, "Usage: /trigger <name>"),
    ("/trigger update webui", "webui-system:enriched", {"quoted_context": "selected"}, "Trigger created: update webui"),
])
async def test_ordinary_and_enriched_trigger_commands_keep_visible_text(
    history, chat, tmp_path, raw, turn_id, extra, reply_text,
):
    ctx, live = await _deliver_trigger(chat, LocalTriggerStore(tmp_path), raw, turn_id, **extra)
    assert ctx.record_exchange
    user, replay = history.build(ctx.key)["events"]
    assert user["text"] == raw
    assert reply_text in live["text"] and live["text"] == replay["text"]
    assert "command_result" not in live and "command_result" not in replay


async def test_trigger_control_failure_is_correlated_live_and_replays_as_visible_text(history, chat, tmp_path):
    turn_id = "webui-system:failed"
    store = LocalTriggerStore(tmp_path)
    store.root.write_text("not a directory")
    ctx, live = await _deliver_trigger(chat, store, "/trigger fail", turn_id)
    replay, = history.build(ctx.key)["events"]
    assert live["turn_id"] == turn_id and "command_result" not in live
    assert "Could not save" in live["text"] and live["text"] == replay["text"]
    assert not replay.get("turn_id", "").startswith("webui-system:")


async def test_large_dream_log_delivers_and_replays_the_full_diff(history, chat):
    channel, connection = chat
    ctx = await _command(history, "/dream-log")
    git = ctx.loop.consolidator.store.git
    commit = CommitInfo("abcd1234", "dream: edit", "2026-04-04 12:00")
    git.log.return_value = [commit]
    count = MAX_HISTORY_FACT_BYTES // 4
    diff = "diff --git a/SOUL.md b/SOUL.md\n+" + "é" * count + "\n"
    git.show_commit_diff.return_value = commit, diff
    reply = await cmd_dream_log(ctx)
    await channel.send(reply)

    live, = _sent_ws_payloads(connection)
    replay, = history.build(ctx.key)["events"]
    for event in (live, replay):
        assert event["side_channel"] is True
        assert event["text"] == message_text(reply) and diff in event["text"]
        assert "command_result" not in event


async def test_skill_image_is_signed_in_displayed_live_and_replayed_receipt(history, chat, tmp_path, monkeypatch):
    channel, connection = chat
    ctx = await _command(history, "/skill")
    image = "![Example](diagram.png)"
    ctx.loop.sessions = history.sessions
    ctx.loop.workspace_scopes.scoped_channel = "websocket"
    skills = ctx.loop.context.skills
    skills.list_skills.return_value = [{"name": "charts"}]
    skills.get_skill_description.return_value = image
    (history.sessions.workspace / "diagram.png").write_bytes(b"\x89PNG\r\n\x1a\nimage")
    monkeypatch.setattr("nanobot.webui.media_gateway.get_media_dir", _fake_media_dir(tmp_path / "media"))
    reply = await cmd_skill(ctx)
    await channel.send(reply)

    live, = _sent_ws_payloads(connection)
    source, = history.read(ctx.key)
    assert image in source["text"]
    media = _basic_handler(MessageBus(), workspace_path=history.sessions.workspace).media
    replay, = history.build(ctx.key, augment_assistant_text=media.rewrite_local_markdown_images)["events"]
    assert live["text"] != replay["text"]
    for event in (live, replay):
        assert "![Example](/api/media/" in event["text"]
        assert "command_result" not in event


def _restart_channel(tmp_path: Path, *, allowed: bool = True, sessions=None):
    sessions = sessions or SessionManager(tmp_path / "workspace")
    bus = MagicMock()
    bus.publish_inbound = AsyncMock()
    channel = WebSocketChannel(
        {"enabled": True, "allowFrom": ["*"] if allowed else ["someone-else"]}, bus,
        gateway=_basic_handler(bus, session_manager=sessions, workspace_path=sessions.workspace),
    )
    connection = AsyncMock()
    connection.remote_address = ("127.0.0.1", 50123)
    connection.request = SimpleNamespace(headers=Headers({"Host": "localhost:8765"}))
    channel.gateway.endpoint.webui_connections.add(connection)
    return sessions, bus, channel, connection


async def _send_restart_acknowledgement(channel, message, monkeypatch):
    restarted = asyncio.Event()
    agent = _restart_agent(monkeypatch, restarted)
    reply = await cmd_restart(CommandContext(
        msg=message, session=None, key=message.session_key, raw=message.content, loop=agent,
    ))
    await ChannelManager._send_once(channel, reply)
    await asyncio.wait_for(restarted.wait(), 2)


@pytest.mark.parametrize("scenario", ["typed", "settings", "reset", "busy", "reset_during_retry"])
async def test_restart_completion_after_gateway_start(history, tmp_path, monkeypatch, scenario):
    sessions, bus, channel, connection = _restart_channel(tmp_path, sessions=history.sessions)
    chat_id = "restart-chat"
    recovery = {"status": "awaiting_user", "recovery_id": "checkpoint", "reason": "uncertain_tool_state"}
    session = sessions.get_or_create(f"websocket:{chat_id}")
    session.metadata[RECOVERY_METADATA_KEY] = recovery
    sessions.save(session)
    turn_id = "webui-system:restart" if scenario == "settings" else "typed-restart"
    await channel._dispatch_envelope(connection, "browser", {
        "type": "message", "chat_id": chat_id, "content": "/restart", "webui": True, "turn_id": turn_id,
    })
    message = bus.publish_inbound.await_args.args[0]
    await _send_restart_acknowledgement(channel, message, monkeypatch)
    await channel._cleanup_connection(connection)

    fresh = SessionManager(sessions.workspace)
    config = Config.model_validate({
        "agents": {"defaults": {"workspace": str(sessions.workspace)}},
        "channels": {"websocket": {"enabled": True, "allowFrom": ["*"]}},
    })
    manager = ChannelManager(config, MessageBus(), session_manager=fresh, config_path=tmp_path / "config.json")
    target = manager.channels["websocket"]
    target._running = True
    subscriber = AsyncMock()
    try:
        await target._dispatch_envelope(subscriber, "browser", {"type": "attach", "chat_id": chat_id})
        attached = _sent_ws_payloads(subscriber)[0]
        assert attached["event"] == "attached"
        assert attached["recovery_state"] == recovery
        if scenario == "reset":
            await target._dispatch_envelope(subscriber, "browser", {
                "type": "message", "chat_id": chat_id, "content": "/new", "webui": True,
            })
            assert manager.bus.inbound_size, _sent_ws_payloads(subscriber)
            reset = await manager.bus.consume_inbound()
            loop = MagicMock(sessions=fresh, _cancel_active_tasks=AsyncMock())
            await cmd_new(CommandContext(msg=reset, session=None, key=reset.session_key, raw=reset.content, loop=loop))
        subscriber.send.reset_mock()

        if scenario in {"busy", "reset_during_retry"}:
            send = AsyncMock(wraps=target.send)
            monkeypatch.setattr(target, "send", send)
            append = fresh.state.append_history

            async def busy_once(key, facts, *, expected_generation, skip_invalid):
                monkeypatch.setattr(fresh.state, "append_history", append)
                if scenario == "reset_during_retry":
                    await fresh.state.reset(key)
                    raise SessionOperationQueueFullError("session queue full")
                raise sqlite3.OperationalError("database is locked")

            monkeypatch.setattr(fresh.state, "append_history", busy_once)
            monkeypatch.setattr("nanobot.channels.manager._SEND_RETRY_DELAYS", (0,))

        task = manager._notify_restart_done_if_needed()
        if task is not None:
            await task
        frames = _sent_ws_payloads(subscriber)
        if scenario in {"busy", "reset_during_retry"}:
            generation = message.metadata[HISTORY_GENERATION_METADATA_KEY]
            assert [call.args[0].metadata[HISTORY_GENERATION_METADATA_KEY] for call in send.await_args_list] == [
                generation, generation,
            ]
        if scenario not in {"typed", "busy"}:
            assert frames == []
            assert history.read(message.session_key) == []
            return
        completed, = frames
        assert completed["event"] == "message"
        assert completed["side_channel"] is True
        assert completed["turn_id"] != turn_id
        assert re.fullmatch(r"Restart completed in \d+(?:\.\d+)?s\.", completed["text"])
        replay = [e for e in history.build(message.session_key)["events"] if e["event"] == "message"]
        ack, result = replay
        assert ack["turn_id"] == turn_id
        assert ack["text"] == "Restarting..."
        for key in ("turn_id", "turn_seq", "text", "side_channel"):
            assert result[key] == completed[key]
    finally:
        await fresh.state.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", ["none", "canonical", "transcript", "both"])
async def test_settings_restart_does_not_create_or_change_chat_history(history, tmp_path, monkeypatch, existing):
    sessions, bus, channel, connection = _restart_channel(tmp_path, sessions=history.sessions)
    monkeypatch.setattr("nanobot.command.builtin.set_restart_notice_to_env", MagicMock())
    key = "websocket:existing"
    if existing in {"canonical", "both"}:
        session = sessions.get_or_create(key)
        session.add_message("user", "Keep my conversation")
        session.metadata.update({"webui": True, "title": "Keep this title"})
        sessions.save(session)
    if existing in {"transcript", "both"}:
        history.append(key, {
            "event": "user", "chat_id": "existing", "text": "Keep my conversation",
        })
    before_rows = list_webui_sessions(sessions)
    before_transcript = history.read(key)

    chat_ids = ["ready-default-1", "ready-default-2"]
    if existing != "none":
        chat_ids.append("existing")
    for chat_id in chat_ids:
        envelope = {
            "type": "message", "chat_id": chat_id, "content": "/restart", "webui": True,
            "turn_id": f"webui-system:restart-{chat_id}",
        }
        await channel._dispatch_envelope(connection, "browser", envelope)
        message = bus.publish_inbound.await_args.args[0]
        assert message.metadata[WEBUI_RESTART_CONTROL_METADATA_KEY] is True
        await _send_restart_acknowledgement(channel, message, monkeypatch)
        calls = bus.publish_inbound.await_count
        await channel._dispatch_envelope(connection, "browser", envelope)
        assert bus.publish_inbound.await_count == calls

    frames = _sent_ws_payloads(connection)
    assert not any(frame["event"] == "user_message" for frame in frames)
    replies = [frame for frame in frames if frame["event"] == "message"]
    assert len(replies) == len(chat_ids)
    assert all(frame["text"] == "Restarting..." and frame["turn_id"].startswith("webui-system:") for frame in replies)
    assert history.read(key) == before_transcript
    fresh = SessionManager(sessions.workspace)
    assert list_webui_sessions(fresh) == before_rows
    if existing in {"canonical", "both"}:
        restored = fresh.read_session_snapshot(key)
        assert restored is not None and restored.messages[0]["content"] == "Keep my conversation"
        assert restored.metadata["title"] == "Keep this title"
    await channel._cleanup_connection(connection)


@pytest.mark.asyncio
@pytest.mark.parametrize(("text", "turn_id"), [
    ("/restart", "normal-user-turn"),
    ("/model fast", "typed-model-switch"),
    ("/restart later", "webui-system:not-a-restart"),
    ("ordinary message", "webui-system:not-a-command"),
])
async def test_control_prefix_does_not_suppress_ordinary_or_session_command_history(history, tmp_path, text, turn_id):
    sessions, bus, channel, connection = _restart_channel(tmp_path, sessions=history.sessions)
    await channel._dispatch_envelope(connection, "browser", {
        "type": "message", "chat_id": "chat", "content": text, "webui": True, "turn_id": turn_id,
        "metadata": {WEBUI_RESTART_CONTROL_METADATA_KEY: True},
    })
    message = bus.publish_inbound.await_args.args[0]
    assert WEBUI_RESTART_CONTROL_METADATA_KEY not in message.metadata
    await channel.send(OutboundMessage(channel="websocket", chat_id="chat", content="Reply", metadata=message.metadata))
    assert len(list_webui_sessions(sessions)) == 1
    assert [row["text"] for row in history.read("websocket:chat")] == [text, "Reply"]
    await channel._cleanup_connection(connection)


@pytest.mark.asyncio
async def test_restart_control_keeps_the_client_allowlist_check(tmp_path):
    sessions, bus, channel, connection = _restart_channel(tmp_path, allowed=False)
    await channel._dispatch_envelope(connection, "browser", {
        "type": "message", "chat_id": "chat", "content": "/restart", "webui": True,
        "turn_id": "webui-system:restart",
    })
    bus.publish_inbound.assert_not_awaited()
    assert json.loads(connection.send.await_args.args[0])["detail"] == "access_denied"
    assert list_webui_sessions(sessions) == []


@pytest.mark.asyncio
async def test_generic_websocket_cannot_claim_transient_webui_control(tmp_path):
    sessions, bus, channel, connection = _restart_channel(tmp_path)
    channel.gateway.endpoint.webui_connections.remove(connection)
    await channel._dispatch_envelope(connection, "browser", {
        "type": "message", "chat_id": "chat", "content": "/restart", "webui": True,
        "turn_id": "webui-system:restart",
    })
    assert WEBUI_RESTART_CONTROL_METADATA_KEY not in bus.publish_inbound.await_args.args[0].metadata
    assert len(list_webui_sessions(sessions)) == 1
    await channel._cleanup_connection(connection)
