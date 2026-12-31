import asyncio
import json
import socket
import uuid
from dataclasses import asdict
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
import websockets
from agent.session_helpers import make_agent_loop, run_cron_job

from nanobot.agent.subagent import ScheduledTaskResult
from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.config.schema import Config
from nanobot.cron.binding import CronBinding, binding_revision
from nanobot.cron.bound_runner import run_bound_cron_job
from nanobot.cron.service import CronService
from nanobot.cron.types import CronJob, CronPayload, CronRunRecord, CronRunResult, CronSchedule
from nanobot.providers.base import GenerationSettings, LLMResponse
from nanobot.session.display_history import HistoryFact, HistoryKind
from nanobot.session.manager import SessionManager
from nanobot.triggers.local_store import LocalTriggerStore
from nanobot.triggers.local_types import LocalTrigger, TriggerRunRecord
from nanobot.utils.run_records import write_run_record
from nanobot.webui.automation_chats import automation_chats
from nanobot.webui.automation_results import cron_run_response, trigger_run_response
from nanobot.webui.automation_routes import WebUIAutomationRoutes
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.session_automations import serialize_automation_jobs
from nanobot.webui.settings_contracts import MutationParams
from nanobot.webui.workspaces import WebUIWorkspaceController


@pytest.fixture(autouse=True)
def isolate(tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")
    monkeypatch.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: tmp_path / "webui")


def seed(tmp_path):
    sessions = SessionManager(tmp_path / "workspace")
    for key, title, route in [
        ("websocket:source", "Daily report", None),
        ("telegram:-100:topic:42", "Product team", {
            "channel": "telegram", "chat_id": "-100",
            "metadata": {"message_thread_id": 42, "sender_id": "must-not-copy"},
        }),
    ]:
        session = sessions.get_or_create(key)
        session.metadata["title"] = title
        if route:
            session.metadata["_compaction_route"] = route
        session.add_message("user", title)
        sessions.save(session)
    cron = CronService(tmp_path / "cron" / "jobs.json")
    job = cron.add_job(
        "Daily report", CronSchedule(kind="every", every_ms=86400000), "Summarize",
        session_key="websocket:source", origin_channel="websocket", origin_chat_id="source",
    )
    return sessions, cron, job


@pytest.mark.parametrize("manual", [False, True])
async def test_pending_job_blocks_run_and_move_until_finished(tmp_path, manual):
    sessions, cron, job = seed(tmp_path)
    started, release = asyncio.Event(), asyncio.Event()

    async def run(_job):
        started.set()
        await release.wait()

    cron.on_job = run
    routes = WebUIAutomationRoutes(session_manager=sessions, workspaces=MagicMock(), cron_service=cron,
                                   local_trigger_store=None, pending_automations_for_session=None,
                                   channel_runtime_status=None)
    params = MutationParams({"id": job.id})
    await cron.start()
    try:
        if manual:
            response = await routes.mutate(params, "run")
            assert response.result["jobs"][0]["state"]["pending"]
        else:
            cron.get_job(job.id).state.next_run_at_ms = 1
            cron._save_store()
            await cron._on_timer()
        await asyncio.wait_for(started.wait(), 3)
        assert routes._automations_payload()["jobs"][0]["state"]["pending"]
        assert routes.session_payload("websocket:source")["jobs"][0]["state"]["pending"]
        assert (await routes.mutate(params, "run")).status_code == 409
        move = MutationParams({"id": job.id, "values": {"target_id": "new", "revision": "x", "message": "hi"}})
        assert (await routes.mutate(move, "change-chat")).message == "automation_chat_busy"
    finally:
        release.set()
        async with asyncio.timeout(3):
            while cron._active_executions:
                await asyncio.sleep(0.01)
        cron.stop()
    assert not routes._automations_payload()["jobs"][0]["state"]["pending"]


def target_binding():
    return CronBinding("telegram:-100:topic:42", "telegram", "-100", {"message_thread_id": 42})


