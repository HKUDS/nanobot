import asyncio
import json
from contextlib import suppress
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from urllib.parse import quote

import pytest
from agent.session_helpers import make_agent_loop
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.providers.base import GenerationSettings, LLMProvider, LLMResponse, ToolCallRequest
from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY, build_workspace_scope
from nanobot.session.manager import SessionManager, SessionPolicy
from nanobot.session.types import PARENT_SESSION_KEY, SESSION_TYPE_KEY
from nanobot.session.webui_turns import WebuiTurnCoordinator, WebuiTurnRoutePolicy
from nanobot.utils.llm_runtime import LLMRuntime
from nanobot.webui.active_dialogue_feed import ActiveDialogueFeed
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.inbound_commands import WebUICommandRouter
from nanobot.webui.outbound_delivery import WebUIOutboundDelivery


class _FakeConnection:
    remote_address = ("127.0.0.1", 12345)


class _Harness:
    def __init__(self, tmp_path, provider):
        self.workspace = tmp_path / "workspace"
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.bus = MessageBus()
        self.sessions = SessionManager(self.workspace, sessions_root=tmp_path / "sessions")
        route_policy = WebuiTurnRoutePolicy(self.sessions)
        self.loop = make_agent_loop(
            bus=self.bus,
            provider=provider,
            workspace=self.workspace,
            model="test-model",
            session_manager=self.sessions,
            turn_delivery_factory=TurnDeliveryFactory(
                self.bus, route_policy=route_policy, route_admission=route_policy.admit,
            ),
        )
        self.coordinator = WebuiTurnCoordinator(self.bus, self.sessions)
        self.gateway = build_gateway_services(
            config=WebSocketConfig(),
            bus=self.bus,
            session_manager=self.sessions,
            static_dist_path=None,
            workspace_path=self.workspace,
            default_restrict_to_workspace=True,
            config_path=tmp_path / "config.json",
            runtime_model_name="test-model",
            runtime_surface="gateway",
            runtime_capabilities_overrides=None,
            subagent_manager=self.loop.subagents,
            discard_session=self.loop.discard_session,
        )
        self.connection = _FakeConnection()
        self.gateway.endpoint.webui_connections.add(self.connection)
        self.sent_events: list[dict] = []
        self.subs: dict[str, set] = {}

        harness = self

        class _Transport:
            def is_allowed(self, sender_id: str) -> bool:
                return True

            def webui_subscribers(self, chat_id: str):
                return tuple(harness.subs.get(chat_id, ()))

            def webui_recipients(self, audience):
                if isinstance(audience, str):
                    return (harness.connection,)
                return tuple(harness.subs.get(audience.chat_id, ()))

            def webui_connection_chats(self, connection):
                return tuple(cid for cid, members in harness.subs.items() if connection in members)

            def webui_attach(self, connection, chat_id: str) -> None:
                harness.subs.setdefault(chat_id, set()).add(connection)

            def webui_detach(self, connection, chat_id: str) -> None:
                harness.subs.get(chat_id, set()).discard(connection)

            def webui_clear_connection_default(self, connection) -> None:
                pass

            async def webui_send_event(self, connection, event: str, **fields) -> None:
                harness.sent_events.append({"event": event, **fields})

            async def webui_send_raw(self, connection, raw: str, *, label: str = "", on_sent=None) -> None:
                harness.sent_events.append(json.loads(raw))
                if on_sent:
                    on_sent()

            async def webui_dispatch_message(
                self, *, sender_id, chat_id, content, media, metadata, is_dm,
                require_existing_session, session_generation, session_key=None,
            ) -> None:
                await harness.bus.publish_inbound(InboundMessage(
                    channel="websocket",
                    sender_id=sender_id,
                    chat_id=chat_id,
                    content=content,
                    media=media or [],
                    metadata=metadata,
                    session_key_override=session_key,
                    session_generation=session_generation,
                    require_existing_session=require_existing_session,
                ))

        self.transport = _Transport()
        self.dialogues = ActiveDialogueFeed(
            self.sessions,
            tmp_path / "active-dialogues.json",
            self.gateway.endpoint.webui_connections,
            self.transport.webui_send_event,
        )
        self.outbound = WebUIOutboundDelivery(
            self.transport,
            media=self.gateway.media,
            transcripts=self.gateway.transcripts,
            temporary_chats=self.gateway.temporary_chats,
            session_projection=self.gateway.session_projection,
            dialogues=self.dialogues,
        )
        self.router = WebUICommandRouter(
            self.transport, self.gateway, outbound=self.outbound, dialogues=self.dialogues,
        )
        token = self.gateway.tokens.issue_api_token(60)
        self.headers = Headers({"Authorization": f"Bearer {token}"})
        self._outbound_task: asyncio.Task[None] | None = None
        self._loop_task: asyncio.Task[None] | None = None
        self._unsub = None

    async def start(self, *, run_loop: bool = False) -> None:
        self._unsub = self.coordinator.subscribe()
        self._outbound_task = asyncio.create_task(self._pump_outbound())
        if run_loop:
            self._loop_task = asyncio.create_task(self.loop.run())

    async def _pump_outbound(self) -> None:
        while True:
            msg = await self.bus.consume_outbound()
            if msg.channel == "websocket":
                await self.outbound.deliver((msg,))

    async def drain_outbound(self) -> None:
        await self.bus.drain()
        for _ in range(40):
            if self.bus.outbound_size == 0:
                await asyncio.sleep(0.01)
                if self.bus.outbound_size == 0:
                    return
            await asyncio.sleep(0.01)

    async def close(self) -> None:
        if self._loop_task is not None:
            self.loop.stop()
            self._loop_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._loop_task
        await self.router.close()
        await self.loop.aclose()
        await self.drain_outbound()
        if self._outbound_task is not None:
            self._outbound_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._outbound_task
        if self._unsub is not None:
            self._unsub()


