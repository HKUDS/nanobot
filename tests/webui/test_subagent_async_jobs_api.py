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

from nanobot.agent.tools.base import Tool
from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.session.manager import Session
from nanobot.session.webui_turns import (
    WebuiTurnCoordinator,
    WebuiTurnRoutePolicy,
    latest_live_websocket_turn,
)
from nanobot.webui.active_dialogue_feed import ActiveDialogueFeed
from nanobot.webui.client_contract import SUBAGENT_ASYNC_JOBS_CAPABILITY, webui_contract
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.metadata import WEBUI_TURN_METADATA_KEY


class _FakeConn:
    def __init__(self, port: int = 54321) -> None:
        self.remote_address = ("127.0.0.1", port)


class _ScriptedProvider(LLMProvider):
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


class _ProbeTool(Tool):
    _plugin_discoverable = False

    def __init__(self) -> None:
        self.calls: list[str] = []

    @property
    def name(self) -> str:
        return "webui_probe"

    @property
    def description(self) -> str:
        return "Probe tool for background-turn API tests."

    @property
    def parameters(self) -> dict[str, Any]:
        return {"type": "object", "properties": {"step": {"type": "string"}}, "required": ["step"]}

    async def execute(self, **kwargs: Any) -> str:
        step = str(kwargs["step"])
        self.calls.append(step)
        return f"probe:{step}"


def test_webui_client_contract_declares_async_jobs_capability() -> None:
    contract = webui_contract()
    capabilities = contract["capabilities"]
    assert isinstance(capabilities, list)
    assert SUBAGENT_ASYNC_JOBS_CAPABILITY == "webui.subagents.async-jobs.v1"
    assert SUBAGENT_ASYNC_JOBS_CAPABILITY in capabilities