@pytest.mark.asyncio
async def test_durable_move_stale_edit_failed_save_and_old_action(tmp_path, monkeypatch):
    _, cron, job = seed(tmp_path)
    await cron.start()
    try:
        old = cron.get_job(job.id)
        revision = binding_revision(old)
        before = cron.store_path.read_bytes()
        write = cron._atomic_write
        def fail(*args):
            raise OSError("disk full")
        monkeypatch.setattr(cron, "_atomic_write", fail)
        with pytest.raises(OSError, match="disk full"):
            cron.change_binding(job.id, revision=revision, binding=target_binding(), message="New")
        assert cron.store_path.read_bytes() == before
        assert cron.get_job(job.id) == old
        monkeypatch.setattr(cron, "_atomic_write", write)
        moved = cron.change_binding(job.id, revision=revision, binding=target_binding(), message="New")
        assert moved.state == old.state
        assert moved.enabled == old.enabled
        assert moved.schedule == old.schedule
        assert CronService(cron.store_path).get_job(job.id) == moved
        with pytest.raises(ValueError, match="changed"):
            cron.change_binding(job.id, revision=revision, binding=target_binding(), message="Stale")
        cron._append_action("update", asdict(old))
        assert cron.get_job(job.id) == moved
        def committed_then_failed(path, content):
            write(path, content)
            raise OSError("directory sync failed")
        monkeypatch.setattr(cron, "_atomic_write", committed_then_failed)
        moved = cron.change_binding(job.id, revision=binding_revision(moved),
                                    binding=target_binding(), message="Committed")
        assert cron.get_job(job.id).payload.message == moved.payload.message == "Committed"
    finally:
        cron.stop()


@pytest.mark.asyncio
async def test_running_job_cannot_move(tmp_path):
    _, cron, job = seed(tmp_path)
    entered, release = asyncio.Event(), asyncio.Event()
    async def execute(_job):
        entered.set()
        await release.wait()
    cron.on_job = execute
    await cron.start()
    task = asyncio.create_task(run_cron_job(cron, job.id))
    try:
        await asyncio.wait_for(entered.wait(), 3)
        with pytest.raises(ValueError, match="busy"):
            cron.change_binding(job.id, revision=binding_revision(job),
                                binding=target_binding(), message="New")
        assert cron.get_job(job.id).payload.session_key == "websocket:source"
    finally:
        release.set()
        await task
        cron.stop()


@pytest.mark.asyncio
async def test_legacy_run_identity_is_captured_before_the_first_move(tmp_path):
    _, cron, job = seed(tmp_path)
    await cron.start()
    try:
        cron.get_job(job.id).state.run_history.append(CronRunRecord(run_at_ms=123, status="ok"))
        cron._save_store()
        moved = cron.change_binding(job.id, revision=binding_revision(cron.get_job(job.id)),
                                    binding=target_binding(), message="Reviewed")
        assert moved.state.run_history[0].session_key == "websocket:source"
        assert CronService(cron.store_path).get_job(job.id).state.run_history == moved.state.run_history
    finally:
        cron.stop()


@pytest.mark.asyncio
async def test_target_identity_scope_and_channel_lifecycle(tmp_path):
    sessions, _, job = seed(tmp_path)
    (tmp_path / "other").mkdir()
    workspaces = WebUIWorkspaceController(session_manager=sessions,
        default_workspace=tmp_path / "workspace", default_restrict_to_workspace=False)
    for key, metadata in [
        ("websocket:other-project", {"workspace_scope": {"project_path": str(tmp_path / "other"), "access_mode": "full"}}),
        ("websocket:restricted", {"workspace_scope": {"project_path": str(tmp_path / "workspace"), "access_mode": "restricted"}}),
        ("telegram:old-ambiguous", {}),
        ("unified:default", {"_compaction_route": {"channel": "telegram", "chat_id": "-100"}}),
    ]:
        session = sessions.get_or_create(key)
        session.metadata.update(metadata)
        sessions.save(session)
    chats = await automation_chats(job, sessions, workspaces, {"telegram": {"running": True}})
    assert {chat.binding.session_key for chat in chats} == {"websocket:source", "telegram:-100:topic:42"}
    target = next(chat for chat in chats if chat.title == "Product team")
    assert target.binding == target_binding()
    assert set(target.public_payload()) == {"id", "title", "channel"}
    assert "-100" not in json.dumps(target.public_payload())
    assert len(await automation_chats(job, sessions, workspaces, {})) == 1
    job.payload.session_key = "telegram:-100:topic:42"
    job.payload.origin_channel = "telegram"
    job.payload.origin_chat_id = "-100"
    offline = await automation_chats(job, sessions, workspaces, {})
    current = next(chat for chat in offline if chat.title == "Product team")
    assert current.public_payload()["unavailable"] is True
    session = sessions.get_or_create("websocket:source")
    await sessions.state.update_metadata(session.key, {"title": "Product team"})
    duplicates = await automation_chats(job, sessions, workspaces, {})
    assert len({chat.title for chat in duplicates}) == 2
    assert all(" · @" in chat.title for chat in duplicates)


