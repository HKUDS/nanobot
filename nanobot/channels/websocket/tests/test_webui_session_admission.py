from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock
from urllib.parse import quote

import pytest
from agent.session_helpers import make_agent_loop
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.message import MessageTool
from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import SessionUpdatedEvent
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import UserInputAccepted
from nanobot.channels.base import BaseChannel
from nanobot.channels.manager import ChannelManager
from nanobot.channels.websocket.runtime import WebSocketChannel
from nanobot.cli.gateway_runtime import _deliver_to_channel
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.runtime_context import RUNTIME_CONTEXT_INPUT_META, public_history_message
from nanobot.session.display_history import HistoryKind
from nanobot.session.manager import SessionManager
from nanobot.session.webui_turns import (
    WebuiTurnCoordinator,
    WebuiTurnRoutePolicy,
    clear_websocket_turns,
    register_queued_websocket_turn_if_idle,
)
from nanobot.triggers.local_store import LocalTriggerStore
from nanobot.webui.mcp import register_nanobot_op_tools
from nanobot.webui.session_identity import channel_session_chat_id, webui_session_key
from nanobot.webui.session_list_index import list_webui_sessions
from nanobot.webui.transcript import build_webui_thread_response


class _Provider(LLMProvider):
    def __init__(self) -> None:
        super().__init__(provider_name="test")
        self.calls = 0

    def get_default_model(self) -> str:
        return "test-model"

    async def chat(self, messages: list[dict[str, Any]], **kwargs: Any) -> LLMResponse:
        self.calls += 1
        return LLMResponse(content="hello back", finish_reason="stop")


class _Connection:
    remote_address = None

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def send(self, raw: str) -> None:
        self.sent.append(json.loads(raw))


@dataclass
class _Runtime:
    bus: MessageBus
    sessions: SessionManager
    loop: AgentLoop
    channel: WebSocketChannel
    connection: _Connection
    provider: _Provider
    manager: ChannelManager

    async def frame(self, kind: str, chat_id: str, **fields: Any) -> None:
        await self.channel._dispatch_envelope(
            self.connection, "webui-client", {"type": kind, "chat_id": chat_id, **fields},
        )

    async def message(self, chat_id: str, text: str = "hello", **fields: Any) -> InboundMessage:
        await self.frame("message", chat_id, content=text, webui=True, **fields)
        return await asyncio.wait_for(self.bus.consume_inbound(), timeout=3)

    async def active_dialogues(self) -> list[dict[str, Any]]:
        await self.frame("get_active_dialogues", "")
        return self.connection.sent[-1]["rows"]

    async def deliver_outbound(self) -> None:
        while self.bus.outbound_size:
            await self.channel.send(await self.bus.consume_outbound())

    async def execute(self, message: InboundMessage) -> None:
        await self.loop._enqueue_session_message(message)
        tasks = self.loop._active_tasks[message.session_key]
        await asyncio.gather(*tuple(tasks))


@asynccontextmanager
async def _open_runtime(root: Path) -> AsyncIterator[_Runtime]:
    root.mkdir(parents=True, exist_ok=True)
    workspace = root / "workspace"
    workspace.mkdir()
    config = Config.model_validate({"agents": {"defaults": {
        "workspace": str(workspace), "unifiedSession": True,
    }}})
    bus = MessageBus()
    sessions = SessionManager(workspace)
    provider = _Provider()
    routing = WebuiTurnRoutePolicy(sessions)
    loop = make_agent_loop(
        bus=bus, provider=provider, workspace=workspace,
        session_manager=sessions, model_presets={"default": ModelPresetConfig(model=provider.get_default_model())},
        turn_delivery_factory=TurnDeliveryFactory(bus, route_policy=routing, route_admission=routing.admit),
    )
    manager = ChannelManager(
        config, bus, session_manager=sessions, webui_static_dist=False,
        config_path=root / "config.json", enqueue_if_idle=loop.enqueue_if_idle,
    )
    channel = manager.channels["websocket"]
    assert isinstance(channel, WebSocketChannel)
    connection = _Connection()
    channel._webui_connections.add(connection)
    try:
        yield _Runtime(bus, sessions, loop, channel, connection, provider, manager)
    finally:
        chat_ids = tuple(channel._subs)
        await channel._cleanup_connection(connection)
        channel.gateway.temporary_chats.close()
        for chat_id in chat_ids:
            clear_websocket_turns(chat_id)
        await loop.aclose()