@pytest.mark.asyncio
async def test_webui_subagent_spawn_answer_and_multi_turn_transcript(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    bus = MessageBus()

    def handle(messages: list[dict[str, Any]]) -> LLMResponse:
        last_user = str(next((m["content"] for m in reversed(messages) if m.get("role") == "user"), ""))
        if "[Subagent" in last_user:
            return LLMResponse(content="Parent ok.")
        if "[User answer to your ask_user question]" in last_user:
            return LLMResponse(content="Finished with chosen PostgreSQL backend.")
        if "Choose storage engine" in last_user:
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(
                        id="ask_ws_1",
                        name="ask_user",
                        arguments={
                            "context": "Benchmarked SQLite and PostgreSQL for concurrent writes.",
                            "question": "Which storage engine do you prefer?",
                            "options": ["PostgreSQL", "SQLite"],
                        },
                    )
                ],
            )
        return LLMResponse(content="Parent ok.")

    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    loop = make_agent_loop(workspace=workspace, bus=bus, provider=_ScriptedProvider(handle))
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
        config_path=tmp_path / "config.json",
        runtime_model_name=lambda: "test-model",
        runtime_surface="gateway",
        runtime_capabilities_overrides=None,
        subagent_service=loop.subagents,
    )
    channel = WebSocketChannel(WebSocketConfig(), bus, gateway=gateway)
    token = gateway.tokens.issue_api_token(60)
    headers = Headers({"Authorization": f"Bearer {token}"})
    http_conn = SimpleNamespace(remote_address=("127.0.0.1", 12345))
    ws_conn = _FakeConn(54321)
    gateway.endpoint.webui_connections.add(ws_conn)  # type: ignore[arg-type]

    # HTTP direct calls to mutation paths MUST be rejected with 405
    for path in (
        "/api/webui/subagents/spawn",
        "/api/webui/subagents/background-turn",
        "/api/webui/subagents/answer",
    ):
        resp = await gateway.http.dispatch(http_conn, Request(path, headers))
        assert resp is not None and resp.status_code == 405

    parent_key = "websocket:async-api-parent"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True, "title": "Main Chat"})

    dialogue_pushes: list[list[dict[str, Any]]] = []

    async def capture_send(_conn: Any, event: str, **fields: Any) -> None:
        if event == "active_dialogues":
            dialogue_pushes.append(fields["rows"])

    monkeypatch.setattr(channel, "webui_send_event", capture_send)
    channel._commands._dialogues._send = capture_send
    await channel._commands.dispatch(ws_conn, "client-1", {"type": "get_active_dialogues"})

    with coordinator.connected():
        worker = asyncio.create_task(loop.run())

        async def _pump_outbound() -> None:
            while True:
                msg = await bus.consume_outbound()
                if msg.channel == "websocket":
                    await channel.send(msg)

        pump = asyncio.create_task(_pump_outbound())
        try:
            # Validation errors
            bad_spawn = await gateway.http.dispatch_webui_mutation(
                ws_conn, "subagent.spawn", {"session_key": parent_key, "content": "   "},
            )
            assert bad_spawn.status_code == 400

            # Spawn via WS mutation
            spawn_res = await channel._commands.execute_webui_request(
                ws_conn,
                "subagent.spawn",
                {"session_key": parent_key, "content": "Choose storage engine"},
            )
            assert spawn_res.status is None
            task = spawn_res.result["task"]
            task_id = task["task_id"]
            assert task["title"] == "Choose storage engine"
            assert task["task_description"] == "Choose storage engine"

            # Wait for task to enter waiting_input
            waiting_task: dict[str, Any] | None = None
            for _ in range(200):
                resp = await gateway.http.dispatch(
                    http_conn, Request(f"/api/sessions/{parent_key}/subagents", headers),
                )
                assert resp is not None and resp.status_code == 200
                tasks = json.loads(resp.body)["tasks"]
                if tasks and tasks[0]["state"] == "waiting_input":
                    waiting_task = tasks[0]
                    break
                await asyncio.sleep(0.01)
            assert waiting_task is not None
            pq = waiting_task["pending_question"]
            assert pq is not None
            assert pq["options"] == ["PostgreSQL", "SQLite"]

            # Incremental ActiveDialogueFeed refresh MUST project waiting_input=True
            for _ in range(100):
                if dialogue_pushes and any(
                    r["key"] == parent_key and r.get("waiting_input") is True
                    for r in dialogue_pushes[-1]
                ):
                    break
                await asyncio.sleep(0.01)
            assert dialogue_pushes
            parent_row = next(r for r in dialogue_pushes[-1] if r["key"] == parent_key)
            assert parent_row["waiting_input"] is True

            # Stale question_id -> 409; blank reply -> 400
            stale = await gateway.http.dispatch_webui_mutation(
                ws_conn,
                "subagent.answer",
                {
                    "session_key": parent_key,
                    "task_id": task_id,
                    "question_id": "stale-qid",
                    "reply": "PostgreSQL",
                },
            )
            assert stale.status_code == 409

            blank = await gateway.http.dispatch_webui_mutation(
                ws_conn,
                "subagent.answer",
                {
                    "session_key": parent_key,
                    "task_id": task_id,
                    "question_id": pq["id"],
                    "reply": "   ",
                },
            )
            assert blank.status_code == 400

            # Valid answer -> 200
            answer_res = await channel._commands.execute_webui_request(
                ws_conn,
                "subagent.answer",
                {
                    "session_key": parent_key,
                    "task_id": task_id,
                    "question_id": pq["id"],
                    "reply": "PostgreSQL",
                },
            )
            assert answer_res.status is None
            assert answer_res.result["task"]["state"] == "queued"
            assert answer_res.result["task"]["pending_question"] is None
            assert answer_res.result["task"]["revision"] > waiting_task["revision"]

            # Duplicate answer -> 409
            dup = await gateway.http.dispatch_webui_mutation(
                ws_conn,
                "subagent.answer",
                {
                    "session_key": parent_key,
                    "task_id": task_id,
                    "question_id": pq["id"],
                    "reply": "SQLite",
                },
            )
            assert dup.status_code == 409

            # ActiveDialogueFeed flips waiting_input back to False
            for _ in range(100):
                row = next((r for r in dialogue_pushes[-1] if r["key"] == parent_key), None)
                if row is not None and row.get("waiting_input") is False:
                    break
                await asyncio.sleep(0.01)
            row_after = next(r for r in dialogue_pushes[-1] if r["key"] == parent_key)
            assert row_after["waiting_input"] is False

            # Wait for resumed child turn to finish and verify multi-turn WebUI transcript
            for _ in range(200):
                resp = await gateway.http.dispatch(
                    http_conn, Request(f"/api/sessions/{parent_key}/subagents", headers),
                )
                assert resp is not None and resp.status_code == 200
                tasks = json.loads(resp.body)["tasks"]
                if tasks and tasks[0]["state"] == "done":
                    break
                await asyncio.sleep(0.01)
            assert tasks[0]["state"] == "done"

            thread_resp = await gateway.http.dispatch(
                http_conn,
                Request(f"/api/sessions/{parent_key}/subagents/{task_id}/webui-thread", headers),
            )
            assert thread_resp is not None and thread_resp.status_code == 200
            events = json.loads(thread_resp.body)["events"]
            texts = [str(ev.get("text", "")) for ev in events]
            assert any("Choose storage engine" in t for t in texts)
            assert any("PostgreSQL" in t for t in texts)
            assert any("Finished with chosen PostgreSQL backend." in t for t in texts)
        finally:
            pump.cancel()
            await asyncio.gather(pump, return_exceptions=True)
            await channel._commands.close()
            await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_webui_subagent_background_turn_mutation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    bus = MessageBus()
    probe = _ProbeTool()
    round2_ready = asyncio.Event()
    round2_gate = asyncio.Event()
    fg_round = 0

    async def handle(messages: list[dict[str, Any]]) -> LLMResponse:
        nonlocal fg_round
        last_user = str(next((m["content"] for m in reversed(messages) if m.get("role") == "user"), ""))
        if "[Subagent" in last_user:
            return LLMResponse(content="Parent ack.")
        if "[Foreground turn moved to background." in last_user:
            return LLMResponse(content="Background adoption finished cleanly.")
        if "Long foreground refactor" in last_user:
            fg_round += 1
            if fg_round == 1:
                return LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(id="p1", name="webui_probe", arguments={"step": "init"})],
                )
            round2_ready.set()
            await round2_gate.wait()
            return LLMResponse(content="Never returned foreground.")
        return LLMResponse(content="Parent ack.")

    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    loop = make_agent_loop(workspace=workspace, bus=bus, provider=_ScriptedProvider(handle))
    loop.tools.register(probe)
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
        config_path=tmp_path / "config.json",
        runtime_model_name=lambda: "test-model",
        runtime_surface="gateway",
        runtime_capabilities_overrides=None,
        subagent_service=loop.subagents,
    )
    channel = WebSocketChannel(WebSocketConfig(), bus, gateway=gateway)
    token = gateway.tokens.issue_api_token(60)
    headers = Headers({"Authorization": f"Bearer {token}"})
    http_conn = SimpleNamespace(remote_address=("127.0.0.1", 12345))
    ws_conn = _FakeConn(54321)
    parent_key = "websocket:bg-mut-parent"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    live_frames: list[dict[str, Any]] = []

    async def capture_raw(_conn: Any, raw: str, **_kwargs: Any) -> None:
        live_frames.append(json.loads(raw))

    monkeypatch.setattr(channel, "webui_send_raw", capture_raw)
    channel.webui_attach(ws_conn, "bg-mut-parent")  # type: ignore[arg-type]

    # Idle session -> 409
    idle_res = await gateway.http.dispatch_webui_mutation(
        ws_conn, "subagent.background_turn", {"session_key": parent_key},
    )
    assert idle_res.status_code == 409

    with coordinator.connected():
        worker = asyncio.create_task(loop.run())

        async def _pump_outbound() -> None:
            while True:
                msg = await bus.consume_outbound()
                if msg.channel == "websocket":
                    await channel.send(msg)

        pump = asyncio.create_task(_pump_outbound())
        try:
            await bus.publish_inbound(InboundMessage(
                channel="websocket",
                sender_id="user",
                chat_id="bg-mut-parent",
                content="Long foreground refactor",
                metadata={"webui": True, WEBUI_TURN_METADATA_KEY: "client-turn-42"},
            ))
            await asyncio.wait_for(round2_ready.wait(), timeout=5.0)
            for _ in range(100):
                if latest_live_websocket_turn("bg-mut-parent") is not None:
                    break
                await asyncio.sleep(0.01)
            assert latest_live_websocket_turn("bg-mut-parent") is not None

            bg_res = await gateway.http.dispatch_webui_mutation(
                ws_conn,
                "subagent.background_turn",
                {"session_key": parent_key, "turn_id": "client-turn-42"},
            )
            assert bg_res.status_code == 200
            task = bg_res.result["task"]
            assert task["task_description"] == "Long foreground refactor"

            # WebUI live turn state clears immediately after backgrounding!
            for _ in range(100):
                if latest_live_websocket_turn("bg-mut-parent") is None:
                    break
                await asyncio.sleep(0.01)
            assert latest_live_websocket_turn("bg-mut-parent") is None

            # Live WebSocket handoff message carries background_handoff_task_id
            handoff_live = next(
                (
                    frame for frame in live_frames
                    if frame.get("event") == "message"
                    and frame.get("background_handoff_task_id") == task["task_id"]
                ),
                None,
            )
            assert handoff_live is not None
            assert "Moved to background" in str(handoff_live.get("text", ""))

            # Persisted WebUI thread history ALSO preserves background_handoff_task_id on reload
            thread_resp = await gateway.http.dispatch(
                http_conn, Request(f"/api/sessions/{parent_key}/webui-thread", headers),
            )
            assert thread_resp is not None and thread_resp.status_code == 200
            thread_events = json.loads(thread_resp.body)["events"]
            handoff_persisted = next(
                (
                    ev for ev in thread_events
                    if ev.get("event") == "message"
                    and ev.get("background_handoff_task_id") == task["task_id"]
                ),
                None,
            )
            assert handoff_persisted is not None

            # Wait for adopted task completion
            for _ in range(200):
                tasks = await loop.subagents.alist_for_parent(parent_key)
                if tasks and tasks[0]["state"] == "done":
                    break
                await asyncio.sleep(0.01)
            assert tasks[0]["state"] == "done"
            assert tasks[0]["result"] == "Background adoption finished cleanly."
            assert probe.calls == ["init"]
        finally:
            round2_gate.set()
            pump.cancel()
            await asyncio.gather(pump, return_exceptions=True)
            await channel._commands.close()
            await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_active_dialogue_feed_waiting_input_cold_and_incremental(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.webui import active_dialogue_feed as panel

    bus = MessageBus()
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(lambda _m: LLMResponse(content="ok")))
    try:
        # Advance clock far beyond INTERACTION_MS so aged parent is ONLY live because of waiting_input!
        now_ms = 2_500_000_000_000
        monkeypatch.setattr(panel.time, "time_ns", lambda: now_ms * 1_000_000)

        aged_parent = "websocket:aged-parent"
        quiet_parent = "websocket:quiet-parent"
        for key in (aged_parent, quiet_parent):
            loop.sessions.save(Session(key=key, metadata={"webui": True}))
        # Seed a waiting_input subagent child under aged_parent BEFORE ActiveDialogueFeed starts (cold load)
        loop.sessions.save(Session(
            key="websocket:child-wait-1",
            metadata={
                "session_type": "subagent",
                "parent_session_key": aged_parent,
                "webui": True,
                "subagent_task": {
                    "task_id": "child-wait-1",
                    "task_description": "Waiting task",
                    "state": "waiting_input",
                    "revision": 2,
                    "created_at": 100.0,
                    "pending_question": {
                        "id": "q-cold-1",
                        "context": "Verified pricing.",
                        "question": "Approve?",
                        "options": ["Yes"],
                        "asked_at": 101.0,
                    },
                },
            },
        ))

        client = _FakeConn(11111)
        pushes: list[list[dict[str, Any]]] = []

        async def send(_conn: Any, event: str, **fields: Any) -> None:
            assert event == "active_dialogues"
            pushes.append(fields["rows"])

        feed = ActiveDialogueFeed(
            loop.sessions,
            tmp_path / "active-dialogues.json",
            {client},  # type: ignore[arg-type]
            send,
        )

        # 1. Cold full load (lookup=None) MUST include aged_parent with waiting_input=True
        await feed.command(client, {"type": "get_active_dialogues"})  # type: ignore[arg-type]
        assert len(pushes) == 1
        by_key = {row["key"]: row for row in pushes[-1]}
        assert aged_parent in by_key
        assert by_key[aged_parent]["waiting_input"] is True
        assert quiet_parent not in by_key

        # 2. Incremental changed([quiet_parent]) after adding a waiting_input subagent under quiet_parent
        await loop.sessions.state.create_child(
            quiet_parent,
            "websocket:child-wait-2",
            metadata={
                "session_type": "subagent",
                "webui": True,
                "subagent_task": {
                    "task_id": "child-wait-2",
                    "task_description": "Quiet waiting task",
                    "state": "waiting_input",
                    "revision": 2,
                    "created_at": 200.0,
                    "pending_question": {
                        "id": "q-inc-2",
                        "context": "Checked config.",
                        "question": "Use strict mode?",
                        "options": ["Strict", "Relaxed"],
                        "asked_at": 201.0,
                    },
                },
            },
            policy=Session(key=quiet_parent).policy,
        )
        await feed.changed([quiet_parent])
        by_key2 = {row["key"]: row for row in pushes[-1]}
        assert by_key2[aged_parent]["waiting_input"] is True
        assert by_key2[quiet_parent]["waiting_input"] is True

        # 3. Clearing waiting_input on quiet_parent via incremental refresh drops it cleanly
        await loop.sessions.state.mutate_metadata(
            "websocket:child-wait-2",
            lambda meta: meta["subagent_task"].update({"state": "done", "pending_question": None}),
        )
        await feed.changed([quiet_parent])
        by_key3 = {row["key"]: row for row in pushes[-1]}
        assert aged_parent in by_key3 and by_key3[aged_parent]["waiting_input"] is True
        assert quiet_parent not in by_key3
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_webui_subagent_spawn_media_validation_upload_reference_and_default_preset(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    bus = MessageBus()
    seen_child_prompts: list[str] = []

    def handle(messages: list[dict[str, Any]]) -> LLMResponse:
        last_user = str(next((m["content"] for m in reversed(messages) if m.get("role") == "user"), ""))
        if "[Subagent" in last_user:
            return LLMResponse(content="Parent ack.")
        seen_child_prompts.append(last_user)
        return LLMResponse(content="Done inspecting media.")

    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    inside_file = workspace / "notes.txt"
    inside_file.write_text("in-workspace content", encoding="utf-8")
    outside_file = tmp_path / "outside_secret.txt"
    outside_file.write_text("do not read outside workspace", encoding="utf-8")

    loop = make_agent_loop(workspace=workspace, bus=bus, provider=_ScriptedProvider(handle))
    gateway = build_gateway_services(
        config=WebSocketConfig(),
        bus=bus,
        session_manager=loop.sessions,
        static_dist_path=None,
        workspace_path=workspace,
        default_restrict_to_workspace=True,
        config_path=tmp_path / "config.json",
        runtime_model_name=lambda: "test-model",
        runtime_surface="gateway",
        runtime_capabilities_overrides=None,
        subagent_service=loop.subagents,
    )
    ws_conn = _FakeConn(54322)
    parent_key = "websocket:spawn-media-parent"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    # Stage a real uploaded attachment owned by ws_conn
    issued = gateway.uploads.issue(ws_conn)  # type: ignore[arg-type]
    owner = issued["token"]

    async def _body_chunks():
        yield b"uploaded pdf-like text payload"

    upload_ref = await gateway.uploads.store.upload(
        _body_chunks(),
        owner=owner,
        mime="text/plain",
        size=len(b"uploaded pdf-like text payload"),
        filename="report.txt",
    )

    worker = asyncio.create_task(loop.run())
    try:
        # 1. Out-of-workspace path (both raw str and {path}) MUST be rejected with 400
        out_str = await gateway.http.dispatch_webui_mutation(
            ws_conn,
            "subagent.spawn",
            {"session_key": parent_key, "content": "Read outside", "media": [str(outside_file)]},
        )
        assert out_str.status_code == 400

        out_obj = await gateway.http.dispatch_webui_mutation(
            ws_conn,
            "subagent.spawn",
            {"session_key": parent_key, "content": "Read outside", "media": [{"path": str(outside_file)}]},
        )
        assert out_obj.status_code == 400

        # 2. Inline data_url or unauthorized upload reference MUST be rejected with 400
        data_url_res = await gateway.http.dispatch_webui_mutation(
            ws_conn,
            "subagent.spawn",
            {
                "session_key": parent_key,
                "content": "Bad data url",
                "media": [{"data_url": "data:text/plain;base64,SGk="}],
            },
        )
        assert data_url_res.status_code == 400

        other_conn = _FakeConn(54323)
        stolen_ref = await gateway.http.dispatch_webui_mutation(
            other_conn,
            "subagent.spawn",
            {"session_key": parent_key, "content": "Stolen ref", "media": [{"reference": upload_ref}]},
        )
        assert stolen_ref.status_code == 400

        # 3. Unknown non-default model_preset still returns 409
        bad_preset = await gateway.http.dispatch_webui_mutation(
            ws_conn,
            "subagent.spawn",
            {"session_key": parent_key, "content": "Bad preset", "model_preset": "nonexistent"},
        )
        assert bad_preset.status_code == 409

        # 4. Valid in-workspace path + valid uploaded reference + model_preset="default" (fallback on direct provider)
        ok_res = await gateway.http.dispatch_webui_mutation(
            ws_conn,
            "subagent.spawn",
            {
                "session_key": parent_key,
                "content": "Summarize attachments",
                "model_preset": "default",
                "media": [
                    {"path": str(inside_file), "name": "notes.txt"},
                    {"reference": upload_ref, "name": "report.txt"},
                ],
            },
        )
        assert ok_res.status_code == 200
        task = ok_res.result["task"]
        assert task["task_description"] == "Summarize attachments"

        for _ in range(200):
            tasks = await loop.subagents.alist_for_parent(parent_key)
            match = next((t for t in tasks if t["task_id"] == task["task_id"]), None)
            if match is not None and match["state"] == "done":
                break
            await asyncio.sleep(0.01)
        assert match is not None and match["state"] == "done"
        assert any("notes.txt" in prompt and "report.txt" in prompt for prompt in seen_child_prompts)

        # Reference was committed (cannot be reused as pending)
        reused_ref = await gateway.http.dispatch_webui_mutation(
            ws_conn,
            "subagent.spawn",
            {"session_key": parent_key, "content": "Reuse ref", "media": [{"reference": upload_ref}]},
        )
        assert reused_ref.status_code == 400

        # 5. Plain string in-workspace local path also accepted
        ok_str_res = await gateway.http.dispatch_webui_mutation(
            ws_conn,
            "subagent.spawn",
            {"session_key": parent_key, "content": "Check notes", "media": [str(inside_file)]},
        )
        assert ok_str_res.status_code == 200
    finally:
        await stop_loop(loop, worker, timeout=5.0)


class _SlowWebUITool(Tool):
    def __init__(self) -> None:
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.cancelled = False
        self.completed = False

    @property
    def name(self) -> str:
        return "slow_webui_probe"

    @property
    def description(self) -> str:
        return "Slow tool for WebUI live non-cancelling detach tests."

    @property
    def parameters(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {"tag": {"type": "string"}},
            "required": ["tag"],
        }

    async def execute(self, **kwargs: Any) -> str:
        self.started.set()
        try:
            await self.release.wait()
        except asyncio.CancelledError:
            self.cancelled = True
            raise
        self.completed = True
        return f"webui-slow:{kwargs['tag']}"


@pytest.mark.asyncio
async def test_webui_live_non_cancelling_detach_zero_fake_bubble_and_four_part_question(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.webui.mcp import register_nanobot_op_tools
    from nanobot.webui.metadata import WEBUI_SESSION_TOOLS_METADATA_KEY

    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    bus = MessageBus()
    slow_tool = _SlowWebUITool()
    turn_b_done = asyncio.Event()
    subagent_seen_metadata: list[dict[str, Any]] = []

    async def handle(messages: list[dict[str, Any]]) -> LLMResponse:
        from nanobot.agent.tools.context import current_request_context

        last_user = str(next((m["content"] for m in reversed(messages) if m.get("role") == "user"), ""))
        all_user = "\n".join(str(m.get("content", "")) for m in messages if m.get("role") == "user")
        tool_msgs = [str(m.get("content", "")) for m in messages if m.get("role") == "tool"]

        if "User answer to your ask_user question" in last_user:
            req = current_request_context()
            if req is not None:
                subagent_seen_metadata.append(dict(req.metadata))
            return LLMResponse(content="Resolved live inline answer for Turn A.")

        if "Second concurrent WebUI message" in last_user:
            turn_b_done.set()
            return LLMResponse(content="Immediate foreground reply B.")

        if "First long WebUI request" in all_user:
            if not any("webui-slow:w1" in t for t in tool_msgs):
                return LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(id="call_w1", name="slow_webui_probe", arguments={"tag": "w1"})],
                )
            req = current_request_context()
            if req is not None:
                subagent_seen_metadata.append(dict(req.metadata))
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(
                        id="ask_w1",
                        name="ask_user",
                        arguments={
                            "situation": "Two build profiles found.",
                            "background": "Checked Makefile and pyproject.toml.",
                            "assessment": "Run release build? It validates bundle hashes.",
                            "options": [
                                {"label": "Release", "tradeoff": "Full verification, slower", "recommended": True},
                                {"label": "Debug", "tradeoff": "Faster, skips hash check", "recommended": False},
                            ],
                        },
                    )
                ],
            )
        return LLMResponse(content="ok")

    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    loop = make_agent_loop(workspace=workspace, bus=bus, provider=_ScriptedProvider(handle))
    loop.tools.register(slow_tool)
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
    http_conn = _FakeConn(12345)
    ws_conn = _FakeConn(54321)

    chat_id = "live-detach-ui"
    parent_key = f"websocket:{chat_id}"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True, "title": "Live Detach Chat"})

    live_frames: list[dict[str, Any]] = []

    async def capture_send(_conn: Any, event: str, **fields: Any) -> None:
        live_frames.append({"event": event, **fields})

    async def capture_raw(_conn: Any, raw: str, **_kwargs: Any) -> None:
        live_frames.append(json.loads(raw))

    monkeypatch.setattr(channel, "webui_send_event", capture_send)
    monkeypatch.setattr(channel, "webui_send_raw", capture_raw)
    channel.webui_attach(ws_conn, chat_id)

    with coordinator.connected():
        worker = asyncio.create_task(loop.run())

        async def _pump() -> None:
            while True:
                msg = await bus.consume_outbound()
                if msg.channel == "websocket":
                    await channel.send(msg)

        pump = asyncio.create_task(_pump())
        try:
            # 1. Send Message A via WebUICommandRouter
            await channel._commands.dispatch(
                ws_conn,
                "client-1",
                {
                    "type": "message",
                    "chat_id": chat_id,
                    "content": "First long WebUI request",
                    "webui": True,
                    "turn_id": "ws-turn-a",
                },
            )
            await asyncio.wait_for(slow_tool.started.wait(), timeout=5.0)

            # 2. Send Message B via WebUICommandRouter while Turn A is awaiting slow_tool!
            await channel._commands.dispatch(
                ws_conn,
                "client-1",
                {
                    "type": "message",
                    "chat_id": chat_id,
                    "content": "Second concurrent WebUI message",
                    "webui": True,
                    "turn_id": "ws-turn-b",
                },
            )
            await asyncio.wait_for(turn_b_done.wait(), timeout=5.0)
            assert slow_tool.cancelled is False

            # Zero fake "Moved to background" assistant bubble!
            assert not any(
                "Moved to background" in str(frame.get("text", ""))
                for frame in live_frames
            )

            # Subagent API lists running inline_turn task linked to ws-turn-a
            list_resp = await gateway.http.dispatch(
                http_conn, Request(f"/api/sessions/{parent_key}/subagents", headers),
            )
            assert list_resp is not None and list_resp.status_code == 200
            tasks = json.loads(list_resp.body)["tasks"]
            assert len(tasks) == 1
            task_a = tasks[0]
            assert task_a["state"] == "running"
            assert task_a["delivery_mode"] == "inline_turn"
            assert task_a["origin_turn_id"] == "ws-turn-a"

            # 3. Release slow_tool -> Turn A asks a 4-part question!
            slow_tool.release.set()
            waiting_task: dict[str, Any] | None = None
            for _ in range(200):
                resp = await gateway.http.dispatch(
                    http_conn, Request(f"/api/sessions/{parent_key}/subagents", headers),
                )
                assert resp is not None and resp.status_code == 200
                items = json.loads(resp.body)["tasks"]
                if items and items[0]["state"] == "waiting_input":
                    waiting_task = items[0]
                    break
                await asyncio.sleep(0.01)

            assert waiting_task is not None
            pq = waiting_task["pending_question"]
            assert pq["situation"] == "Two build profiles found."
            assert pq["background"] == "Checked Makefile and pyproject.toml."
            assert pq["assessment"] == "Run release build? It validates bundle hashes."
            assert pq["options"] == ["Release", "Debug"]
            assert pq["option_details"] == [
                {"label": "Release", "tradeoff": "Full verification, slower", "recommended": True},
                {"label": "Debug", "tradeoff": "Faster, skips hash check", "recommended": False},
            ]

            # 4. Answer via WebUI mutation -> Turn A resumes and resolves in place!
            ans_res = await gateway.http.dispatch_webui_mutation(
                ws_conn,
                "subagent.answer",
                {
                    "session_key": parent_key,
                    "task_id": task_a["task_id"],
                    "question_id": pq["id"],
                    "reply": "Release",
                },
            )
            assert ans_res.status_code == 200

            done_task: dict[str, Any] | None = None
            for _ in range(200):
                resp = await gateway.http.dispatch(
                    http_conn, Request(f"/api/sessions/{parent_key}/subagents", headers),
                )
                assert resp is not None and resp.status_code == 200
                items = json.loads(resp.body)["tasks"]
                if items and items[0]["state"] == "done":
                    done_task = items[0]
                    break
                await asyncio.sleep(0.01)

            assert done_task is not None
            assert done_task["delivery_mode"] == "inline_turn"
            assert done_task["origin_turn_id"] == "ws-turn-a"
            assert done_task["result"] == "Resolved live inline answer for Turn A."

            # Unpromoted subagent turns NEVER received WEBUI_SESSION_TOOLS_METADATA_KEY!
            assert subagent_seen_metadata
            assert all(WEBUI_SESSION_TOOLS_METADATA_KEY not in meta for meta in subagent_seen_metadata)

            # Parent thread has ZERO "Moved to background" fake bubbles
            thread_resp = await gateway.http.dispatch(
                http_conn, Request(f"/api/sessions/{parent_key}/webui-thread", headers),
            )
            assert thread_resp is not None and thread_resp.status_code == 200
            thread_events = json.loads(thread_resp.body)["events"]
            assert not any("Moved to background" in str(ev.get("text", "")) for ev in thread_events)

            # Main session resolved the in-place placeholder cleanly without background_handoff_task_id
            parent_sess = await loop.sessions.state.read_replay(parent_key)
            assert parent_sess is not None
            resolved_msg = next(
                (m for m in parent_sess.messages if m.get("subagent_task_id") == task_a["task_id"]),
                None,
            )
            assert resolved_msg is not None
            assert resolved_msg["content"] == "Resolved live inline answer for Turn A."
            assert "_in_flight_placeholder" not in resolved_msg
            assert "background_handoff_task_id" not in resolved_msg
        finally:
            slow_tool.release.set()
            pump.cancel()
            await asyncio.gather(pump, return_exceptions=True)
            await channel._commands.close()
            await stop_loop(loop, worker, timeout=5.0)