@pytest.mark.asyncio
async def test_untitled_chat_uses_message_preview_until_renamed(tmp_path):
    sessions, _, job = seed(tmp_path)
    chat = sessions.get_or_create("websocket:reminder")
    chat.add_message("user", "十分钟后提醒我喝水")
    sessions.save(chat)
    workspaces = WebUIWorkspaceController(session_manager=sessions,
        default_workspace=tmp_path / "workspace", default_restrict_to_workspace=False)
    chats = await automation_chats(job, sessions, workspaces, {})
    choice = next(item for item in chats if item.binding.session_key == chat.key)
    assert choice.public_payload()["title"] == "十分钟后提醒我喝水"
    await sessions.state.update_metadata(chat.key, {"title": "My reminders"})
    renamed = next(item for item in await automation_chats(job, sessions, workspaces, {})
                   if item.binding.session_key == chat.key)
    assert renamed.id == choice.id
    assert renamed.title == "My reminders"


async def mutate(ws, values, job_id):
    request_id = str(uuid.uuid4())
    await ws.send(json.dumps({"type": "webui_request", "request_id": request_id,
        "action": "automation.change_chat", "payload": {"id": job_id, "values": values}}))
    async with asyncio.timeout(5):
        while True:
            response = json.loads(await ws.recv())
            if response.get("request_id") == request_id and response.get("event") == "webui_response":
                return response