@pytest.mark.asyncio
async def test_webui_task_access_and_targeted_idempotent_cancel(tmp_path):
    provider = MagicMock(spec=LLMProvider)
    provider.provider_name = "test"
    provider.generation = GenerationSettings()
    bus = MessageBus()
    sessions = SessionManager(tmp_path)
    loop = make_agent_loop(bus=bus, provider=provider, workspace=tmp_path, model="test", session_manager=sessions)
    manager = loop.subagents
    runtime = LLMRuntime.capture(provider, "test", context_window_tokens=128000)
    gateway = build_gateway_services(
        config=WebSocketConfig(), bus=bus, session_manager=sessions,
        static_dist_path=None, workspace_path=tmp_path, default_restrict_to_workspace=True,
        config_path=tmp_path / "config.json", runtime_model_name=None,
        runtime_surface="gateway", runtime_capabilities_overrides=None,
        subagent_manager=manager,
    )
    connection = SimpleNamespace(remote_address=("127.0.0.1", 12345))
    token = gateway.tokens.issue_api_token(60)
    headers = Headers({"Authorization": f"Bearer {token}"})
    entered = asyncio.Queue()

    async def blocked(spec):
        await entered.put(True)
        await asyncio.Event().wait()

    loop.runner.run = blocked
    try:
        for owner in ("websocket:a", "websocket:a", "websocket:b"):
            await manager.spawn("work", session_key=owner, runtime=runtime)
            await asyncio.wait_for(entered.get(), timeout=2)
        first, sibling = manager.statuses_for_session("websocket:a")
        foreign, = manager.statuses_for_session("websocket:b")
        path = f"/api/sessions/{quote('websocket:a', safe='')}/subagents"
        denied = await gateway.http.dispatch(connection, Request(path, Headers()))
        assert denied.status_code == 401
        response = await gateway.http.dispatch(connection, Request(path, headers))
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        tasks = json.loads(response.body)["tasks"]
        assert {task["task_id"] for task in tasks} == {first, sibling}
        assert all(task["state"] == "running" and "owner" not in task for task in tasks)

        http_stop = await gateway.http.dispatch(
            connection, Request("/api/webui/subagents/cancel", headers),
        )
        assert http_stop.status_code == 405
        errors = []
        for task_id in (foreign, "missing"):
            result = await gateway.http.dispatch_webui_mutation(
                connection, "subagent.cancel", {"session_key": "websocket:a", "task_id": task_id},
            )
            assert result.status_code == 404
            errors.append(result.message)
        assert errors == ["task unavailable", "task unavailable"]
        assert manager.check(foreign, "websocket:b").state == "running"

        for _ in range(2):
            result = await gateway.http.dispatch_webui_mutation(
                connection, "subagent.cancel", {"session_key": "websocket:a", "task_id": first},
            )
            assert result.status_code == 200
            assert result.result is not None
            assert result.result["state"] == "cancelled"
        assert manager.check(sibling, "websocket:a").state == "running"
        assert manager.check(foreign, "websocket:b").state == "running"
        assert bus.inbound_size == 1
        refreshed = await gateway.http.dispatch(connection, Request(path, headers))
        assert {t["task_id"]: t["state"] for t in json.loads(refreshed.body)["tasks"]} == {
            first: "cancelled", sibling: "running",
        }
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_webui_subagent_promote_privacy_provenance_and_parent_delete(tmp_path):
    provider = MagicMock(spec=LLMProvider)
    provider.provider_name = "test"
    provider.generation = GenerationSettings()
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Audit findings"))

    h = _Harness(tmp_path, provider)
    project = tmp_path / "project"
    project.mkdir()
    scope = build_workspace_scope(project, "restricted", source_channel="websocket")
    await h.sessions.state.open_with_metadata("websocket:parent", {
        "webui": True,
        "title": "Main plan",
        WORKSPACE_SCOPE_METADATA_KEY: scope.metadata(),
    })
    await h.sessions.state.set_policy("websocket:parent", SessionPolicy(disabled_tools=frozenset({"exec"})))
    await h.sessions.state.open_with_metadata("websocket:other", {"webui": True})
    await h.start()
    try:
        runtime = h.loop.llm_runtime()
        # Spawn two children: one we will promote, one we will keep private.
        await h.loop.subagents.spawn(
            "Audit the module",
            label="Audit task",
            origin_channel="websocket",
            origin_chat_id="parent",
            session_key="websocket:parent",
            origin_turn_id="turn-parent-1",
            workspace_scope=scope,
            runtime=runtime,
        )
        await h.loop.subagents.spawn(
            "Private scratch check",
            label="Private task",
            origin_channel="websocket",
            origin_chat_id="parent",
            session_key="websocket:parent",
            origin_turn_id="turn-parent-1",
            workspace_scope=scope,
            runtime=runtime,
        )
        await asyncio.gather(*h.loop.subagents._running_tasks.values(), return_exceptions=True)
        await h.drain_outbound()

        statuses = h.loop.subagents.statuses_for_session("websocket:parent")
        done_id = next(tid for tid, st in statuses.items() if st.label == "Audit task")
        private_id = next(tid for tid, st in statuses.items() if st.label == "Private task")
        done_key = f"websocket:{done_id}"
        private_key = f"websocket:{private_id}"

        announces = []
        while h.bus.inbound_size:
            announces.append(await h.bus.consume_inbound())
        assert any(f"session_key: {done_key}" in msg.content and "read_session" in msg.content for msg in announces)

        # Before promotion, private websocket:<task_id> is blocked from all direct WebUI HTTP/WS access.
        for path in (
            f"/api/sessions/{quote(done_key, safe='')}/webui-thread",
            f"/api/sessions/{quote(done_key, safe='')}/context",
            f"/api/sessions/{quote(done_key, safe='')}/subagents",
        ):
            resp = await h.gateway.http.dispatch(h.connection, Request(path, h.headers))
            assert resp.status_code == 404, f"expected 404 for {path}, got {resp.status_code}"

        for action, payload in (
            ("sessions.archive", {"keys": [done_key], "archived": True}),
            ("session.delete", {"key": done_key}),
            ("subagent.promote", {"session_key": "websocket:other", "task_id": done_id}),
        ):
            res = await h.gateway.http.dispatch_webui_mutation(h.connection, action, payload)
            assert res.status_code == 404

        h.sent_events.clear()
        await h.router.dispatch(h.connection, "client-1", {"type": "attach", "chat_id": done_id})
        assert h.sent_events[-1]["event"] == "error" and h.sent_events[-1]["detail"] == "session_unavailable"

        h.sent_events.clear()
        await h.router.dispatch(h.connection, "client-1", {
            "type": "message", "chat_id": done_id, "content": "Sneak in", "turn_id": "t-deny", "webui": True,
        })
        assert h.sent_events[-1]["event"] == "error" and h.sent_events[-1]["detail"] == "session_unavailable"

        h.sent_events.clear()
        await h.router.dispatch(h.connection, "client-1", {
            "type": "set_workspace_scope", "chat_id": done_id, "project_path": str(project), "access_mode": "restricted",
        })
        assert h.sent_events[-1]["event"] == "error" and h.sent_events[-1]["detail"] == "session_unavailable"

        edit_res = await h.router.execute_webui_request(
            h.connection, "chat.edit", {"chat_id": done_id, "user_index": 0, "content": "hack"},
        )
        assert edit_res.status == 409

        # Subscribe to ActiveDialogueFeed before promoting.
        await h.router.dispatch(h.connection, "client-1", {"type": "get_active_dialogues"})
        h.sent_events.clear()

        # Promote through WebUICommandRouter (same path as clicking "Open in chat").
        await h.router.dispatch(h.connection, "client-1", {
            "type": "webui_request",
            "request_id": "req-promote-1",
            "action": "subagent.promote",
            "payload": {"session_key": "websocket:parent", "task_id": done_id},
        })
        await asyncio.gather(*list(h.router.request_tasks.values()), return_exceptions=True)

        promote_resp = next(ev for ev in h.sent_events if ev.get("event") == "webui_response")
        assert promote_resp["ok"] is True
        assert promote_resp["result"]["chat_id"] == done_id
        assert promote_resp["result"]["session_key"] == done_key
        assert promote_resp["result"]["parent_session_key"] == "websocket:parent"
        assert promote_resp["result"]["task"]["task_id"] == done_id

        # Promoted subagent appears immediately in ActiveDialogues.
        dialogue_pushes = [ev for ev in h.sent_events if ev.get("event") == "active_dialogues"]
        assert dialogue_pushes
        assert done_key in [row["key"] for row in dialogue_pushes[-1]["rows"]]
        assert private_key not in [row["key"] for row in dialogue_pushes[-1]["rows"]]

        # Repeating promote is idempotent and preserves custom title.
        await h.sessions.state.update_metadata(done_key, {"title": "Renamed audit"})
        promoted_again = await h.gateway.http.dispatch_webui_mutation(
            h.connection, "subagent.promote", {"session_key": "websocket:parent", "task_id": done_id},
        )
        assert promoted_again.status_code == 200
        assert promoted_again.result["session_key"] == done_key

        saved = await h.sessions.state.read(done_key)
        assert saved is not None
        assert SESSION_TYPE_KEY not in saved.metadata
        assert saved.metadata[PARENT_SESSION_KEY] == "websocket:parent"
        assert saved.metadata["title"] == "Renamed audit"
        assert saved.metadata[WORKSPACE_SCOPE_METADATA_KEY] == scope.metadata()
        assert isinstance(saved.metadata.get("session_handle"), str)
        assert [m["content"] for m in saved.messages] == ["Audit the module", "Audit findings"]

        # Parent's windowed subagent query still finds both children via the v2 partial index.
        window_resp = await h.gateway.http.dispatch(
            h.connection,
            Request(f"/api/sessions/{quote('websocket:parent', safe='')}/subagents?scope=window&turn_id=turn-parent-1", h.headers),
        )
        assert window_resp.status_code == 200
        assert {t["task_id"] for t in json.loads(window_resp.body)["tasks"]} == {done_id, private_id}

        # /api/sessions exposes promoted subagent as a native websocket chat with parent provenance (no kind="subagent").
        list_resp = await h.gateway.http.dispatch(h.connection, Request("/api/sessions", h.headers))
        assert list_resp.status_code == 200
        rows = {row["key"]: row for row in json.loads(list_resp.body)["sessions"]}
        assert done_key in rows and private_key not in rows
        sub_row = rows[done_key]
        assert "kind" not in sub_row
        assert sub_row["parent_session_key"] == "websocket:parent"
        assert sub_row["parent_handle"] == rows["websocket:parent"]["handle"]["name"]
        assert sub_row["handle"]["name"] == saved.metadata["session_handle"]
        assert sub_row["workspace_scope"]["project_path"] == str(project)
        assert isinstance(sub_row["conversation_activity_ms"], int) and sub_row["conversation_activity_ms"] > 0

        # workbench-keys includes promoted subagent and hides private sibling.
        wb_resp = await h.gateway.http.dispatch(h.connection, Request("/api/sessions?view=workbench-keys", h.headers))
        wb_keys = json.loads(wb_resp.body)["keys"]
        assert done_key in wb_keys and private_key not in wb_keys

        # Deleting parent deletes unpromoted private sibling but PRESERVES promoted subagent_chat!
        del_parent = await h.gateway.http.dispatch_webui_mutation(
            h.connection, "session.delete", {"key": "websocket:parent"},
        )
        assert del_parent.status_code == 200 and del_parent.result == {"deleted": True}
        assert await h.sessions.state.read("websocket:parent") is None
        assert await h.sessions.state.read(private_key) is None
        assert await h.sessions.state.read(done_key) is not None
    finally:
        await h.close()


