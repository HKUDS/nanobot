from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from agent.session_helpers import make_agent_loop, stop_loop
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.session.manager import Session
from nanobot.session.session_handles import SessionHandleResolver
from nanobot.session.webui_turns import WebuiTurnCoordinator, WebuiTurnRoutePolicy
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.history import fact_from_record
from nanobot.webui.mcp import register_nanobot_op_tools


class _StaticProvider(LLMProvider):
    def __init__(self, handler: Any) -> None:
        super().__init__(api_key=None, api_base=None, provider_name="test")
        self._handler = handler

    def get_default_model(self) -> str:
        return "test-model"

    async def chat(self, messages: list[dict[str, Any]], **_kwargs: Any) -> LLMResponse:
        res = self._handler(messages)
        if asyncio.iscoroutine(res):
            return await res
        return res


@pytest.mark.asyncio
async def test_webui_subagent_privacy_promote_and_session_list_provenance(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    bus = MessageBus()
    child_done = asyncio.Event()
    parent_wakeup = asyncio.Event()
    child_step = 0

    def handle(messages: list[dict[str, Any]]) -> LLMResponse:
        nonlocal child_step
        last_user = next((m["content"] for m in reversed(messages) if m.get("role") == "user"), "")
        if "Draft summary" in str(last_user):
            child_step += 1
            if child_step == 1:
                return LLMResponse(
                    content=None,
                    tool_calls=[
                        ToolCallRequest(
                            id="call_search_rename",
                            name="tool_search",
                            arguments={"query": "rename"},
                        )
                    ],
                )
            if child_step == 2:
                return LLMResponse(
                    content=None,
                    tool_calls=[
                        ToolCallRequest(
                            id="call_rename",
                            name="call_tool",
                            arguments={
                                "name": "mcp_nanobot_op_rename_session",
                                "arguments": {"title": "Drafted Summary"},
                            },
                        )
                    ],
                )
            child_done.set()
            return LLMResponse(content="Summary complete.")
        if "[Subagent" in str(last_user):
            parent_wakeup.set()
        return LLMResponse(content="Parent ok.")

    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    loop = make_agent_loop(
        workspace=workspace,
        bus=bus,
        provider=_StaticProvider(handle),
    )
    register_nanobot_op_tools(loop.tools, loop.sessions, bus)
    loop.turn_delivery_factory = TurnDeliveryFactory(
        bus, route_policy=WebuiTurnRoutePolicy(loop.sessions),
    )
    coordinator = WebuiTurnCoordinator(bus=bus, sessions=loop.sessions)

    gateway = build_gateway_services(
        config=WebSocketConfig(),
        bus=bus,
        session_manager=loop.sessions,
        static_dist_path=None,
        workspace_path=workspace,
        default_restrict_to_workspace=True,
        runtime_model_name=lambda: "test-model",
        runtime_surface="gateway",
        runtime_capabilities_overrides=None,
        subagent_service=loop.subagents,
    )
    channel = WebSocketChannel(WebSocketConfig(), bus, gateway=gateway)
    token = gateway.tokens.issue_api_token(60)
    headers = Headers({"Authorization": f"Bearer {token}"})
    connection = SimpleNamespace(remote_address=("127.0.0.1", 12345))

    parent_key = "websocket:parent-ui"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True, "title": "Parent Chat"})
    parent_handle = await SessionHandleResolver(loop.sessions).ahandle_for_session(parent_key)

    with coordinator.connected():
        worker = asyncio.create_task(loop.run())

        async def _pump_outbound() -> None:
            while True:
                msg = await bus.consume_outbound()
                if msg.channel == "websocket":
                    await channel.send(msg)

        outbound_pump = asyncio.create_task(_pump_outbound())
        try:
            await loop.subagents.create("Draft summary", parent_key=parent_key)
            await asyncio.wait_for(child_done.wait(), timeout=5.0)
            await asyncio.wait_for(parent_wakeup.wait(), timeout=5.0)

            # Wait until child settles, outbound transcript delivery completes, and parent wakeup finishes.
            parent_thread_events: list[dict[str, Any]] = []
            for _ in range(50):
                resp = await gateway.http.dispatch(
                    connection, Request(f"/api/sessions/{parent_key}/subagents", headers),
                )
                assert resp is not None and resp.status_code == 200
                tasks = json.loads(resp.body)["tasks"]
                if tasks and tasks[0]["state"] == "done":
                    sub_check = await gateway.http.dispatch(
                        connection,
                        Request(f"/api/sessions/{parent_key}/subagents/{tasks[0]['task_id']}/webui-thread", headers),
                    )
                    parent_check = await gateway.http.dispatch(
                        connection,
                        Request(f"/api/sessions/{parent_key}/webui-thread", headers),
                    )
                    if (
                        sub_check is not None and sub_check.status_code == 200
                        and parent_check is not None and parent_check.status_code == 200
                    ):
                        evs = json.loads(sub_check.body).get("events", [])
                        parent_thread_events = json.loads(parent_check.body).get("events", [])
                        if (
                            any("Summary complete." in str(ev.get("text", "")) for ev in evs)
                            and any("Parent ok." in str(ev.get("text", "")) for ev in parent_thread_events)
                        ):
                            break
                await asyncio.sleep(0.05)

            # Parent replay after background subagent wakeup must NOT render the internal announce as a user bubble.
            assert any("Parent ok." in str(ev.get("text", "")) for ev in parent_thread_events)
            assert not any("[Subagent 'Drafted Summary'" in str(ev.get("text", "")) for ev in parent_thread_events)

            assert len(tasks) == 1
            task = tasks[0]
            task_id = task["task_id"]
            child_key = task["session_key"]
            child_chat_id = child_key.split(":", 1)[1]
            assert task["promoted"] is False
            assert task["title"] == "Drafted Summary"
            assert task["task_description"] == "Draft summary"
            assert task["revision"] >= 2
            assert task["elapsed_seconds"] >= 0
            assert task["result"] == "Summary complete."

            # Before promotion: hidden from /api/sessions and rejected on direct HTTP & WS access,
            # while the parent-scoped subagent history endpoint returns the child's persisted thread.
            sub_thread_resp = await gateway.http.dispatch(
                connection,
                Request(f"/api/sessions/{parent_key}/subagents/{task_id}/webui-thread", headers),
            )
            assert sub_thread_resp is not None and sub_thread_resp.status_code == 200
            sub_thread_payload = json.loads(sub_thread_resp.body)
            assert any("Draft summary" in str(ev.get("text", "")) for ev in sub_thread_payload.get("events", []))
            assert any("Summary complete." in str(ev.get("text", "")) for ev in sub_thread_payload.get("events", []))

            # Non-owner parent cannot inspect another parent's subagent thread.
            other_thread_resp = await gateway.http.dispatch(
                connection,
                Request(f"/api/sessions/websocket:other-parent/subagents/{task_id}/webui-thread", headers),
            )
            assert other_thread_resp is not None and other_thread_resp.status_code == 404

            list_resp = await gateway.http.dispatch(connection, Request("/api/sessions", headers))
            assert list_resp is not None and list_resp.status_code == 200
            listed_keys = {s["key"] for s in json.loads(list_resp.body)["sessions"]}
            assert parent_key in listed_keys
            assert child_key not in listed_keys

            thread_resp = await gateway.http.dispatch(
                connection, Request(f"/api/sessions/{child_key}/webui-thread", headers),
            )
            assert thread_resp is not None and thread_resp.status_code == 404

            # Private child rejected on WebSocket attach and fork_chat.
            sent_events: list[dict[str, Any]] = []

            async def capture_send(_conn: Any, event: str, **fields: Any) -> None:
                sent_events.append({"event": event, **fields})

            monkeypatch.setattr(channel, "webui_send_event", capture_send)
            ws_conn = SimpleNamespace(remote_address=("127.0.0.1", 54321))
            await channel._commands.dispatch(ws_conn, "client-1", {"type": "attach", "chat_id": child_chat_id})
            assert sent_events[-1]["event"] == "error"
            assert sent_events[-1]["detail"] == "session_unavailable"

            await channel._commands.dispatch(
                ws_conn,
                "client-1",
                {"type": "fork_chat", "source_chat_id": child_chat_id, "before_user_index": 0},
            )
            assert sent_events[-1]["event"] == "error"
            assert sent_events[-1]["detail"] == "invalid fork source or index"

            # Promote via WebUI mutation.
            promo_result = await gateway.http.dispatch_webui_mutation(
                ws_conn,
                "subagent.promote",
                {"parent_session_key": parent_key, "task_id": task_id},
            )
            assert promo_result.status_code == 200
            assert promo_result.result["session_key"] == child_key
            assert promo_result.result["chat_id"] == child_chat_id
            assert promo_result.result["task"]["promoted"] is True

            # After promotion: appears in /api/sessions with its renamed title, parent_session_key & parent_handle.
            list_resp2 = await gateway.http.dispatch(connection, Request("/api/sessions", headers))
            assert list_resp2 is not None and list_resp2.status_code == 200
            sessions_by_key = {s["key"]: s for s in json.loads(list_resp2.body)["sessions"]}
            assert child_key in sessions_by_key
            assert sessions_by_key[child_key]["title"] == "Drafted Summary"
            assert sessions_by_key[child_key]["parent_session_key"] == parent_key
            assert sessions_by_key[child_key]["parent_handle"] == parent_handle.name

            # Direct HTTP thread read now succeeds and includes initial prompt!
            thread_resp2 = await gateway.http.dispatch(
                connection, Request(f"/api/sessions/{child_key}/webui-thread", headers),
            )
            assert thread_resp2 is not None and thread_resp2.status_code == 200
            thread_payload = json.loads(thread_resp2.body)
            assert any("Draft summary" in str(ev.get("text", "")) for ev in thread_payload.get("events", []))

            # Cancelling an already-promoted task via mutation returns 409.
            cancel_promoted = await gateway.http.dispatch_webui_mutation(
                ws_conn,
                "subagent.cancel",
                {"parent_session_key": parent_key, "task_id": task_id},
            )
            assert cancel_promoted.status_code == 409
        finally:
            outbound_pump.cancel()
            await asyncio.gather(outbound_pump, return_exceptions=True)
            await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_webui_subagents_bounds_only_terminal_scheduled_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    bus = MessageBus()
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_StaticProvider(None))
    gateway = build_gateway_services(
        config=WebSocketConfig(), bus=bus, session_manager=loop.sessions, static_dist_path=None,
        workspace_path=tmp_path, default_restrict_to_workspace=True, runtime_model_name=None,
        runtime_surface="gateway", runtime_capabilities_overrides=None, subagent_service=loop.subagents,
    )
    headers = Headers({"Authorization": f"Bearer {gateway.tokens.issue_api_token(60)}"})
    connection = SimpleNamespace(remote_address=("127.0.0.1", 12345))
    parent = "websocket:checks"
    other = "websocket:other"

    def child(
        task_id: str, created: int, state: str, *, owner: str = parent,
        scheduled: bool = True, promoted: bool = False,
    ) -> None:
        task = {"task_id": task_id, "state": state, "created_at": created}
        if scheduled:
            task["scheduled"] = True
        if state == "done":
            task["result"] = "NO_NOTIFY"
        metadata = {"parent_session_key": owner, "webui": True, "subagent_task": task}
        if not promoted:
            metadata["session_type"] = "subagent"
        loop.sessions.save(Session(key=f"websocket:{task_id}", metadata=metadata))

    try:
        for key in (parent, other):
            loop.sessions.save(Session(key=key, metadata={"webui": True}))
        child("normal", 1, "done", scheduled=False)
        child("promoted", 2, "done", promoted=True)
        child("queued", 3, "queued")
        child("running", 4, "running")
        # Write oldest last so session update order cannot substitute for task creation order.
        terminal = ("done", "incomplete", "error", "cancelled", "interrupted")
        for i in range(29, 4, -1):
            child(f"check-{i}", i, terminal[i % len(terminal)])
        child("unrelated", 30, "done", owner=other)

        resp = await gateway.http.dispatch(connection, Request(f"/api/sessions/{parent}/subagents", headers))
        assert resp is not None and resp.status_code == 200
        assert [task["task_id"] for task in json.loads(resp.body)["tasks"]] == [
            *(f"check-{i}" for i in range(29, 9, -1)), "running", "queued", "promoted", "normal",
        ]
        assert "websocket:check-5" in loop.sessions._store.child_session_keys(parent)
        for owner, status in ((parent, 200), (other, 404)):
            thread = await gateway.http.dispatch(
                connection, Request(f"/api/sessions/{owner}/subagents/check-5/webui-thread", headers),
            )
            assert thread is not None and thread.status_code == status
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_webui_subagent_cancel_mutation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    bus = MessageBus()
    started = asyncio.Event()
    release = asyncio.Event()

    async def handle(_messages: list[dict[str, Any]]) -> LLMResponse:
        started.set()
        await release.wait()
        return LLMResponse(content="done")

    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    loop = make_agent_loop(workspace=workspace, bus=bus, provider=_StaticProvider(handle))
    gateway = build_gateway_services(
        config=WebSocketConfig(),
        bus=bus,
        session_manager=loop.sessions,
        static_dist_path=None,
        workspace_path=workspace,
        default_restrict_to_workspace=True,
        runtime_model_name=lambda: "test-model",
        runtime_surface="gateway",
        runtime_capabilities_overrides=None,
        subagent_service=loop.subagents,
    )
    parent_key = "websocket:parent-cancel-ui"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})
    ws_conn = SimpleNamespace(remote_address=("127.0.0.1", 54321))

    worker = asyncio.create_task(loop.run())
    try:
        await loop.subagents.create("Long background task", parent_key=parent_key)
        await asyncio.wait_for(started.wait(), timeout=5.0)
        tasks = await loop.subagents.alist_for_parent(parent_key)
        task_id = tasks[0]["task_id"]

        result = await gateway.http.dispatch_webui_mutation(
            ws_conn,
            "subagent.cancel",
            {"parent_session_key": parent_key, "task_id": task_id},
        )
        assert result.status_code == 200
        assert result.result["task"]["state"] == "cancelled"
    finally:
        release.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_webui_delete_parent_session_with_72_subagents_succeeds(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Deleting a parent chat with 72 background subagents must not overflow SessionState's queue (500)."""
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    bus = MessageBus()
    started = 0
    all_slots_busy = asyncio.Event()
    release = asyncio.Event()

    async def handle(_messages: list[dict[str, Any]]) -> LLMResponse:
        nonlocal started
        started += 1
        if started >= 4:
            all_slots_busy.set()
        await release.wait()
        return LLMResponse(content="done")

    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    loop = make_agent_loop(workspace=workspace, bus=bus, provider=_StaticProvider(handle))
    loop.subagents.max_concurrent_subagents = 4
    loop.subagents._run_slots = asyncio.Semaphore(4)
    gateway = build_gateway_services(
        config=WebSocketConfig(),
        bus=bus,
        session_manager=loop.sessions,
        static_dist_path=None,
        workspace_path=workspace,
        default_restrict_to_workspace=True,
        runtime_model_name=lambda: "test-model",
        runtime_surface="gateway",
        runtime_capabilities_overrides=None,
        discard_session=loop.discard_session,
        subagent_service=loop.subagents,
    )
    parent_key = "websocket:parent-72-delete"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})
    ws_conn = SimpleNamespace(remote_address=("127.0.0.1", 54321))

    worker = asyncio.create_task(loop.run())
    try:
        total = 72
        for i in range(total):
            await loop.subagents.create(f"Delete task {i}", parent_key=parent_key)
        await asyncio.wait_for(all_slots_busy.wait(), timeout=5.0)

        result = await gateway.http.dispatch_webui_mutation(
            ws_conn,
            "session.delete",
            {"key": parent_key},
        )
        assert result.status_code == 200
        assert result.result == {"deleted": True}
        assert await loop.sessions.state.read_header(parent_key) is None
        assert await loop.subagents.alist_for_parent(parent_key) == []
        assert len(loop.subagents._active) == 0
    finally:
        release.set()
        await stop_loop(loop, worker, timeout=10.0)