@pytest.mark.asyncio
@pytest.mark.parametrize("target_channel", ["telegram", "websocket"])
async def test_real_gateway_move_run_reload_and_previous_result(tmp_path, target_channel):
    sessions, cron, job = seed(tmp_path)
    if target_channel == "websocket":
        target_session = sessions.get_or_create("websocket:destination")
        target_session.metadata["title"] = "Report inbox"
        target_session.add_message("user", "Report inbox")
        sessions.save(target_session)
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = False
    provider.estimate_prompt_tokens.return_value = (100, "test")
    requests = []
    async def reply(**kwargs):
        requests.append(kwargs["messages"])
        return LLMResponse(content="Synthetic result")
    provider.chat_stream_with_retry = reply
    bus = MessageBus()
    agent = make_agent_loop(bus=bus, provider=provider, workspace=tmp_path / "workspace",
        model="test-model", session_manager=sessions, tools_config=Config().tools)
    agent.tools.get_definitions = MagicMock(return_value=[])
    async def execute(job):
        return await run_bound_cron_job(job, agent=agent, cron=cron)
    cron.on_job = execute
    await cron.start()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    cfg = WebSocketConfig.model_validate({"enabled": True, "host": "127.0.0.1", "port": port,
        "path": "/ws", "allowFrom": ["*"], "websocketRequiresToken": True})
    gateway = build_gateway_services(config=cfg, bus=bus, session_manager=sessions,
        static_dist_path=None, workspace_path=tmp_path / "workspace", default_restrict_to_workspace=False,
        runtime_model_name=None, runtime_surface="browser", runtime_capabilities_overrides=None,
        cron_service=cron, channel_runtime_status=lambda: {"telegram": {"running": True}})
    channel = WebSocketChannel(cfg, bus, gateway=gateway)
    server = asyncio.create_task(channel.start())
    client = None
    try:
        async def run_and_report():
            assert await run_cron_job(cron, job.id)
            notice = await asyncio.wait_for(bus.consume_inbound(), 3)
            await agent._dispatch_inbound(notice)
            async with asyncio.timeout(5):
                while notice.session_key in agent._pending_queues:
                    await asyncio.sleep(.01)

        await run_and_report()
        old = cron.get_job(job.id)
        old_run = old.state.run_history[-1]
        token = gateway.tokens.issue_token(60, audience="webui")
        async with asyncio.timeout(5):
            while client is None:
                try:
                    client = await websockets.connect(f"ws://127.0.0.1:{port}/ws?token={token}")
                except OSError:
                    await asyncio.sleep(.01)
        assert json.loads(await client.recv())["event"] == "ready"
        api_token = gateway.tokens.issue_api_token(60)
        async with httpx.AsyncClient(trust_env=False) as http:
            session_jobs = await http.get(
                f"http://127.0.0.1:{port}/api/sessions/websocket%3Asource/automations",
                headers={"Authorization": f"Bearer {api_token}"},
            )
            assert session_jobs.status_code == 200
            detail = session_jobs.json()["jobs"][0]
            assert detail["origin"]["session_key"] == "websocket:source"
            assert detail["origin"]["title"] == "Daily report"
            assert detail["protected"] is False
            assert detail["chat_binding_revision"] == binding_revision(old)
            assert detail["state"]["run_history"][0]["status"] == "ok"
            url = f"http://127.0.0.1:{port}/api/webui/automations/chats?id={job.id}"
            assert (await http.get(url)).status_code == 401
            result = await http.get(url, headers={"Authorization": f"Bearer {api_token}"})
            assert result.status_code == 200
            data = result.json()
            target = next(chat for chat in data["chats"]
                          if chat["title"] == ("Product team" if target_channel == "telegram" else "Report inbox"))
            direct = await http.get(
                f"http://127.0.0.1:{port}/api/webui/automations/change-chat?id={job.id}",
                headers={"Authorization": f"Bearer {api_token}"},
            )
            assert direct.status_code == 405
        values = {"target_id": target["id"], "revision": data["revision"], "message": "Summarize this chat"}
        assert not (await mutate(client, {**values, "chat_id": "forged"}, job.id))["ok"]
        assert not (await mutate(client, {**values, "revision": "stale"}, job.id))["ok"]
        assert not (await mutate(client, {**values, "target_id": "forged"}, job.id))["ok"]
        changed = await mutate(client, values, job.id)
        assert changed["ok"], changed
        moved = CronService(cron.store_path).get_job(job.id)
        assert moved.payload.origin_metadata == ({"message_thread_id": 42} if target_channel == "telegram" else {})
        assert moved.state.next_run_at_ms == old.state.next_run_at_ms
        assert cron_run_response(cron.store_path.parent / "runs", moved, old_run) == "Synthetic result"
        assert not (await mutate(client, values, job.id))["ok"]
        await run_and_report()
        assert target["title"] not in json.dumps(requests[-2])
        assert target["title"] in json.dumps(requests[-1])
        assert "Daily report" not in json.dumps(requests[-1])
        outgoing = []
        while bus.outbound_size:
            outgoing.append(await bus.consume_outbound())
        target_chat_id = "-100" if target_channel == "telegram" else "destination"
        delivered = [msg for msg in outgoing if msg.content == "Synthetic result" and msg.chat_id == target_chat_id]
        assert len(delivered) == 1
        assert delivered[0].channel == target_channel
        if target_channel == "telegram":
            assert delivered[0].metadata["message_thread_id"] == 42
        moved = CronService(cron.store_path).get_job(job.id)
        for run in moved.state.run_history:
            assert cron_run_response(cron.store_path.parent / "runs", moved, run) == "Synthetic result"
        history = serialize_automation_jobs([moved], include_details=True)[0]["state"]["run_history"]
        expected_history = ["websocket:source", None if target_channel == "telegram" else "websocket:destination"]
        assert [run["webui_session_key"] for run in history] == expected_history
        await agent.process_direct("Explain the report you just sent.",
            session_key=moved.payload.session_key, channel=target_channel, chat_id=target_chat_id)
        assert any(row.get("role") == "assistant" and row.get("content") == "Synthetic result"
                   for row in requests[-1])
        if target_channel == "websocket":
            for msg in outgoing:
                if msg.channel == "websocket":
                    await channel.send(msg)
            async with httpx.AsyncClient(trust_env=False) as http:
                opened = await http.get(
                    f"http://127.0.0.1:{port}/api/sessions/websocket%3Adestination/webui-thread",
                    headers={"Authorization": f"Bearer {api_token}"},
                )
                assert opened.status_code == 200
                assert "Synthetic result" in opened.text
            async def delete(confirm=False):
                request_id = str(uuid.uuid4())
                await client.send(json.dumps({"type": "webui_request", "request_id": request_id,
                    "action": "session.delete", "payload": {
                        "key": "websocket:destination", "confirmed_automation_ids": [job.id] if confirm else [],
                    }}))
                async with asyncio.timeout(5):
                    while True:
                        response = json.loads(await client.recv())
                        if response.get("request_id") == request_id:
                            assert response["ok"], response
                            return response["result"]
            blocked = await delete()
            assert blocked["blocked_by_automations"]
            assert blocked["automations"][0]["id"] == job.id
            assert cron.get_job(job.id) is not None
            assert (await delete(confirm=True))["deleted"]
            assert cron.get_job(job.id) is None
            assert sessions.read_session_file("websocket:destination") is None
            assert sessions.read_session_file("websocket:source") is not None
            assert not await run_cron_job(cron, job.id)
            return
        cron.change_binding(job.id, revision=binding_revision(moved),
                            binding=CronBinding("websocket:source", "websocket", "source", {}), message="Back")
        history = serialize_automation_jobs([cron.get_job(job.id)], include_details=True)[0]["state"]["run_history"]
        assert [run["webui_session_key"] for run in history] == expected_history
    finally:
        if client is not None:
            await client.close()
        await channel.stop()
        await asyncio.wait_for(server, 5)
        cron.stop()
        await agent.aclose()