@pytest.mark.asyncio
async def test_webui_promoted_subagent_agent_loop_native_tools_steer_followup_and_stop(tmp_path):
    provider = MagicMock(spec=LLMProvider)
    provider.provider_name = "test"
    provider.generation = GenerationSettings()

    pipe_call_id = "call_ca4d340e45dc42b395809d7229d2daa8|fc_0d1d0f11abe24e9b016b1e90f7550887"
    tool_done = asyncio.Event()
    release_round2 = asyncio.Event()
    round2_messages: list[dict] = []
    call_idx = 0

    async def model_chat(*, messages, on_content_delta=None, **kwargs):
        nonlocal call_idx
        call_idx += 1
        if call_idx == 1:
            return LLMResponse(
                content="Reading config first.",
                reasoning_content="Need to inspect notes.txt.",
                tool_calls=[ToolCallRequest(
                    id=pipe_call_id,
                    name="read_file",
                    arguments={"path": "notes.txt"},
                )],
            )
        if call_idx == 2:
            tool_done.set()
            await release_round2.wait()
            round2_messages.extend(messages)
            if on_content_delta is not None:
                await on_content_delta("Found alpha and steered beta.")
            return LLMResponse(content="Found alpha and steered beta.")
        # Idle follow-up turn on the promoted session
        if on_content_delta is not None:
            await on_content_delta("Follow-up answered.")
        return LLMResponse(content="Follow-up answered.")

    provider.chat_stream_with_retry = AsyncMock(side_effect=model_chat)
    h = _Harness(tmp_path, provider)
    (h.workspace / "notes.txt").write_text("alpha contents", encoding="utf-8")
    await h.sessions.state.open_with_metadata("websocket:parent", {"webui": True, "title": "Parent"})
    await h.start(run_loop=True)
    try:
        runtime = h.loop.llm_runtime()
        await h.loop.subagents.spawn(
            "Inspect notes.txt",
            label="Inspect notes",
            origin_channel="websocket",
            origin_chat_id="parent",
            session_key="websocket:parent",
            runtime=runtime,
        )
        await asyncio.wait_for(tool_done.wait(), timeout=5)
        await h.drain_outbound()
        task_id, = h.loop.subagents.statuses_for_session("websocket:parent")
        child_key = f"websocket:{task_id}"

        # 1. Even BEFORE promotion, the parent drawer /subagents/{task_id}/webui-thread
        #    serves rich native history_entries with tool_hint (arguments + result + pipe call_id).
        drawer_resp = await h.gateway.http.dispatch(
            h.connection,
            Request(f"/api/sessions/{quote('websocket:parent', safe='')}/subagents/{task_id}/webui-thread", h.headers),
        )
        assert drawer_resp.status_code == 200
        drawer_body = json.loads(drawer_resp.body)
        assert drawer_body["active_turn_id"]
        drawer_tools = [ev for ev in drawer_body["events"] if ev.get("kind") in {"tool_hint", "progress"}]
        assert any(
            te.get("call_id") == pipe_call_id and te.get("name") == "read_file" and te.get("phase") == "end"
            for ev in drawer_tools
            for te in ev.get("tool_events", [])
        )

        # 2. Promote WHILE RUNNING — task keeps running without interruption.
        promoted = await h.gateway.http.dispatch_webui_mutation(
            h.connection, "subagent.promote", {"session_key": "websocket:parent", "task_id": task_id},
        )
        assert promoted.status_code == 200
        assert promoted.result["chat_id"] == task_id
        assert promoted.result["session_key"] == child_key
        assert h.loop.subagents.check(task_id, "websocket:parent").state == "running"

        # 3. Attach via WebSocket and steer mid-turn using normal AgentLoop PendingInputs!
        h.sent_events.clear()
        await h.router.dispatch(h.connection, "client-1", {"type": "attach", "chat_id": task_id, "include_streams": True})
        assert any(ev["event"] == "attached" and ev["chat_id"] == task_id for ev in h.sent_events)

        await h.router.dispatch(h.connection, "client-1", {
            "type": "message",
            "chat_id": task_id,
            "content": "Also check beta",
            "turn_id": "turn-steer-1",
            "webui": True,
        })
        # Wait deterministically until AgentLoop._dispatch_inbound enqueues the steer into the active SessionInbox.
        async with asyncio.timeout(5):
            while (inbox := h.loop._pending_queues.get(child_key)) is None or inbox.empty():
                await asyncio.sleep(0.01)
        release_round2.set()
        await asyncio.gather(*h.loop.subagents._running_tasks.values(), return_exceptions=True)
        async with asyncio.timeout(5):
            while child_key in h.loop._pending_queues:
                await asyncio.sleep(0.01)
        await h.drain_outbound()

        # The steer arrived in the same turn or right after; verify native WebUI thread has full tool calls + answer!
        thread_resp = await h.gateway.http.dispatch(
            h.connection, Request(f"/api/sessions/{quote(child_key, safe='')}/webui-thread", h.headers),
        )
        assert thread_resp.status_code == 200
        events = json.loads(thread_resp.body)["events"]
        assert any(ev["event"] == "user_message" and ev["text"] == "Inspect notes.txt" for ev in events)
        tool_events = [
            te
            for ev in events
            if ev.get("kind") in {"tool_hint", "progress"}
            for te in ev.get("tool_events", [])
        ]
        assert any(
            te.get("call_id") == pipe_call_id
            and te.get("name") == "read_file"
            and te.get("arguments") == {"path": "notes.txt"}
            and "alpha contents" in str(te.get("result", ""))
            for te in tool_events
        )
        assert any(
            ev.get("event") in {"stream_end", "message"} and "Found alpha and steered beta." in str(ev.get("text", ""))
            for ev in events
        )
        assert any(ev.get("event") == "turn_end" and isinstance(ev.get("latency_ms"), int) for ev in events)

        # 4. Send an idle follow-up turn via normal WebSocket message -> executes natively in AgentLoop.
        h.sent_events.clear()
        await h.router.dispatch(h.connection, "client-1", {
            "type": "message",
            "chat_id": task_id,
            "content": "Now summarize in one line",
            "turn_id": "turn-followup-2",
            "webui": True,
        })
        # Wait for the follow-up turn to finish.
        for _ in range(100):
            if any(ev.get("event") == "turn_end" and ev.get("turn_id") == "turn-followup-2" for ev in h.sent_events):
                break
            await asyncio.sleep(0.02)
        await h.drain_outbound()
        assert any(ev.get("event") == "turn_end" and ev.get("turn_id") == "turn-followup-2" for ev in h.sent_events)
        final_session = await h.sessions.state.read(child_key)
        assert final_session is not None
        assert any(m.get("content") == "Follow-up answered." for m in final_session.messages)

        # 5. /stop on a running promoted subagent cancels cleanly through AgentLoop.
        stop_entered = asyncio.Event()

        async def hang_model(**_kwargs):
            stop_entered.set()
            await asyncio.Event().wait()

        provider.chat_stream_with_retry = AsyncMock(side_effect=hang_model)
        await h.loop.subagents.spawn(
            "Long running job",
            label="Long job",
            origin_channel="websocket",
            origin_chat_id="parent",
            session_key="websocket:parent",
            runtime=runtime,
        )
        await asyncio.wait_for(stop_entered.wait(), timeout=5)
        stop_id = next(tid for tid in h.loop.subagents.statuses_for_session("websocket:parent") if tid != task_id)
        stop_promoted = await h.gateway.http.dispatch_webui_mutation(
            h.connection, "subagent.promote", {"session_key": "websocket:parent", "task_id": stop_id},
        )
        assert stop_promoted.status_code == 200
        await h.router.dispatch(h.connection, "client-1", {
            "type": "message", "chat_id": stop_id, "content": "/stop", "turn_id": "turn-stop", "webui": True,
        })
        await asyncio.wait_for(
            asyncio.gather(*list(h.loop.subagents._running_tasks.values()), return_exceptions=True),
            timeout=5,
        )
        assert h.loop.subagents.check(stop_id, "websocket:parent").state == "cancelled"

        # 6. Promoted subagent can be deleted cleanly via session.delete.
        deleted = await h.gateway.http.dispatch_webui_mutation(
            h.connection, "session.delete", {"key": child_key},
        )
        assert deleted.status_code == 200 and deleted.result == {"deleted": True}
        assert await h.sessions.state.read(child_key) is None
    finally:
        release_round2.set()
        await h.close()