async def test_webui_session_routing_mcp_rename_and_model_command_visibility(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with _open_runtime(tmp_path / "routing") as runtime:
        for chat_id in ("chat-a", "chat-b"):
            message = await runtime.message(chat_id)
            await runtime.execute(message)

            key = f"websocket:{chat_id}"
            session = await runtime.sessions.state.read(key)
            assert session is not None
            assert [public_history_message(record)["content"] for record in session.messages
                    if record["role"] == "user"] == ["hello"]
            assert session.metadata["webui"] is True
        assert runtime.provider.calls == 2

    async with _open_runtime(tmp_path / "mcp-rename") as runtime:
        register_nanobot_op_tools(runtime.loop.tools, runtime.sessions, runtime.bus)
        tool = "mcp_nanobot_op_rename_session"
        rename_calls = [
            ToolCallRequest(id="rename", name="call_tool", arguments={"name": tool, "arguments": {"title": "Book exchange"}}),
        ]

        async def chat(messages, **kwargs):
            if call := next(calls, None):
                return LLMResponse(content=None, tool_calls=[call], finish_reason="tool_calls")
            return LLMResponse(content="Here is an invitation.", finish_reason="stop")

        with monkeypatch.context() as mp:
            mp.setattr(runtime.provider, "chat", chat)
            alias = channel_session_chat_id(_TOPIC)
            assert alias is not None
            existing = await runtime.sessions.state.get(_TOPIC)
            existing.add_message("user", "Earlier Telegram message")
            await runtime.sessions.state.finish_turn(existing)
            for key, chat_id in (("websocket:books", "books"), (_TOPIC, alias)):
                calls = iter(rename_calls)
                await runtime.execute(await runtime.message(chat_id, "Help me plan a book exchange"))
                await runtime.execute(await runtime.message(chat_id, "Shorten the invitation"))
                session = await runtime.sessions.state.read(key)
                assert session is not None
                first, follow_up = [row for row in session.messages if row["role"] == "user"][-2:]
                assert session.metadata["title"] == "Book exchange"
                assert tool in first["content"]
                assert '"Book exchange"' in follow_up["content"]
                assert public_history_message(follow_up)["content"] == "Shorten the invitation"
                row = next(row for row in list_webui_sessions(runtime.sessions) if row["key"] == key)
                assert row["title"] == "Book exchange"
            await runtime.deliver_outbound()
            assert any(frame.get("event") == "session_updated" and frame.get("scope") == "metadata"
                       and frame.get("chat_id") == alias for frame in runtime.connection.sent)
            assert await runtime.sessions.state.read(webui_session_key(alias)) is None

    async with _open_runtime(tmp_path / "preset-draft") as runtime:
        async def send(text: str, turn_id: str) -> list[str]:
            message = await runtime.message("draft", text, turn_id=turn_id)
            await runtime.execute(message)
            return [row["key"] for row in list_webui_sessions(runtime.sessions)]

        assert await send("/model missing", "webui-system:attempt") == []
        assert await send("/model default", "webui-system:retry") == []
        assert runtime.provider.calls == 0
        assert await send("hello", "first-prompt") == ["websocket:draft"]
        assert runtime.provider.calls == 1
        assert await send("/model missing", "webui-system:existing") == ["websocket:draft"]

    async with _open_runtime(tmp_path / "model-preview") as runtime:
        chat = "existing"
        key = f"websocket:{chat}"
        await runtime.sessions.state.get(key)

        async def switch(turn_id: str) -> str:
            msg = await runtime.message(chat, "/model default", turn_id=turn_id)
            await runtime.execute(msg)
            await runtime.deliver_outbound()
            assert any(event.get("turn_id") == turn_id and event.get("command_result") == {
                "command": "/model", "switched_preset": "default",
            } for event in runtime.connection.sent), runtime.connection.sent
            row, = list_webui_sessions(runtime.sessions)
            return row["preview"]

        assert await switch("webui-system:picker") == ""
        assert await switch("typed") == "/model default"


async def test_trigger_control_delivery_idle_and_during_active_stream(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with _open_runtime(tmp_path / "trigger-idle") as runtime:
        store = runtime.loop.local_trigger_store = LocalTriggerStore(runtime.sessions.workspace)
        project = tmp_path / "project"
        project.mkdir()
        scope = {"project_path": str(project), "access_mode": "restricted"}
        await runtime.channel._dispatch_envelope(runtime.connection, "webui-client", {"type": "new_chat", "workspace_scope": scope})
        chat_id, = (e["chat_id"] for e in runtime.connection.sent if e["event"] == "attached")
        turn_id = "webui-system:create-hook"
        msg = await runtime.message(chat_id, "/TRIGGER@nanobot_bot\tRelease Monitor", turn_id=turn_id,
                                    intent="create_automation", workspace_scope=scope)
        assert msg.metadata["workspace_scope"] == scope
        assert msg.metadata[RUNTIME_CONTEXT_INPUT_META][0].source == "webui_automation_creation"
        assert not next(e for e in runtime.connection.sent if e["event"] == "message_accepted")["starts_turn"]
        with WebuiTurnCoordinator(runtime.bus, runtime.sessions).connected():
            await runtime.execute(msg)
            await runtime.deliver_outbound()

        trigger, = store.list_for_session(msg.session_key)
        assert trigger.name == "Release Monitor"
        frames = [e for e in runtime.connection.sent if e.get("turn_id") == turn_id]
        live, = (e for e in frames if e["event"] == "message")
        assert live["command_result"] == {"command": "/trigger", "trigger": {
            "id": trigger.id, "name": trigger.name, "command": store.command_for(trigger.id),
        }}
        assert live["text"].endswith(store.command_for(trigger.id))
        assert not any(e["event"] == "user_message" for e in frames)
        assert any(e["event"] == "turn_end" for e in frames)
        assert await runtime.sessions.state.project_history(msg.session_key, lambda history: build_webui_thread_response(
            msg.session_key, history=history,
        )) is None
        session = runtime.sessions.read_session_snapshot(msg.session_key)
        assert session is not None and session.messages == [] and session.metadata["workspace_scope"] == scope
        row, = list_webui_sessions(runtime.sessions)
        assert not row["preview"] and not row["title"]
        assert runtime.provider.calls == 0

    async with _open_runtime(tmp_path / "trigger-streaming") as runtime:
        streaming, resume = asyncio.Event(), asyncio.Event()

        async def respond(*, on_content_delta, **_kwargs):
            await on_content_delta("First ")
            streaming.set()
            await resume.wait()
            await on_content_delta("answer")
            return LLMResponse(content="First answer")

        with monkeypatch.context() as mp:
            mp.setattr(runtime.provider, "chat_stream_with_retry", respond)
            msg = await runtime.message("chat", "First prompt", turn_id="owner")
            with WebuiTurnCoordinator(runtime.bus, runtime.sessions).connected():
                task = asyncio.create_task(runtime.execute(msg))
                try:
                    await asyncio.wait_for(streaming.wait(), timeout=3)
                    await runtime.deliver_outbound()
                    control = await runtime.message("chat", "/TRIGGER\tInline", turn_id="webui-system:inline")
                    await runtime.loop._dispatch_inbound(control)
                    await runtime.deliver_outbound()
                    frames = [e for e in runtime.connection.sent if e.get("turn_id") == "webui-system:inline"]
                    accepted, reply = frames
                    assert accepted["event"] == "message_accepted" and accepted["active_turn_id"] == "owner"
                    assert not accepted["starts_turn"] and reply["command_result"]["trigger"]["name"] == "Inline"
                    assert not task.done()
                finally:
                    resume.set()
                    await task
                await runtime.deliver_outbound()

        thread = await runtime.sessions.state.project_history(msg.session_key, lambda history: build_webui_thread_response(
            msg.session_key, history=history,
        ))
        assert thread and all(e.get("turn_id") == "owner" for e in thread["events"])
        assert any(e.get("text") == "First answer" for e in thread["events"])
        assert [e["turn_id"] for e in thread["events"] if e["event"] == "turn_end"] == ["owner"]


@pytest.mark.parametrize(("scenario", "caption", "expected_caption"), [
    ("same-request", "Report", ""),
    ("same-request", "Report is attached.", "Report is attached."),
    ("previous-request", "Report", "Report"),
    ("history-write-failed", "Report", "Report"),
    ("late-subscriber", "Report", "Report"),
], ids=["duplicate", "different-caption", "different-request", "unpersisted-stream", "late-subscriber"])
async def test_streamed_attachment_caption_live_and_replayed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, scenario: str, caption: str, expected_caption: str,
) -> None:
    async with _open_runtime(tmp_path) as runtime:
        attachment = runtime.sessions.workspace / "report.md"
        attachment.write_bytes(b"# Synthetic report\n")
        tool = runtime.loop.tools.get("message")
        assert isinstance(tool, MessageTool)
        late = _Connection()

        async def drain_outbound():
            async with asyncio.timeout(5):
                while runtime.manager.has_pending_delivery:
                    await asyncio.sleep(0)

        async def send_attachment(message):
            if scenario == "late-subscriber":
                await drain_outbound()
                runtime.channel._attach(late, message.chat_id)
            await _deliver_to_channel(message, bus=runtime.bus, session_manager=runtime.sessions)

        tool.set_send_callback(send_attachment)
        media_dir = tmp_path / "test-attachments"
        media_dir.mkdir()
        media = runtime.channel.gateway.media
        monkeypatch.setattr(media, "_media_dir", lambda _channel: media_dir)
        calls = 0

        async def respond(*, on_content_delta, **_kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                await on_content_delta("Rep")
                await on_content_delta("ort")
                if scenario == "previous-request":
                    return LLMResponse(content="Report", finish_reason="tool_calls", tool_calls=[
                        ToolCallRequest("list", "list_dir", {"path": "."}),
                    ])
            if calls == (2 if scenario == "previous-request" else 1):
                return LLMResponse(content="Report" if calls == 1 else None, finish_reason="tool_calls", tool_calls=[
                    ToolCallRequest("attach", "message", {"content": caption, "media": [str(attachment)]}),
                ])
            await on_content_delta("A separate follow-up.")
            return LLMResponse(content="A separate follow-up.")

        if scenario == "history-write-failed":
            state = runtime.sessions.state
            append = state.append_history

            async def append_except_first_stream(key, facts, **kwargs):
                if any(fact.kind is HistoryKind.ANSWER_SEGMENT and fact.content.get("text") == "Report" for fact in facts):
                    raise OSError("stream history write failed")
                return await append(key, facts, **kwargs)

            monkeypatch.setattr(state, "append_history", append_except_first_stream)
        monkeypatch.setattr(runtime.provider, "chat_stream_with_retry", respond)
        dispatcher = asyncio.create_task(runtime.manager._dispatch_outbound())
        try:
            with WebuiTurnCoordinator(runtime.bus, runtime.sessions).connected():
                msg = await runtime.message("chat", "Send the report", turn_id="report-turn")
                await runtime.execute(msg)
                await drain_outbound()
        finally:
            dispatcher.cancel()
            await dispatcher
            await runtime.channel._cleanup_connection(late)

        frames = runtime.connection.sent
        live, = (e for e in frames if e["event"] == "message" and e.get("media"))
        assert "".join(e["text"] for e in frames[:frames.index(live)] if e["event"] == "delta") == "Report"
        assert [e["text"] for e in frames[frames.index(live) + 1:] if e["event"] == "delta"] == ["A separate follow-up."]
        if scenario == "late-subscriber":
            late_attachment, = (e for e in late.sent if e["event"] == "message" and e.get("media"))
            assert late_attachment["text"] == "Report"

        gateway = runtime.channel.gateway
        thread = await runtime.channel._dispatch_http(runtime.connection, Request(
            f"/api/sessions/{quote(msg.session_key, safe='')}/webui-thread",
            Headers({"Authorization": f"Bearer {gateway.tokens.issue_api_token(300)}"}),
        ))
        assert thread.status_code == 200
        events = json.loads(thread.body)["events"]
        if scenario != "history-write-failed":
            assert [e["text"] for e in events if e["event"] == "stream_end" and e.get("text")] == [
                "Report", "A separate follow-up.",
            ]
        replayed, = (e for e in events if e["event"] == "message" and e.get("media_urls"))
        assert (live["text"], replayed["text"]) == (expected_caption, expected_caption)
        for event in (live, replayed):
            file, = event["media_urls"]
            assert file["name"] == "report.md"
            sig, payload = file["url"].split("/")[-2:]
            assert bytes(media.serve_signed_media(sig, payload).body) == attachment.read_bytes()


@pytest.mark.parametrize("recreate", [False, True], ids=["delete", "recreate-before-cleanup"])
async def test_delete_active_chat_discards_streamed_attachment_caption(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, recreate: bool,
) -> None:
    async with _open_runtime(tmp_path) as runtime:
        tool = runtime.loop.tools.get("message")
        assert isinstance(tool, MessageTool)
        sending = asyncio.Event()

        async def wait_before_send(_message):
            sending.set()
            await asyncio.Future()

        async def respond(*, on_content_delta, **_kwargs):
            await on_content_delta("Report")
            return LLMResponse(content="Report", finish_reason="tool_calls", tool_calls=[
                ToolCallRequest("attach", "message", {"content": "Report", "media": ["report.md"]}),
            ])

        tool.set_send_callback(wait_before_send)
        monkeypatch.setattr(runtime.provider, "chat_stream_with_retry", respond)
        monkeypatch.setattr(runtime.channel.gateway.http, "discard_session", runtime.loop.discard_session)
        with WebuiTurnCoordinator(runtime.bus, runtime.sessions).connected():
            msg = await runtime.message("chat", "Send the report", turn_id="report-turn")
            turn = asyncio.create_task(runtime.execute(msg))
            try:
                await asyncio.wait_for(sending.wait(), timeout=5)
                await runtime.deliver_outbound()
                assert msg.chat_id in runtime.channel._outbound._streamed_attachment_captions
                other = _Connection()
                deleted = asyncio.Event()
                state = runtime.sessions.state
                delete = state.delete

                async def notify_deleted(key, **kwargs):
                    result = await delete(key, **kwargs)
                    deleted.set()
                    return result

                monkeypatch.setattr(state, "delete", notify_deleted)
                removing = asyncio.create_task(runtime.channel._commands.execute_webui_request(
                    runtime.connection, "session.delete", {"key": msg.session_key},
                ))
                fresh = None
                try:
                    # Simulate an old stream still holding the lock after the database delete.
                    async with runtime.channel._outbound.history_lock(msg.chat_id):
                        await asyncio.wait_for(deleted.wait(), timeout=5)
                        if recreate:
                            runtime.channel._webui_connections.add(other)
                            await runtime.channel._dispatch_envelope(other, "new-client", {
                                "type": "message", "chat_id": msg.chat_id, "webui": True,
                                "content": "New question", "turn_id": "new-turn",
                            })
                            fresh = await asyncio.wait_for(runtime.bus.consume_inbound(), timeout=5)
                            assert fresh.session_generation != msg.session_generation
                    result = await asyncio.wait_for(removing, timeout=5)
                    assert result.result == {"deleted": True}
                    assert not any(frame["event"] == "turn_end" for frame in runtime.connection.sent)
                    assert msg.chat_id not in runtime.channel._outbound._streamed_attachment_captions
                    if fresh is not None:
                        monkeypatch.setattr(runtime.provider, "chat_stream_with_retry", AsyncMock(
                            return_value=LLMResponse(content="New answer"),
                        ))
                        await runtime.execute(fresh)
                        await runtime.deliver_outbound()
                        records = await state.project_history(msg.session_key, lambda reader: [
                            fact for fact in reader.all_facts() if fact.turn_id == "new-turn"
                        ])
                        assert records[0].kind is HistoryKind.INPUT and records[0].sequence == 1
                        first_request = next(fact for fact in records if fact.kind is HistoryKind.MODEL_REQUEST)
                        assert first_request.sequence == 2
                finally:
                    if not removing.done():
                        removing.cancel()
                        await asyncio.gather(removing, return_exceptions=True)
                    await runtime.channel._cleanup_connection(other)
            finally:
                turn.cancel()
                await asyncio.gather(turn, return_exceptions=True)


async def test_session_admission_rejection_rollback_and_temporary_chat_generation(
    history, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    for operation in ("reset", "delete"):
        async with _open_runtime(tmp_path / f"replaced-{operation}") as runtime:
            message = await runtime.message("chat-stale")
            key = message.session_key
            if operation == "reset":
                await runtime.sessions.state.reset(key)
            else:
                await runtime.sessions.state.delete(key)

            await runtime.execute(message)

            assert runtime.provider.calls == 0, f"operation={operation}"
            remaining = await runtime.sessions.state.read(key)
            assert remaining is None or remaining.messages == [], f"operation={operation}"

    async with _open_runtime(tmp_path / "failed-admission") as runtime:
        async def reject(message: InboundMessage) -> None:
            raise RuntimeError("queue unavailable")

        with monkeypatch.context() as mp:
            mp.setattr(runtime.bus, "publish_inbound", reject)
            with pytest.raises(RuntimeError, match="queue unavailable"):
                await runtime.message("chat-rejected")
            assert await runtime.sessions.state.list_sessions() == []

    async with _open_runtime(tmp_path / "temporary-chat") as runtime:
        state = runtime.sessions.state
        retired = await state.get("unified:default")
        retired.add_message("user", "Old shared history")
        await state.finish_turn(retired)

        await runtime.channel._dispatch_envelope(
            runtime.connection, "webui-client", {"type": "new_temporary_chat"},
        )
        chat_id = next(event["chat_id"] for event in runtime.connection.sent
                       if event["event"] == "attached")
        first = await runtime.message(chat_id)
        await runtime.execute(first)
        assert runtime.provider.calls == 1
        assert first.session_key == f"websocket:{chat_id}"
        assert {row["key"] for row in await state.list_sessions()} == {retired.key}
        assert history.read(f"websocket:{chat_id}") == []

        queued = await runtime.message(chat_id, "discarded input")
        await runtime.channel.gateway.temporary_chats.discard(runtime.connection, chat_id)
        await runtime.execute(queued)

        assert runtime.provider.calls == 1
        assert await state.read(first.session_key) is None
        assert {row["key"] for row in await state.list_sessions()} == {retired.key}
        saved = runtime.sessions.read_session_snapshot(retired.key)
        assert saved is not None and saved.messages == retired.messages


@pytest.mark.parametrize("key", ["websocket:shared", "telegram:-1001234:topic:17"])
async def test_active_dialogues_access_ordering(
    tmp_path: Path, key: str,
) -> None:
    async with _open_runtime(tmp_path / "active-dialogues") as runtime:
        channel, first, second, generic = runtime.channel, runtime.connection, _Connection(), _Connection()
        channel._webui_connections.add(second)
        await runtime.sessions.state.update_metadata(key, {'title': 'Shared'}, create_if_missing=True)

        async def command(client: _Connection, kind: str, **fields: object) -> None:
            await channel._dispatch_envelope(client, 'client', {'type': kind, **fields})

        async def take(client: _Connection, event: str) -> dict[str, Any]:
            async with asyncio.timeout(3):
                while True:
                    for i, frame in enumerate(client.sent):
                        if frame.get('event') == event:
                            return client.sent.pop(i)
                    await asyncio.sleep(0)

        try:
            for client in [first, second]:
                await command(client, 'get_active_dialogues')
                assert (await take(client, 'active_dialogues'))['rows'] == []
            await command(generic, 'get_active_dialogues')
            assert (await take(generic, 'error'))['detail'] == 'access_denied'
            await command(generic, 'update_active_dialogue', key=key, unread=True)
            assert (await take(generic, 'error'))['detail'] == 'access_denied'
            await command(first, 'update_active_dialogue', key=key, viewed=True)
            admission = await take(first, 'active_dialogues')
            assert admission == await take(second, 'active_dialogues')
            assert admission['rows'][0]['key'] == key
            await command(second, 'update_active_dialogue', key=key, queued=True)
            changed = await take(first, 'active_dialogues')
            assert changed == await take(second, 'active_dialogues')
            assert changed['rows'][0]['sequence'] == admission['rows'][0]['sequence']
            assert changed['rows'][0]['queued']
            assert changed['rows'][0]['pinned'] is False
            await command(second, 'update_active_dialogue', key=key, queued=True)
            await command(second, 'get_active_dialogues')
            assert await take(second, 'active_dialogues') == changed
            await command(first, 'update_active_dialogue', key=key, pinned='yes')
            assert (await take(first, 'error'))['detail'] == 'invalid_active_dialogue'
            await command(first, 'update_active_dialogue', key=key, pinned=True)
            pinned = await take(first, 'active_dialogues')
            assert pinned == await take(second, 'active_dialogues')
            assert pinned['rows'][0]['sequence'] == admission['rows'][0]['sequence']
            assert pinned['rows'][0]['pinned'] is True
            await command(first, 'new_temporary_chat')
            temporary = await take(first, 'attached')
            await runtime.sessions.state.update_metadata('websocket:private', {'session_type': 'subagent'}, create_if_missing=True)
            for foreign in ['websocket:missing', 'websocket:private', f"websocket:{temporary['chat_id']}"]:
                await command(second, 'update_active_dialogue', key=foreign, viewed=True)
                assert (await take(second, 'error'))['detail'] == 'active_dialogue_unavailable'
                await command(second, 'update_active_dialogue', key=foreign, pinned=True)
                assert (await take(second, 'error'))['detail'] == 'active_dialogue_unavailable'
            await command(first, 'webui_request', request_id='archive', action='sessions.archive',
                          payload={'keys': [key], 'archived': True})
            assert (await take(first, 'webui_response'))['ok']
            assert (await take(second, 'active_dialogues'))['rows'] == []
            await command(second, 'update_active_dialogue', key=key, viewed=True)
            assert (await take(second, 'error'))['detail'] == 'active_dialogue_unavailable'
            await command(second, 'update_active_dialogue', key=key, pinned=True)
            assert (await take(second, 'error'))['detail'] == 'active_dialogue_unavailable'
            assert not generic.sent
        finally:
            await channel._cleanup_connection(second)
            await channel._cleanup_connection(generic)


async def test_active_dialogues_follow_user_sends_not_replies(
    channel_runtime: _Runtime, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.webui import active_dialogue_feed as panel

    runtime = channel_runtime
    now = panel.time.time_ns() // 1_000_000
    monkeypatch.setattr(panel, "time", SimpleNamespace(time_ns=lambda: now * 1_000_000))

    await runtime.frame("new_chat", "")
    chat_id = next(frame["chat_id"] for frame in runtime.connection.sent if frame["event"] == "attached")
    assert await runtime.active_dialogues() == []
    first = await runtime.message(chat_id, turn_id="first")
    deadline = now + 8 * 60 * 60_000
    now += 60_000
    await runtime.sessions.state.update_metadata("websocket:child", {
        "session_type": "subagent", "parent_session_key": first.session_key, "subagent_task": {"state": "running"},
    }, create_if_missing=True)
    await runtime.execute(first)
    await runtime.deliver_outbound()
    [active] = await runtime.active_dialogues()
    assert active["key"] == first.session_key and active["running"]
    await runtime.loop.subagents.cancel("child", first.session_key)
    await runtime.deliver_outbound()
    assert runtime.connection.sent[-1]["rows"] == [{**active, "running": False}]
    now += panel.INTERACTION_MS
    [row] = await runtime.active_dialogues()
    assert row["key"] == first.session_key and row["viewed_until_ms"] == deadline
    assert not row["running"] and row["active_until_ms"] <= now

    follow_up = await runtime.message(chat_id, "follow up", turn_id="second")
    renewed = now + 8 * 60 * 60_000
    await runtime.execute(follow_up)
    await runtime.deliver_outbound()
    now = deadline
    await runtime.frame("attach", chat_id)
    await runtime.frame("message", chat_id, content="follow up", webui=True, turn_id="second")
    await runtime.frame("message", chat_id, content="", webui=True, turn_id="rejected")
    assert runtime.connection.sent[-1]["event"] == "error"
    [later] = await runtime.active_dialogues()
    assert later["viewed_until_ms"] == renewed and later["sequence"] == row["sequence"]
    now = renewed
    assert await runtime.active_dialogues() == []

    await runtime.frame("fork_chat", "", source_chat_id=chat_id, before_user_index=1)
    [fork] = await runtime.active_dialogues()
    assert fork["key"] != first.session_key and fork["viewed_until_ms"] == now + panel.VIEW_MS


async def test_active_dialogues_count_edit_and_resend_once(channel_runtime: _Runtime) -> None:
    runtime = channel_runtime
    await runtime.execute(await runtime.message("edit", "original", turn_id="original"))
    await runtime.deliver_outbound()
    [before] = await runtime.active_dialogues()
    payload = {"chat_id": "edit", "text": "replacement", "turn_id": "edited", "source_id": "user:original"}
    result = await runtime.channel._commands.execute_webui_request(runtime.connection, "chat.edit", payload)
    assert result.result == {"accepted": True, "turn_id": "edited"}
    await asyncio.gather(*runtime.loop._active_tasks.get("websocket:edit", ()))
    await runtime.deliver_outbound()
    [edited] = await runtime.active_dialogues()
    assert edited["viewed_until_ms"] > before["viewed_until_ms"]
    replay = await runtime.channel._commands.execute_webui_request(runtime.connection, "chat.edit", payload)
    assert replay.result == result.result
    assert await runtime.active_dialogues() == [edited]


async def test_active_dialogues_renew_only_for_webui_user_input(channel_runtime: _Runtime) -> None:
    runtime = channel_runtime
    topic = await runtime.sessions.state.get(_TOPIC)
    topic.add_message("user", "From the channel")
    await runtime.sessions.state.finish_turn(topic)
    alias = channel_session_chat_id(_TOPIC)
    assert alias is not None
    [recent] = await runtime.active_dialogues()
    assert recent["active_until_ms"] > 0 and recent["viewed_until_ms"] == 0

    await runtime.message(alias, "From the browser", turn_id="web-turn")
    [viewed] = await runtime.active_dialogues()
    assert viewed["key"] == _TOPIC and viewed["viewed_until_ms"] > recent["active_until_ms"]


async def test_active_dialogues_restart_and_expiry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    async with _open_runtime(tmp_path / "panel-restart") as runtime:
        from nanobot.webui import active_dialogue_feed as panel

        now = 2_000_000_000_000
        with monkeypatch.context() as mp:
            mp.setattr(panel.time, 'time_ns', lambda: now * 1_000_000)
            client = runtime.connection
            events = []

            async def send(_, event, **fields):
                assert event == 'active_dialogues'
                events.append(fields['rows'])

            path = tmp_path / 'panel-restart' / 'webui' / 'active-dialogues.json'

            def restart():
                return panel.ActiveDialogueFeed(runtime.sessions, path, {client}, send)

            a, b = 'websocket:first', 'websocket:second'
            for key in [a, b]:
                await runtime.sessions.state.update_metadata(key, {}, create_if_missing=True)

            def prohibit_wide_read(*args, **kwargs):
                pytest.fail('neither initial panel discovery nor a keyed refresh should read the generic catalog')

            mp.setattr(runtime.sessions._store, 'list_metadata', prohibit_wide_read)
            feed = restart()
            await feed.command(client, {'type': 'get_active_dialogues'})
            await asyncio.gather(*(feed.command(client, {'type': 'update_active_dialogue', 'key': key, 'viewed': True})
                                   for key in [a, b]))
            now += 60_000
            await feed.command(client, {'type': 'update_active_dialogue', 'key': b, 'viewed': True})
            before = events[-1]
            assert [row['key'] for row in before] == [a, b]
            feed = restart()
            await feed.command(client, {'type': 'get_active_dialogues'})
            assert events[-1] == before
            now += panel.VIEW_MS - 60_000
            await feed.command(client, {'type': 'update_active_dialogue', 'key': a, 'viewed': True})
            assert [row['key'] for row in events[-1]] == [b, a]

            await feed.command(client, {'type': 'update_active_dialogue', 'key': a, 'pinned': True})
            assert [(row['key'], row['pinned']) for row in events[-1]] == [(a, True), (b, False)]
            a_seq = events[-1][0]['sequence']
            await feed.command(client, {'type': 'update_active_dialogue', 'key': a, 'pinned': False})
            assert [(row['key'], row['pinned']) for row in events[-1]] == [(b, False), (a, False)]
            assert events[-1][1]['sequence'] == a_seq
            await feed.command(client, {'type': 'update_active_dialogue', 'key': a, 'pinned': True})
            assert [(row['key'], row['pinned']) for row in events[-1]] == [(a, True), (b, False)]

            now += panel.VIEW_MS * 2
            feed = restart()
            await feed.command(client, {'type': 'get_active_dialogues'})
            assert [(row['key'], row['pinned']) for row in events[-1]] == [(a, True)]

            await feed.command(client, {'type': 'update_active_dialogue', 'key': b, 'viewed': True})
            assert [(row['key'], row['pinned']) for row in events[-1]] == [(a, True), (b, False)]
            assert events[-1][1]['sequence'] > events[-1][0]['sequence']

            await feed.command(client, {'type': 'update_active_dialogue', 'key': a, 'pinned': False})
            assert [(row['key'], row['pinned']) for row in events[-1]] == [(b, False)]

            legacy = json.loads(path.read_text(encoding='utf-8'))
            for slot in legacy:
                slot.pop('pinned', None)
            path.write_text(json.dumps(legacy), encoding='utf-8')
            feed = restart()
            await feed.command(client, {'type': 'get_active_dialogues'})
            assert [(row['key'], row['pinned']) for row in events[-1]] == [(b, False)]


_TELEGRAM_CHAT = "-100123"
_TOPIC = f"telegram:{_TELEGRAM_CHAT}:topic:17"


class _TelegramIngress(BaseChannel):
    name = "telegram"

    async def start(self) -> None:
        pass

    async def stop(self) -> None:
        pass

    async def send(self, msg: OutboundMessage) -> None:
        pass

    async def input(self, text: str) -> InboundMessage:
        assert await self._handle_message(
            "user", _TELEGRAM_CHAT, text, session_key=_TOPIC, metadata={"message_thread_id": 17},
        )
        return await self.bus.consume_inbound()


@pytest.fixture
async def channel_runtime(tmp_path: Path) -> AsyncIterator[_Runtime]:
    async with _open_runtime(tmp_path) as runtime:
        with WebuiTurnCoordinator(runtime.bus, runtime.sessions).connected():
            yield runtime


@pytest.mark.parametrize(("kind", "fields", "detail"), [
    ("attach", {}, "session_unavailable"),
    ("message", {"content": "hello", "webui": True}, "session_unavailable"),
    ("new_chat", {"request_id": "create"}, "command_unavailable"),
])
async def test_webui_cannot_create_unknown_channel(
    channel_runtime: _Runtime, kind: str, fields: dict[str, Any], detail: str,
) -> None:
    runtime = channel_runtime
    alias = channel_session_chat_id(_TOPIC)
    assert alias is not None
    await runtime.frame(kind, alias, **fields)
    assert runtime.connection.sent == [{
        "event": "error", "chat_id": alias, "detail": detail,
        **({"request_id": "create"} if kind == "new_chat" else {}),
    }]
    assert not runtime.channel._subs
    assert runtime.bus.inbound_size == 0
    assert await runtime.sessions.state.read(_TOPIC) is None


@pytest.mark.parametrize("origin", ["telegram", "webui-channel", "webui"])
async def test_new_input_restores_only_its_archived_topic(channel_runtime: _Runtime, origin: str) -> None:
    runtime = channel_runtime
    state = runtime.sessions.state
    key = "websocket:browser" if origin == "webui" else _TOPIC
    sibling = f"telegram:{_TELEGRAM_CHAT}:topic:18"
    for topic in (key, sibling):
        await state.import_messages(topic, [{"role": "user", "content": "Earlier question"}])
    await state.set_archived([key, sibling], True)
    chat_id = "browser" if origin == "webui" else channel_session_chat_id(key)
    assert chat_id is not None
    if origin == "telegram":
        await runtime.active_dialogues()
        message = await _TelegramIngress({"allowFrom": ["user"]}, runtime.bus).input("New question")
    else:
        message = await runtime.message(chat_id, "New question", turn_id="new-question")
    assert set(await state.archived_keys()) == {key, sibling}

    await runtime.loop._dispatch_inbound(message)
    tasks = tuple(runtime.loop._active_tasks[key])
    assert await state.archived_keys() == [sibling]
    update = runtime.bus.outbound.get_nowait()
    assert update.channel == "websocket" and update.chat_id == chat_id
    assert isinstance(update.event, SessionUpdatedEvent) and update.event.scope == "metadata"
    await runtime.channel.send(update)
    assert any(frame["event"] == "session_updated" and frame["chat_id"] == chat_id for frame in runtime.connection.sent)

    await state.set_archived([key], True)
    await asyncio.gather(*tasks)
    assert set(await state.archived_keys()) == {key, sibling}


@pytest.mark.parametrize("first_origin", ["telegram", "websocket"])
async def test_shared_channel_turns_share_context_but_keep_reply_routes(
    channel_runtime: _Runtime, monkeypatch: pytest.MonkeyPatch, first_origin: str,
) -> None:
    runtime = channel_runtime
    state = runtime.sessions.state
    original = await state.get(_TOPIC)
    original.add_message("user", "Earlier channel context")
    original.add_message("assistant", "Earlier reply")
    original.metadata["_compaction_route"] = {
        "channel": "telegram", "chat_id": _TELEGRAM_CHAT, "metadata": {"message_thread_id": 17},
    }
    await state.finish_turn(original)
    sibling = await state.get(f"telegram:{_TELEGRAM_CHAT}:topic:18")
    sibling.add_message("user", "Other topic context")
    await state.finish_turn(sibling)
    alias = channel_session_chat_id(_TOPIC)
    assert alias is not None
    assert register_queued_websocket_turn_if_idle(alias, "before-reconnect")
    await runtime.frame("attach", alias)
    attached = next(frame for frame in runtime.connection.sent if frame["event"] == "attached")
    assert attached["chat_id"] == alias and attached["live_turn_ids"] == ["before-reconnect"]
    clear_websocket_turns(alias)
    await runtime.frame("attach", alias)
    assert [frame for frame in runtime.connection.sent if frame["event"] == "attached"][-1]["live_turn_ids"] == []

    entered, release = asyncio.Event(), asyncio.Event()
    calls: list[str] = []
    web_text, external_text = "Web question", "Telegram question"

    async def generate(messages, **_kwargs):
        calls.append("\n".join(str(row["content"]) for row in messages if row["role"] == "user"))
        if len(calls) == 1:
            entered.set()
            await release.wait()
        text = web_text if web_text in str(messages[-1]["content"]) else external_text
        return LLMResponse(content=f"Answer: {text}", finish_reason="stop")

    monkeypatch.setattr(runtime.provider, "chat", generate)
    telegram = _TelegramIngress({"allowFrom": ["user"]}, runtime.bus)
    prompts = {
        "websocket": lambda: runtime.message(alias, web_text, turn_id="browser-turn"),
        "telegram": lambda: telegram.input(external_text),
    }
    second_origin = "websocket" if first_origin == "telegram" else "telegram"
    await runtime.loop._dispatch_inbound(await prompts[first_origin]())
    await asyncio.wait_for(entered.wait(), timeout=3)
    queued = await prompts[second_origin]()
    assert queued.session_key == _TOPIC
    await runtime.loop._dispatch_inbound(queued)
    tasks = tuple(runtime.loop._active_tasks[_TOPIC])
    release.set()
    await asyncio.wait_for(asyncio.gather(*tasks), timeout=5)

    assert len(calls) == 2
    first_text, second_text = (external_text, web_text) if first_origin == "telegram" else (web_text, external_text)
    assert "Earlier channel context" in calls[0] and second_text not in calls[0]
    assert first_text in calls[1] and second_text in calls[1] and "Other topic context" not in calls[1]
    answers: dict[str, tuple[str, str]] = {}
    external_updates = []
    while runtime.bus.outbound_size:
        reply = await runtime.bus.consume_outbound()
        if reply.content.startswith("Answer:"):
            answers[reply.content] = (reply.channel, reply.chat_id)
        if reply.channel == "websocket":
            if isinstance(reply.event, SessionUpdatedEvent):
                external_updates.append((reply.chat_id, reply.event.scope))
            await runtime.channel.send(reply)
    assert external_updates == [(alias, "metadata"), (alias, "thread")]
    assert answers == {
        f"Answer: {web_text}": ("websocket", alias), f"Answer: {external_text}": ("telegram", _TELEGRAM_CHAT),
    }
    browser_answers = [(frame.get("text"), frame.get("turn_id")) for frame in runtime.connection.sent
                       if frame["event"] in {"delta", "message"} and str(frame.get("text")).startswith("Answer:")]
    assert browser_answers == [(f"Answer: {web_text}", "browser-turn")]
    assert sum(frame["event"] == "turn_end" and frame.get("turn_id") == "browser-turn"
               for frame in runtime.connection.sent) == 1
    assert any(frame["event"] == "session_updated" and frame.get("scope") == "thread"
               and frame["chat_id"] == alias for frame in runtime.connection.sent)

    snapshot = await state.read(_TOPIC)
    assert snapshot is not None
    assert snapshot.metadata["_compaction_route"]["channel"] == "telegram"
    user, assistant, next_user, next_assistant = snapshot.messages[-4:]
    first_label = "telegram" if first_origin == "telegram" else "webui"
    assert (user["entry_channel"], next_user["entry_channel"]) == (
        first_label, "webui" if first_label == "telegram" else "telegram",
    )
    assert assistant["response_input_ids"] == [user["input_id"]]
    assert next_assistant["response_input_ids"] == [next_user["input_id"]]
    assert await state.read(webui_session_key(alias)) is None
    assert await state.project_history(_TOPIC, lambda reader: reader.all_facts()) == []


async def test_shared_channel_web_stop_cancels_external_turn_without_reset(
    channel_runtime: _Runtime, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runtime = channel_runtime
    entered = asyncio.Event()
    cancelled = asyncio.Event()

    async def generate(*_args, **_kwargs):
        entered.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    monkeypatch.setattr(runtime.provider, "chat", generate)
    telegram = _TelegramIngress({"allowFrom": ["user"]}, runtime.bus)
    await runtime.loop._dispatch_inbound(await telegram.input("Keep this input"))
    await asyncio.wait_for(entered.wait(), timeout=3)
    alias = channel_session_chat_id(_TOPIC)
    assert alias is not None
    non_webui = _Connection()
    try:
        await runtime.channel._dispatch_envelope(non_webui, "tui", {"type": "attach", "chat_id": alias})
        assert non_webui.sent[-1]["detail"] == "session_unavailable"
    finally:
        await runtime.channel._cleanup_connection(non_webui)
    header = await runtime.sessions.state.read_header(_TOPIC)
    assert header is not None
    for command in ("/new", "/new@bot", "/trigger monitor"):
        await runtime.frame("message", alias, content=command, webui=True)
        assert runtime.connection.sent[-1]["detail"] == "command_unavailable"
        assert runtime.bus.inbound_size == 0
    await runtime.sessions.state.set_archived([_TOPIC], True)
    accepted: list[UserInputAccepted] = []
    runtime.bus.subscribe(accepted.append, UserInputAccepted)
    await asyncio.wait_for(runtime.loop._dispatch_inbound(await runtime.message(alias, "/stop")), timeout=5)
    assert cancelled.is_set()
    assert [event.content for event in accepted] == ["/stop"]
    assert await runtime.sessions.state.archived_keys() == [_TOPIC]
    snapshot = await runtime.sessions.state.read(_TOPIC)
    assert snapshot is not None and snapshot.generation == header.generation
    assert "Keep this input" in public_history_message(snapshot.messages[0])["content"]


@pytest.mark.parametrize("first_origin", ["telegram", "websocket"])
async def test_shared_channel_tool_round_does_not_inject_other_channel_and_locks_retries(
    channel_runtime: _Runtime, monkeypatch: pytest.MonkeyPatch, first_origin: str,
) -> None:
    runtime = channel_runtime
    state = runtime.sessions.state
    existing = await state.get(_TOPIC)
    existing.add_message("user", "Earlier context")
    await state.finish_turn(existing)
    alias = channel_session_chat_id(_TOPIC)
    assert alias is not None

    first_check = asyncio.Event()
    release_check = asyncio.Event()
    original_check = runtime.channel._commands._channel_generation
    calls_to_check = 0

    async def slow_channel_generation(key: str) -> str | None:
        nonlocal calls_to_check
        calls_to_check += 1
        if calls_to_check == 1:
            first_check.set()
            await release_check.wait()
        return await original_check(key)

    with monkeypatch.context() as mp:
        mp.setattr(runtime.channel._commands, "_channel_generation", slow_channel_generation)
        retry_one = asyncio.create_task(runtime.frame("message", alias, content="Once", webui=True, turn_id="dup-1"))
        await asyncio.wait_for(first_check.wait(), timeout=3)
        retry_two = asyncio.create_task(runtime.frame("message", alias, content="Once", webui=True, turn_id="dup-1"))
        await asyncio.sleep(0)
        release_check.set()
        await asyncio.gather(retry_one, retry_two)
    dispatched = await asyncio.wait_for(runtime.bus.consume_inbound(), timeout=3)
    assert dispatched.content == "Once"
    assert runtime.bus.inbound_size == 0
    clear_websocket_turns(alias)

    tool_entered, release_tool = asyncio.Event(), asyncio.Event()
    list_dir_tool = runtime.loop.tools.get("list_dir")
    assert list_dir_tool is not None

    async def slow_list_dir(**_kwargs: Any) -> str:
        tool_entered.set()
        await release_tool.wait()
        return "probe-ok"

    monkeypatch.setattr(list_dir_tool, "execute", slow_list_dir)
    web_text, external_text = "Web tool prompt", "Telegram tool prompt"
    first_text, second_text = (external_text, web_text) if first_origin == "telegram" else (web_text, external_text)
    round_inputs: list[list[str]] = []

    async def generate(messages, **_kwargs):
        users = [str(row["content"]) for row in messages if row["role"] == "user"]
        round_inputs.append(users)
        if len(round_inputs) == 1:
            return LLMResponse(
                content=None,
                tool_calls=[ToolCallRequest(id="call-probe", name="list_dir", arguments={"path": "."})],
                finish_reason="tool_calls",
            )
        if len(round_inputs) == 2:
            return LLMResponse(content=f"Reply: {first_text}", finish_reason="stop")
        return LLMResponse(content=f"Reply: {second_text}", finish_reason="stop")

    monkeypatch.setattr(runtime.provider, "chat", generate)
    telegram = _TelegramIngress({"allowFrom": ["user"]}, runtime.bus)
    prompts = {
        "websocket": lambda: runtime.message(alias, web_text, turn_id="web-tool-turn"),
        "telegram": lambda: telegram.input(external_text),
    }
    second_origin = "websocket" if first_origin == "telegram" else "telegram"
    await runtime.loop._dispatch_inbound(await prompts[first_origin]())
    await asyncio.wait_for(tool_entered.wait(), timeout=3)
    await runtime.loop._dispatch_inbound(await prompts[second_origin]())
    tasks = tuple(runtime.loop._active_tasks[_TOPIC])
    release_tool.set()
    await asyncio.wait_for(asyncio.gather(*tasks), timeout=5)

    assert len(round_inputs) == 3
    assert all(second_text not in text for text in round_inputs[1])
    assert any(second_text in text for text in round_inputs[2])
    answers: dict[str, tuple[str, str]] = {}
    while runtime.bus.outbound_size:
        reply = await runtime.bus.consume_outbound()
        if reply.content.startswith("Reply:"):
            answers[reply.content] = (reply.channel, reply.chat_id)
    assert answers == {
        f"Reply: {web_text}": ("websocket", alias),
        f"Reply: {external_text}": ("telegram", _TELEGRAM_CHAT),
    }