@pytest.mark.asyncio
async def test_webui_subagent_trace_detail_route_respects_parent_ownership(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    bus = MessageBus()
    child_done = asyncio.Event()

    def handle(messages: list[dict[str, Any]]) -> LLMResponse:
        last_user = next((m["content"] for m in reversed(messages) if m.get("role") == "user"), "")
        if "Inspect large trace" in str(last_user):
            child_done.set()
            return LLMResponse(content="Audit complete.")
        return LLMResponse(content="Parent ok.")

    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    loop = make_agent_loop(
        workspace=workspace,
        bus=bus,
        provider=_StaticProvider(handle),
    )
    loop.turn_delivery_factory = TurnDeliveryFactory(
        bus, route_policy=WebuiTurnRoutePolicy(loop.sessions),
    )
    gateway = build_gateway_services(
        config=WebSocketConfig(),
        bus=bus,
        session_manager=loop.sessions,
        static_dist_path=None,
        workspace_path=workspace,
        default_restrict_to_workspace=True,
        runtime_model_name=lambda: "test-model",
        runtime_surface="gateway",
        runtime_capabilities_overrides=None,
        subagent_service=loop.subagents,
    )
    token = gateway.tokens.issue_api_token(60)
    headers = Headers({"Authorization": f"Bearer {token}"})
    connection = SimpleNamespace(remote_address=("127.0.0.1", 12345))

    parent_key = "websocket:parent-trace-detail"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True, "title": "Parent Chat"})

    worker = asyncio.create_task(loop.run())
    try:
        await loop.subagents.create("Inspect large trace", parent_key=parent_key)
        await asyncio.wait_for(child_done.wait(), timeout=5.0)
        tasks: list[dict[str, Any]] = []
        for _ in range(50):
            tasks = await loop.subagents.alist_for_parent(parent_key)
            if tasks and tasks[0]["state"] == "done":
                break
            await asyncio.sleep(0.05)
        assert len(tasks) == 1 and tasks[0]["state"] == "done"
        task_id = tasks[0]["task_id"]
        child_key = tasks[0]["session_key"]
        child_chat_id = child_key.split(":", 1)[1]
        big_trace = f'exec({json.dumps({"command": "x" * 40_000})})'
        await loop.sessions.state.append_history(
            child_key,
            [
                fact_from_record({
                    "event": "user",
                    "chat_id": child_chat_id,
                    "text": "Inspect large trace",
                    "created_at_ms": 1_000,
                }),
                fact_from_record({
                    "event": "message",
                    "chat_id": child_chat_id,
                    "kind": "progress",
                    "text": big_trace,
                    "created_at_ms": 1_100,
                }),
                fact_from_record({
                    "event": "message",
                    "chat_id": child_chat_id,
                    "text": "Audit complete.",
                    "created_at_ms": 1_200,
                }),
                fact_from_record({
                    "event": "turn_end",
                    "chat_id": child_chat_id,
                    "created_at_ms": 1_300,
                }),
            ],
            expected_generation=None,
        )

        sub_thread_resp = await gateway.http.dispatch(
            connection,
            Request(f"/api/sessions/{parent_key}/subagents/{task_id}/webui-thread", headers),
        )
        assert sub_thread_resp is not None and sub_thread_resp.status_code == 200
        sub_events = json.loads(sub_thread_resp.body)["events"]
        trace_event = next(e for e in sub_events if e.get("kind") == "progress" and e.get("trace_detail"))
        ref = trace_event["trace_detail"]["ref"]

        # Parent-scoped subagent trace-detail route succeeds for unpromoted private child session.
        detail_resp = await gateway.http.dispatch(
            connection,
            Request(
                f"/api/sessions/{parent_key}/subagents/{task_id}/webui-thread/trace-detail?ref={ref}",
                headers,
            ),
        )
        assert detail_resp is not None and detail_resp.status_code == 200
        detail_payload = json.loads(detail_resp.body)
        assert detail_payload["message_id"] == trace_event["projection_id"]
        assert detail_payload["events"][0]["text"] == big_trace

        # Direct child session trace-detail route stays private (404) before promotion.
        direct_resp = await gateway.http.dispatch(
            connection,
            Request(f"/api/sessions/{child_key}/webui-thread/trace-detail?ref={ref}", headers),
        )
        assert direct_resp is not None and direct_resp.status_code == 404

        # Non-owner parent cannot read another parent's subagent trace detail.
        other_resp = await gateway.http.dispatch(
            connection,
            Request(
                f"/api/sessions/websocket:other-parent/subagents/{task_id}/webui-thread/trace-detail?ref={ref}",
                headers,
            ),
        )
        assert other_resp is not None and other_resp.status_code == 404
    finally:
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_prune_scheduled_subagents_keeps_newest_and_preserves_promoted_active_normal(
    tmp_path: Path,
) -> None:
    bus = MessageBus()
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_StaticProvider(None))
    parent = "websocket:checks"
    other = "websocket:other"

    def save_child(
        task_id: str,
        created: float,
        state: str,
        *,
        owner: str = parent,
        scheduled: bool = True,
        promoted: bool = False,
    ) -> None:
        task: dict[str, Any] = {"task_id": task_id, "state": state, "created_at": created}
        if scheduled:
            task["scheduled"] = True
        metadata: dict[str, Any] = {"parent_session_key": owner, "webui": True, "subagent_task": task}
        if not promoted:
            metadata["session_type"] = "subagent"
        loop.sessions.save(Session(key=f"websocket:{task_id}", metadata=metadata))

    try:
        for key in (parent, other):
            loop.sessions.save(Session(key=key, metadata={"webui": True}))
        save_child("normal", 1.0, "done", scheduled=False)
        save_child("promoted", 2.0, "done", promoted=True)
        save_child("queued", 3.0, "queued")
        save_child("running", 4.0, "running")
        terminal = ("done", "incomplete", "error", "cancelled", "interrupted")
        # Save oldest last so updated_at order differs from task created_at order.
        for i in range(34, 4, -1):
            save_child(f"check-{i}", float(i), terminal[i % len(terminal)])
        save_child("other-old", 1.0, "done", owner=other)

        removed = await loop.sessions.state.prune_scheduled_subagents(parent, keep=20)
        assert removed == 10
        assert await loop.sessions.state.prune_scheduled_subagents(parent, keep=20) == 0

        remaining = set(loop.sessions._store.child_session_keys(parent))
        assert remaining == {
            "websocket:normal",
            "websocket:promoted",
            "websocket:queued",
            "websocket:running",
            *(f"websocket:check-{i}" for i in range(15, 35)),
        }
        assert loop.sessions._store.child_session_keys(other) == ["websocket:other-old"]
        assert await loop.sessions.state.read_header(parent) is not None
        assert {key for key, _ in await loop.sessions.state.active_subagent_headers()} == {
            "websocket:queued",
            "websocket:running",
        }

        # Scoped pruning must never delete keys outside its locked candidate set or newly promoted keys.
        from nanobot.session.manager import SessionPolicy

        for i in (35, 36):
            await loop.sessions.state.create_child(
                parent,
                f"websocket:check-{i}",
                metadata={
                    "session_type": "subagent",
                    "webui": True,
                    "subagent_task": {"task_id": f"check-{i}", "state": "done", "created_at": float(i), "scheduled": True},
                },
                content=None,
                policy=SessionPolicy(),
            )
        # check-16 is now beyond keep=20, while check-15 was promoted; locked candidate_keys=[check-15]
        # must delete neither the promoted key nor the unlocked check-16 key.
        promoted_key = "websocket:check-15"
        await loop.sessions.state.mutate_metadata(promoted_key, lambda meta: meta.pop("session_type", None))
        assert loop.sessions._store.prune_scheduled_subagents(
            parent, keep=20, candidate_keys=[promoted_key],
        ) == []
        assert await loop.sessions.state.read_header(promoted_key) is not None
        assert await loop.sessions.state.read_header("websocket:check-16") is not None
        # Unscoped prune now cleans check-16 cleanly.
        assert await loop.sessions.state.prune_scheduled_subagents(parent, keep=20) == 1
        assert await loop.sessions.state.read_header("websocket:check-16") is None
    finally:
        await loop.aclose()
