from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from agent.session_helpers import make_agent_loop

from nanobot.agent.loop import AgentLoop
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.manager import ChannelManager
from nanobot.channels.websocket.runtime import WebSocketChannel
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.runtime_context import RUNTIME_CONTEXT_INPUT_META, public_history_message
from nanobot.session.manager import SessionManager
from nanobot.session.webui_turns import WebuiTurnCoordinator, clear_websocket_turns
from nanobot.triggers.local_store import LocalTriggerStore
from nanobot.webui.mcp import register_nanobot_op_tools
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

    async def message(self, chat_id: str, text: str = "hello", *, turn_id: str | None = None, **fields: Any) -> InboundMessage:
        await self.channel._dispatch_envelope(
            self.connection,
            "webui-client",
            {"type": "message", "chat_id": chat_id, "content": text, "webui": True, "turn_id": turn_id, **fields},
        )
        return await self.bus.consume_inbound()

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
    loop = make_agent_loop(
        bus=bus, provider=provider, workspace=workspace,
        session_manager=sessions, model_presets={"default": ModelPresetConfig(model=provider.get_default_model())},
    )
    manager = ChannelManager(
        config, bus, session_manager=sessions, webui_static_dist=False,
        config_path=root / "config.json",
    )
    channel = manager.channels["websocket"]
    assert isinstance(channel, WebSocketChannel)
    connection = _Connection()
    channel._webui_connections.add(connection)
    try:
        yield _Runtime(bus, sessions, loop, channel, connection, provider)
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
    # Routed session execution isolates per-chat sessions and marks webui metadata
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

    # Agent can name its chat via builtin MCP op tools
    async with _open_runtime(tmp_path / "mcp-rename") as runtime:
        register_nanobot_op_tools(runtime.loop.tools, runtime.sessions, runtime.bus)
        tool = "mcp_nanobot_op_rename_session"
        calls = iter([
            ToolCallRequest(id="discover", name="tool_search", arguments={"query": tool}),
            ToolCallRequest(id="rename", name="call_tool", arguments={"name": tool, "arguments": {"title": "Book exchange"}}),
        ])

        async def chat(messages, **kwargs):
            if call := next(calls, None):
                return LLMResponse(content=None, tool_calls=[call], finish_reason="tool_calls")
            return LLMResponse(content="Here is an invitation.", finish_reason="stop")

        with monkeypatch.context() as mp:
            mp.setattr(runtime.provider, "chat", chat)
            key = "websocket:books"
            await runtime.execute(await runtime.message("books", "Help me plan a book exchange"))
            await runtime.execute(await runtime.message("books", "Shorten the invitation"))
            session = await runtime.sessions.state.read(key)
            assert session is not None
            first, follow_up = [row for row in session.messages if row["role"] == "user"]
            assert session.metadata["title"] == "Book exchange"
            assert tool in first["content"]
            assert '"Book exchange"' in follow_up["content"]
            assert public_history_message(follow_up)["content"] == "Shorten the invitation"

    # Preset draft appears in session history only after the first real prompt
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

    # Existing session preview ignores picker switches but includes typed /model commands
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
    # New-chat trigger control is delivered without creating conversation history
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
        # The idle session worker emits a separate turn_end. Neither it nor the receipt is history.
        assert any(e["event"] == "turn_end" for e in frames)
        assert runtime.sessions.project_history(msg.session_key, lambda history: build_webui_thread_response(
            msg.session_key, history=history,
        )) is None
        session = runtime.sessions.read_session_snapshot(msg.session_key)
        assert session is not None and session.messages == [] and session.metadata["workspace_scope"] == scope
        row, = list_webui_sessions(runtime.sessions)
        assert not row["preview"] and not row["title"]
        assert runtime.provider.calls == 0

    # Trigger receipt during an active stream does not complete or replace its owner turn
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

        thread = runtime.sessions.project_history(msg.session_key, lambda history: build_webui_thread_response(
            msg.session_key, history=history,
        ))
        assert thread and all(e.get("turn_id") == "owner" for e in thread["events"])
        assert any(e.get("text") == "First answer" for e in thread["events"])
        assert [e["turn_id"] for e in thread["events"] if e["event"] == "turn_end"] == ["owner"]


async def test_session_admission_rejection_rollback_and_temporary_chat_generation(
    history, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Replaced execution sessions (reset or deleted) reject already-accepted input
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

    # Failed transport admission removes newly created sessions
    async with _open_runtime(tmp_path / "failed-admission") as runtime:
        async def reject(message: InboundMessage) -> None:
            raise RuntimeError("queue unavailable")

        with monkeypatch.context() as mp:
            mp.setattr(runtime.bus, "publish_inbound", reject)
            with pytest.raises(RuntimeError, match="queue unavailable"):
                await runtime.message("chat-rejected")
            assert await runtime.sessions.state.list_sessions() == []

    # Temporary chat retains its own generation and drops queued input after discard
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


async def test_active_dialogues_access_ordering_restart_and_expiry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Shared active dialogue ordering and denial of untrusted, transient, or archived keys
    async with _open_runtime(tmp_path / "active-dialogues") as runtime:
        channel, first, second, generic = runtime.channel, runtime.connection, _Connection(), _Connection()
        channel._webui_connections.add(second)
        key = 'websocket:shared'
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
            await command(second, 'update_active_dialogue', key=key, queued=True)
            await command(second, 'get_active_dialogues')
            assert await take(second, 'active_dialogues') == changed
            await command(first, 'new_temporary_chat')
            temporary = await take(first, 'attached')
            await runtime.sessions.state.update_metadata('websocket:private', {'session_type': 'subagent'}, create_if_missing=True)
            for foreign in ['websocket:missing', 'websocket:private', f"websocket:{temporary['chat_id']}"]:
                await command(second, 'update_active_dialogue', key=foreign, viewed=True)
                assert (await take(second, 'error'))['detail'] == 'active_dialogue_unavailable'
            await command(first, 'webui_request', request_id='archive', action='sessions.archive',
                          payload={'keys': [key], 'archived': True})
            assert (await take(first, 'webui_response'))['ok']
            assert (await take(second, 'active_dialogues'))['rows'] == []
            await command(second, 'update_active_dialogue', key=key, viewed=True)
            assert (await take(second, 'error'))['detail'] == 'active_dialogue_unavailable'
            assert not generic.sent
        finally:
            await channel._cleanup_connection(second)
            await channel._cleanup_connection(generic)

    # Panel persistence across restart, no wide catalog scans, expiry and readmission ordering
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