async def test_move_to_linear_keeps_only_the_destination_across_restart(tmp_path):
    sessions, cron, job = seed(tmp_path)
    workspaces = WebUIWorkspaceController(session_manager=sessions,
        default_workspace=tmp_path / "workspace", default_restrict_to_workspace=False)
    address = {"organization_id": "org", "agent_session_id": "target"}
    session = sessions.get_or_create("linear:target")
    msg = InboundMessage(channel="linear", sender_id="user", chat_id="target", content="hi",
                         metadata={"linear": {**address, "delivery_id": "old"}})
    TurnDeliveryFactory(MessageBus()).create(msg, session.key).remember_session_route(session.metadata)
    session.add_message("user", "hi")
    sessions.save(session)
    chats = await automation_chats(job, sessions, workspaces, {"linear": {"running": True}})
    target = next(chat for chat in chats if chat.binding.channel == "linear")
    await cron.start()
    try:
        cron.change_binding(job.id, revision=binding_revision(cron.get_job(job.id)),
                            binding=target.binding, message="Check CI")
    finally:
        await cron.aclose()
    saved = CronService(cron.store_path).get_job(job.id)
    assert saved.payload.origin_metadata == {"linear": address}


@pytest.mark.parametrize(
    ("metadata", "title"),
    [
        ({"title": "推特大战场"}, "推特大战场"),
        ({"title": "<think>internal</think>Release planning"}, "Release planning"),
        ({"title": 42}, ""),
        ({}, ""),
    ],
)
def test_linked_chat_title_reads_current_session_metadata(
    tmp_path: Path, metadata: dict[str, Any], title: str,
) -> None:
    manager = SessionManager(tmp_path)
    key = "websocket:linked-chat"
    session = manager.get_or_create(key)
    session.metadata.update(metadata)
    session.add_message("user", "Original message preview")
    manager.save(session)
    cron = CronJob(
        id="reminder", name="Drink water",
        payload=CronPayload(
            message="Take a break", session_key=key,
            origin_channel="websocket", origin_chat_id="linked-chat",
        ),
    )
    trigger = LocalTrigger(
        id="trigger", name="Build finished", enabled=True,
        channel="websocket", chat_id="linked-chat", session_key=key,
    )

    for expected in (title, "Updated title"):
        rows = serialize_automation_jobs(
            [cron, trigger], local_trigger_store=LocalTriggerStore(tmp_path), include_details=True, session_manager=manager,
        )
        for row in rows:
            assert row["origin"] == {
                "session_key": key,
                "channel": "websocket",
                "chat_id": "linked-chat",
                "title": expected,
                "preview": "Original message preview",
            }
        manager.update_session_metadata(key, {"title": "Updated title"})

    assert cron.payload.session_key == key
    assert cron.payload.message == "Take a break"
    assert trigger.session_key == key


def test_origin_preview_finds_user_prompt_after_201_tool_messages(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    key = "websocket:tool-heavy-chat"
    session = manager.get_or_create(key)
    for i in range(201):
        session.messages.append({"role": "tool", "content": f"tool output {i}", "tool_call_id": f"call_{i}"})
    session.add_message("user", "User prompt after 201 tools")
    manager.save(session)

    cron = CronJob(
        id="after-tools",
        name="Check build",
        payload=CronPayload(
            message="Check status",
            session_key=key,
            origin_channel="websocket",
            origin_chat_id="tool-heavy-chat",
        ),
    )
    rows = serialize_automation_jobs([cron], include_details=True, session_manager=manager)
    assert rows[0]["origin"]["preview"] == "User prompt after 201 tools"


def test_origin_preview_prefers_canonical_model_prompt_over_display_history(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    key = "websocket:divergent-preview-chat"
    session = manager.get_or_create(key)
    session.add_message("user", "Canonical model prompt")
    manager.save(session)
    from agent.session_helpers import append_session_history

    append_session_history(
        manager,
        key,
        [
            HistoryFact(
                kind=HistoryKind.INPUT,
                content={"text": "Different display prompt", "input_id": "in-1"},
                turn_id="turn-1",
            )
        ],
    )

    cron = CronJob(
        id="divergent",
        name="Check status",
        payload=CronPayload(
            message="Ping",
            session_key=key,
            origin_channel="websocket",
            origin_chat_id="divergent-preview-chat",
        ),
    )
    rows = serialize_automation_jobs([cron], include_details=True, session_manager=manager)
    assert rows[0]["origin"]["preview"] == "Canonical model prompt"


def _job_with_run(run: CronRunRecord) -> CronJob:
    job = CronJob(id="job-1", name="Reminder", schedule=CronSchedule(kind="every", every_ms=60000),
                  payload=CronPayload(message="private prompt", session_key="websocket:one"))
    job.state.run_history = [run]
    return job


def _write_result(path: Path, run_id: str, **changes: object) -> None:
    write_run_record(path, run_id, {
        "job_id": "job-1", "session_key": "websocket:one", "status": "ok",
        "response": "The selected response", "rendered_prompt": "private prompt", **changes,
    })


def test_reads_explicit_identity_not_the_latest_run(tmp_path: Path) -> None:
    run = CronRunRecord(run_at_ms=1000, status="ok", duration_ms=100, run_id="job-1:1001:one")
    job = _job_with_run(run)
    _write_result(tmp_path, run.run_id)
    _write_result(tmp_path, "job-1:2001:two", response="The latest response")
    assert cron_run_response(tmp_path, job, run) == "The selected response"


@pytest.mark.parametrize("changes", [
    {"job_id": "other"}, {"session_key": "websocket:other"}, {"status": "error"},
    {"response": {"secret": "not text"}},
])
def test_validates_result_identity_and_response(tmp_path: Path, changes: dict[str, object]) -> None:
    run = CronRunRecord(1000, "ok", 100, run_id="job-1:1001:one")
    _write_result(tmp_path, "job-1:1001:one", **changes)
    assert cron_run_response(tmp_path, _job_with_run(run), run) is None


def test_legacy_lookup_is_unique_and_confined_to_the_execution_interval(tmp_path: Path) -> None:
    run = CronRunRecord(1000, "ok", 100)
    job = _job_with_run(run)
    _write_result(tmp_path, "job-1:900:old", response="old")
    _write_result(tmp_path, "job-1:1002:one")
    _write_result(tmp_path, "job-1:1200:later", response="later")
    assert cron_run_response(tmp_path, job, run) == "The selected response"
    _write_result(tmp_path, "job-1:1003:ambiguous", response="different")
    assert cron_run_response(tmp_path, job, run) is None


def test_overlapping_history_does_not_borrow_another_runs_output(tmp_path: Path) -> None:
    run = CronRunRecord(1000, "ok", 100)
    job = _job_with_run(run)
    job.state.run_history.append(CronRunRecord(1001, "ok", 99))
    _write_result(tmp_path, "job-1:1002:other")
    assert cron_run_response(tmp_path, job, run) is None


def test_missing_record_is_distinct_from_empty_response(tmp_path: Path) -> None:
    run = CronRunRecord(1000, "ok", 100, run_id="job-1:1001:one")
    job = _job_with_run(run)
    assert cron_run_response(tmp_path, job, run) is None
    _write_result(tmp_path, "job-1:1001:one", response="")
    assert cron_run_response(tmp_path, job, run) == ""


def test_result_path_cannot_escape_the_runs_directory(tmp_path: Path) -> None:
    run = CronRunRecord(1000, "ok", 100, run_id="../private")
    runs = tmp_path / "runs"
    runs.mkdir()
    _write_result(tmp_path, "private", response="outside")
    assert cron_run_response(runs, _job_with_run(run), run) is None
    (runs / "broken.json").write_text("{", encoding="utf-8")
    run.run_id = "broken"
    assert cron_run_response(runs, _job_with_run(run), run) is None


def test_local_trigger_uses_exact_delivery_time_and_session(tmp_path: Path) -> None:
    trigger = LocalTrigger("trg_one", "Reminder", True, "websocket", "one", "websocket:one")
    run = TriggerRunRecord(1000, "ok")
    for run_id, created, response in [("delivery-one", 1000, "first"), ("delivery-two", 2000, "latest")]:
        write_run_record(tmp_path, run_id, {
            "trigger_id": trigger.id, "session_key": trigger.session_key,
            "created_at_ms": created, "status": "ok", "response": response,
        })
    assert trigger_run_response(tmp_path, trigger, run) == "first"
    trigger.session_key = "websocket:other"
    assert trigger_run_response(tmp_path, trigger, run) is None


async def test_new_cron_run_identity_survives_reload(tmp_path: Path) -> None:
    agent = MagicMock()
    agent.subagents.run_scheduled_task = AsyncMock(return_value=ScheduledTaskResult("child", "reply"))

    async def execute(job: CronJob) -> CronRunResult:
        return await run_bound_cron_job(job, agent=agent, cron=service)

    service = CronService(tmp_path / "jobs.json", on_job=execute)
    job = service.add_job(name="Reminder", schedule=CronSchedule(kind="every", every_ms=60000),
                          message="hi", session_key="websocket:one", origin_channel="websocket",
                          origin_chat_id="one")
    assert await run_cron_job(service, job.id, force=True)
    reloaded = CronService(tmp_path / "jobs.json").get_job(job.id)
    assert reloaded is not None
    record = reloaded.state.run_history[-1]
    assert record.run_id is not None
    assert cron_run_response(tmp_path / "runs", reloaded, record) == "reply"
    assert CronRunRecord.from_store_dict({"runAtMs": 1000, "status": "ok", "runId": 42}).run_id is None
