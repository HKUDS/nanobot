import asyncio
import hashlib
import json
import subprocess
import sys
import textwrap
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from urllib.parse import quote

import pytest
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.agent.memory import Consolidator
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.subagent import SubagentControlError, SubagentManager
from nanobot.agent.subagent_sessions import SUBAGENT, TASK_METADATA_KEY, SubagentSessions
from nanobot.agent.subagent_status import SubagentStatus
from nanobot.agent.tools.context import RequestContext, current_request_context, request_context
from nanobot.agent.tools.session_messages import SendSessionMessageTool
from nanobot.agent.tools.sessions import ReadSessionTool, SearchSessionsTool
from nanobot.agent.tools.subagent import SubagentTool
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import SubagentTaskChanged
from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.providers.base import (
    GenerationSettings,
    LLMProvider,
    LLMResponse,
    ProviderConversationState,
    ToolCallRequest,
)
from nanobot.session.jsonl_migration import WORKSPACE_BACKUP_DIR
from nanobot.session.location import SessionLocation
from nanobot.session.manager import SessionManager, SessionPolicy
from nanobot.session.session_handles import SessionHandleResolver
from nanobot.session.sqlite_store import SqliteSessionStore
from nanobot.session.summary import SessionSummaryCheckpoint, is_summary_checkpoint
from nanobot.session.types import PARENT_SESSION_KEY, SESSION_TYPE_KEY
from nanobot.session.webui_turns import WebuiTurnCoordinator
from nanobot.utils.llm_runtime import LLMRuntime
from nanobot.webui.gateway_services import build_gateway_services


def manager_with_storage(workspace, sessions_root):
    sessions = SessionManager(workspace, sessions_root=sessions_root)
    manager = SubagentManager(
        workspace=workspace, bus=MessageBus(), max_tool_result_chars=16000,
        consolidator=MagicMock(spec=Consolidator), session_manager=sessions,
    )
    provider = MagicMock(spec=LLMProvider)
    provider.generation = GenerationSettings()
    runtime = LLMRuntime.capture(provider, "test", context_window_tokens=128000)
    return manager, sessions, runtime


def gateway_for(manager, sessions, workspace):
    gateway = build_gateway_services(
        config=WebSocketConfig(), bus=manager.bus, session_manager=sessions,
        static_dist_path=None, workspace_path=workspace, default_restrict_to_workspace=True,
        config_path=workspace.parent / "config.json", runtime_model_name=None,
        runtime_surface="gateway", runtime_capabilities_overrides=None, subagent_manager=manager,
    )
    token = gateway.tokens.issue_api_token(60)
    return gateway, SimpleNamespace(remote_address=("127.0.0.1", 12345)), Headers({"Authorization": f"Bearer {token}"})


async def wait_for_model_requests(manager, task_id, requests, count):
    task = manager._running_tasks[task_id]
    for _ in range(count):
        request = asyncio.create_task(requests.get())
        try:
            done, _ = await asyncio.wait(
                (request, task), timeout=5, return_when=asyncio.FIRST_COMPLETED,
            )
            if task in done:
                result = task.result()
                status = manager.check(task_id, "websocket:parent")
                pytest.fail(
                    "subagent ended before its activity was ready: "
                    f"state={status.state}, error={status.error!r}, result={result!r}"
                )
            assert request in done, "subagent made no progress to its next model request"
        finally:
            request.cancel()
            await asyncio.gather(request, return_exceptions=True)


@pytest.mark.asyncio
async def test_windowed_task_reads_connection_budget_and_edge_states(tmp_path, monkeypatch):
    # Windowed reads limit history, include tracked + active work, and reject malformed queries
    case = tmp_path / "windowed"
    manager, sessions, runtime = manager_with_storage(case / "agent", case / "sessions")
    await sessions.state.get("websocket:parent")
    await sessions.state.get("websocket:other")

    async def saved(target_sessions, task_id, owner, *, turn_id="turn-a"):
        status = SubagentStatus(
            task_id=task_id, label=task_id, task_description=task_id, owner=owner,
            started_at=0, finished_at=1, state="done", completed_at=1,
            origin_turn_id=turn_id,
        )
        await target_sessions.state.create_child(
            owner, SubagentSessions.key(task_id),
            metadata={SESSION_TYPE_KEY: SUBAGENT.name, TASK_METADATA_KEY: SubagentSessions._payload(status)},
            content=task_id, policy=SessionPolicy(),
        )

    await saved(sessions, "a", "websocket:parent")
    await saved(sessions, "b", "websocket:parent", turn_id="turn-b")
    # A task with no origin is only reachable while the caller still tracks it.
    await saved(sessions, "unknown", "websocket:parent", turn_id=None)
    await saved(sessions, "foreign", "websocket:other")
    entered = asyncio.Event()

    async def blocked(spec):
        entered.set()
        await asyncio.Event().wait()

    manager.runner.run = blocked
    await manager.spawn("active", session_key="websocket:parent", runtime=runtime)
    await asyncio.wait_for(entered.wait(), timeout=2)
    active_id, = manager._tasks
    gateway, connection, headers = gateway_for(manager, sessions, case / "agent")
    path = "/api/sessions/websocket%3Aparent/subagents"
    try:
        response = await gateway.http.dispatch(
            connection, Request(path + "?scope=window&turn_id=turn-a", headers),
        )
        assert response.status_code == 200
        assert {task["task_id"] for task in json.loads(response.body)["tasks"]} == {"a", active_id}
        tracked = await gateway.http.dispatch(
            connection, Request(path + "?scope=window&track=b&track=foreign", headers),
        )
        # Live work is always included; tracked tasks outside the loaded turns come along.
        assert {task["task_id"] for task in json.loads(tracked.body)["tasks"]} == {active_id, "b"}
        legacy_read = await gateway.http.dispatch(connection, Request(path, headers))
        assert {task["task_id"] for task in json.loads(legacy_read.body)["tasks"]} == {
            "a", "b", "unknown", active_id,
        }
        for invalid in ("?scope=window&turn_id=", "?scope=everything"):
            malformed = await gateway.http.dispatch(connection, Request(path + invalid, headers))
            assert malformed.status_code == 400, invalid
    finally:
        await manager.close()

    # Windowed task read opens one store connection across turns and tracked tasks
    conn_case = tmp_path / "single_conn"
    manager, sessions, _runtime = manager_with_storage(conn_case / "agent", conn_case / "sessions")
    await sessions.state.get("websocket:parent")
    for task_id, turn_id in (
        ("in-window", "turn-window"),
        ("tracked-1", "turn-old"),
        ("tracked-2", "turn-old"),
        ("tracked-3", "turn-old"),
    ):
        await saved(sessions, task_id, "websocket:parent", turn_id=turn_id)

    opened = 0
    original = SqliteSessionStore._open_connection

    def counting(self, *, worker: bool = False):
        nonlocal opened
        opened += 1
        return original(self, worker=worker)

    with monkeypatch.context() as mp:
        mp.setattr(SqliteSessionStore, "_open_connection", counting)
        try:
            statuses = await manager.read_statuses_for_session(
                "websocket:parent", turns=["turn-window"],
                tracked=["tracked-1", "tracked-2", "tracked-3"],
            )
            # Tracked work outside the window stays visible, and the whole read shares
            # one connection instead of one per tracked task.
            assert set(statuses) == {"in-window", "tracked-1", "tracked-2", "tracked-3"}
            assert opened == 1
        finally:
            await manager.close()

    # New unsaved parent returns an empty task collection without creating metadata
    unsaved_case = tmp_path / "unsaved_parent"
    workspace = unsaved_case / "agent"
    manager, sessions, _ = manager_with_storage(workspace, unsaved_case / "sessions")
    gateway, connection, headers = gateway_for(manager, sessions, workspace)
    key = "websocket:new-chat"
    try:
        response = await gateway.http.dispatch(
            connection, Request(f"/api/sessions/{quote(key, safe='')}/subagents", headers),
        )
        assert response.status_code == 200
        assert json.loads(response.body) == {"tasks": []}
        assert response.headers["Cache-Control"] == "no-store"
        assert sessions.read_session_metadata(key) is None
    finally:
        await manager.close()

    # Unreadable/corrupted task history returns 503 rather than an empty list
    corrupt_case = tmp_path / "corrupt"
    manager, sessions, runtime = manager_with_storage(corrupt_case / "agent", corrupt_case / "sessions")
    parent = sessions.get_or_create("websocket:parent")
    sessions.save(parent)
    manager.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="Verified"))
    await manager.run_inline("inspect", session_key=parent.key, runtime=runtime)
    task_id, = manager.statuses_for_session(parent.key)
    child = sessions.get_existing(SubagentSessions.key(task_id))
    child.metadata[TASK_METADATA_KEY] = "damaged"
    await sessions.state.update_metadata(child.key, {TASK_METADATA_KEY: "damaged"})
    gateway, connection, headers = gateway_for(manager, sessions, corrupt_case / "agent")
    try:
        path = f"/api/sessions/{quote(parent.key, safe='')}/subagents"
        response = await gateway.http.dispatch(connection, Request(path, headers))
        assert response.status_code == 503
        assert "task history unavailable" in response.body.decode()
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_child_thread_replay_tool_diffs_and_hosted_activity(tmp_path):
    # Child thread reads through parent without new persistence, enforces auth/scoping, and replays after restart
    case = tmp_path / "thread"
    workspace, root = case / "agent", case / "sessions"
    workspace.mkdir(parents=True)
    (workspace / "config.txt").write_text("configured value", encoding="utf-8")
    manager, sessions, runtime = manager_with_storage(workspace, root)
    model_requests, release = asyncio.Queue(), asyncio.Event()
    final_text = ("## Findings\n\n" + "Verified configuration.\n" * 1000).rstrip()
    calls = 0

    async def respond_basic(**_kwargs):
        nonlocal calls
        calls += 1
        model_requests.put_nowait(None)
        if calls == 1:
            return LLMResponse(content="Inspecting configuration", tool_calls=[
                ToolCallRequest("read-config", "read_file", {"path": "config.txt"}),
            ])
        await release.wait()
        return LLMResponse(content=final_text)

    runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=respond_basic)
    gateway, connection, headers = gateway_for(manager, sessions, workspace)
    try:
        await manager.spawn("Inspect configuration", session_key="websocket:parent", runtime=runtime)
        task_id, = manager.statuses_for_session("websocket:parent")
        # Bound each round, rather than the combined startup/tool/persistence work.
        await wait_for_model_requests(manager, task_id, model_requests, 2)
        child_key = SubagentSessions.key(task_id)
        path = f"/api/sessions/websocket%3Aparent/subagents/{task_id}/webui-thread"
        files_before = set(root.rglob("*"))
        denied = await gateway.http.dispatch(connection, Request(path, Headers()))
        assert denied.status_code == 401
        unknown = []
        for candidate in (path.replace("parent", "other"), path.replace(task_id, "missing")):
            response = await gateway.http.dispatch(connection, Request(candidate, headers))
            assert response.status_code == 404
            unknown.append(response.body)
        assert unknown[0] == unknown[1]
        direct = await gateway.http.dispatch(connection, Request(
            f"/api/sessions/{quote(child_key, safe='')}/webui-thread", headers,
        ))
        assert direct.status_code == 404
        response = await gateway.http.dispatch(connection, Request(path, headers))
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        running = json.loads(response.body)
        assert running["active_turn_id"]
        assert [(event["event"], event.get("text")) for event in running["events"][:2]] == [
            ("user_message", "Inspect configuration"), ("message", "Inspecting configuration"),
        ]
        tool = next(event for event in running["events"] if event.get("kind") == "tool_hint")
        assert tool["tool_events"][0]["phase"] == "end"
        assert "configured value" in tool["tool_events"][0]["result"]
        assert set(root.rglob("*")) == files_before
        release.set()
        await asyncio.gather(*list(manager._running_tasks.values()))
        assert len(manager.check(task_id, "websocket:parent").result) == 16000
        await manager.close()
        manager, sessions, _ = manager_with_storage(workspace, root)
        gateway, connection, headers = gateway_for(manager, sessions, workspace)
        response = await gateway.http.dispatch(connection, Request(path, headers))
        completed = json.loads(response.body)
        assert completed["active_turn_id"] is None
        assert next(event["text"] for event in completed["events"] if event.get("turn_phase") == "answer") == final_text
        assert [event["projection_id"] for event in completed["events"][:3]] == [
            event["projection_id"] for event in running["events"]
        ]
        assert manager.get_running_count() == 0
        deleted = await gateway.http.dispatch_webui_mutation(connection, "session.delete", {"key": "websocket:parent"})
        assert deleted.status_code == 200
        assert (await gateway.http.dispatch(connection, Request(path, headers))).status_code == 404
    finally:
        release.set()
        await manager.close()

    # Child activity replays real tool errors and file diffs even after edited file is removed
    diff_case = tmp_path / "diffs"
    workspace, root = diff_case / "agent", diff_case / "sessions"
    workspace.mkdir(parents=True)
    (workspace / "example.txt").write_text("before\n", encoding="utf-8")
    manager, sessions, runtime = manager_with_storage(workspace, root)
    model_requests = asyncio.Queue()
    release = asyncio.Event()
    responses = iter([
        LLMResponse(content="Read the file", tool_calls=[
            ToolCallRequest("read", "read_file", {"path": "example.txt"}),
        ]),
        LLMResponse(content="Edit the file", tool_calls=[
            ToolCallRequest("edit", "apply_patch", {"edits": [{
                "path": "example.txt", "action": "replace", "old_text": "before", "new_text": "after",
            }]}),
        ]),
        LLMResponse(content="Extend the file", tool_calls=[
            ToolCallRequest("extend", "write_file", {"path": "example.txt", "content": "after\nextra\n"}),
        ]),
        LLMResponse(content="Check the missing file", tool_calls=[
            ToolCallRequest("missing", "read_file", {"path": "missing.txt"}),
        ]),
    ])

    async def respond_diffs(**kwargs):
        for message in kwargs["messages"]:
            assert not ({"tool_events", "file_edit_events"} & message.keys())
        response = next(responses, None)
        model_requests.put_nowait(None)
        if response is not None:
            return response
        await release.wait()
        return LLMResponse(content="Edited the file; the other file does not exist.")

    runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=respond_diffs)
    gateway, connection, headers = gateway_for(manager, sessions, workspace)
    try:
        await manager.spawn("Edit and inspect files", session_key="websocket:parent", runtime=runtime)
        task_id, = manager.statuses_for_session("websocket:parent")
        await wait_for_model_requests(manager, task_id, model_requests, 5)
        path = f"/api/sessions/websocket%3Aparent/subagents/{task_id}/webui-thread"

        async def assert_activity(gw, conn, hdrs):
            before = {file.name: file.read_bytes() for file in root.glob("*.jsonl")}
            response = await gw.http.dispatch(conn, Request(path, hdrs))
            assert response.status_code == 200
            thread = json.loads(response.body)
            tools = [tool for event in thread["events"] for tool in event.get("tool_events", [])]
            failure = next(tool for tool in tools if tool["call_id"] == "missing" and tool["phase"] == "error")
            assert "File not found" in failure["error"]
            edits = [edit for event in thread["events"] if event["event"] == "file_edit" for edit in event["edits"]]
            first, second = [edit for edit in edits if edit["phase"] == "end"]
            assert first["added"] == first["deleted"] == 1
            assert "turn_diff" not in first
            assert "+after" in first["diff"]["text"] and "-before" in first["diff"]["text"]
            assert (second["added"], second["deleted"]) == (1, 0)
            assert "+extra" in second["diff"]["text"]
            net = second["turn_diff"]
            assert (net["added"], net["deleted"]) == (2, 1)
            assert all(line in net["diff"]["text"].splitlines() for line in ("-before", "+after", "+extra"))
            assert {file.name: file.read_bytes() for file in root.glob("*.jsonl")} == before
            return thread

        assert (await assert_activity(gateway, connection, headers))["active_turn_id"]
        assert (workspace / "example.txt").read_text(encoding="utf-8") == "after\nextra\n"
        release.set()
        await asyncio.gather(*list(manager._running_tasks.values()))
        await manager.close()
        (workspace / "example.txt").unlink()  # Replaying either diff must not require the current file.
        manager, sessions, _ = manager_with_storage(workspace, root)
        gateway, connection, headers = gateway_for(manager, sessions, workspace)
        assert (await assert_activity(gateway, connection, headers))["active_turn_id"] is None
        assert manager.check(task_id, "websocket:parent").state == "done"
    finally:
        release.set()
        await manager.close()

    # Provider-hosted tool activity is visible before response and replays in order
    hosted_case = tmp_path / "hosted"
    workspace, root = hosted_case / "agent", hosted_case / "sessions"
    workspace.mkdir(parents=True)
    manager, sessions, runtime = manager_with_storage(workspace, root)
    entered, release = asyncio.Event(), asyncio.Event()

    async def respond_hosted(*, on_tool_call_delta, messages, **_kwargs):
        assert all(not ({"tool_events", "file_edit_events"} & message.keys()) for message in messages)
        activity = {
            "kind": "hosted_tool", "call_id": "hosted-search", "name": "web_search",
            "arguments": {"query": "nanobot"},
        }
        await on_tool_call_delta({**activity, "phase": "start"})
        entered.set()
        await release.wait()
        await on_tool_call_delta({**activity, "phase": "end", "result": "Found documentation"})
        return LLMResponse(content="## Findings\n\nFound documentation.")

    runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=respond_hosted)
    gateway, connection, headers = gateway_for(manager, sessions, workspace)
    try:
        await manager.spawn("Search documentation", session_key="websocket:parent", runtime=runtime)
        await asyncio.wait_for(entered.wait(), 5)
        task_id, = manager.statuses_for_session("websocket:parent")
        path = f"/api/sessions/websocket%3Aparent/subagents/{task_id}/webui-thread"
        response = await gateway.http.dispatch(connection, Request(path, headers))
        running = json.loads(response.body)
        tool = next(event for event in running["events"] if event.get("kind") == "tool_hint")
        assert tool["tool_events"][0]["phase"] == "start"
        assert running["active_turn_id"]
        _, child = manager.read_session(task_id, "websocket:parent")
        assert child.get_history() == [{"role": "user", "content": "Search documentation"}]

        release.set()
        await asyncio.gather(*list(manager._running_tasks.values()))
        await manager.close()
        manager, sessions, _ = manager_with_storage(workspace, root)
        gateway, connection, headers = gateway_for(manager, sessions, workspace)
        response = await gateway.http.dispatch(connection, Request(path, headers))
        completed = json.loads(response.body)
        assert completed["active_turn_id"] is None
        activity_index = next(i for i, event in enumerate(completed["events"]) if event.get("kind") == "tool_hint")
        answer_index = next(i for i, event in enumerate(completed["events"]) if event.get("turn_phase") == "answer")
        assert activity_index < answer_index
        tool = completed["events"][activity_index]["tool_events"][0]
        assert tool["phase"] == "end"
        assert tool["result"] == "Found documentation"
        _, child = manager.read_session(task_id, "websocket:parent")
        assert all(not ({"tool_events", "file_edit_events"} & message.keys()) for message in child.get_history())
    finally:
        release.set()
        await manager.close()


@pytest.mark.asyncio
async def test_task_change_routing_and_parent_deletion_lifecycle(tmp_path):
    # Task changes route through parent chat events and suppress queued events after parent deletion
    route_case = tmp_path / "routing"
    manager, sessions, runtime = manager_with_storage(route_case / "agent", route_case / "sessions")
    gateway, _, _ = gateway_for(manager, sessions, route_case / "agent")
    channel = WebSocketChannel(WebSocketConfig(), manager.bus, gateway=gateway)
    channel._safe_send_to = AsyncMock()
    parent_connection, other_connection = MagicMock(), MagicMock()
    channel._attach(parent_connection, "parent")
    channel._attach(other_connection, "other")
    coordinator = WebuiTurnCoordinator(manager.bus, sessions)
    entered, release = asyncio.Queue(), asyncio.Event()

    async def held(spec):
        await spec.checkpoint_callback({"phase": "awaiting_model", "iteration": 1})
        await entered.put(True)
        await release.wait()
        return AgentRunResult(messages=[], final_content="## Private findings\n\n- Verified")

    async def deliver():
        await manager.bus.drain()
        while manager.bus.outbound_size:
            message = await manager.bus.consume_outbound()
            assert isinstance(message.event, SubagentTaskChanged)
            await channel.send(message)
        return [
            (call.args[0], json.loads(call.args[1]))
            for call in channel._safe_send_to.await_args_list
        ]

    manager.runner.run = held
    try:
        with coordinator.connected():
            for chat in ("parent", "parent", "other"):
                await manager.spawn(
                    "Investigate configuration", origin_channel="websocket", origin_chat_id=chat,
                    session_key=f"websocket:{chat}", origin_turn_id="finished-parent-turn", runtime=runtime,
                )
                # The checkpoint uses real storage; this checks routing, not disk latency.
                await asyncio.wait_for(entered.get(), 30)
            first, sibling = manager.statuses_for_session("websocket:parent")
            foreign, = manager.statuses_for_session("websocket:other")
            parent = await sessions.state.read("websocket:parent")
            parent.add_message("assistant", "Parent reply already delivered")
            await sessions.state.finish_turn(parent)
            original_messages = parent.messages.copy()
            routed = await deliver()
            assert {payload["task"]["task_id"] for conn, payload in routed if conn is parent_connection} == {first, sibling}
            assert {payload["task"]["task_id"] for conn, payload in routed if conn is other_connection} == {foreign}
            for _, payload in routed:
                assert payload["event"] == "subagent_task"
                assert "turn_id" not in payload
                assert "owner" not in payload["task"]
                assert payload["task"]["phase"] == "awaiting_model"
                assert payload["task"]["revision"] > 1
            previous_revision = manager.check(first, "websocket:parent").revision
            channel._safe_send_to.reset_mock()
            stopped = await manager.cancel(first, "websocket:parent")
            routed = await deliver()
            assert routed and all(conn is parent_connection for conn, _ in routed)
            assert all(payload["task"]["state"] == "cancelled" for _, payload in routed)
            assert stopped.revision > previous_revision
            assert manager.check(sibling, "websocket:parent").state == "running"
            channel._safe_send_to.reset_mock()
            release.set()
            await asyncio.gather(*list(manager._running_tasks.values()), return_exceptions=True)
            routed = await deliver()
            assert any(conn is parent_connection and payload["task"]["state"] == "done" for conn, payload in routed)
            assert parent.messages == original_messages
            saved = manager.sessions.status(sibling, "websocket:parent")
            assert saved.revision == manager.check(sibling, "websocket:parent").revision
            assert saved.result == "## Private findings\n\n- Verified"

            channel._safe_send_to.reset_mock()
            await manager.spawn(
                "Queued before parent deletion", origin_channel="websocket", origin_chat_id="parent",
                session_key="websocket:parent", runtime=runtime,
            )
            await manager.bus.drain()
            assert manager.bus.outbound_size > 0
            await sessions.state.delete("websocket:parent")
            assert await deliver() == []
    finally:
        await manager.close()
        await manager.bus.drain()
        await channel._cleanup_connection(parent_connection)
        await channel._cleanup_connection(other_connection)

    # WebUI deletion cancels running parent work and removes child sessions
    delete_case = tmp_path / "webui_delete"
    manager, sessions, runtime = manager_with_storage(delete_case / "agent", delete_case / "sessions")
    entered_del = asyncio.Event()

    async def held_del(_spec):
        entered_del.set()
        await asyncio.Event().wait()

    manager.runner.run = held_del
    await manager.spawn("inspect", session_key="websocket:parent", runtime=runtime)
    await entered_del.wait()
    task_id, = manager.statuses_for_session("websocket:parent")
    child_key = SubagentSessions.key(task_id)
    gateway, connection, _ = gateway_for(manager, sessions, delete_case / "agent")

    async def discard(key):
        assert sessions.read_session_file(key) is not None
        await manager.cancel_by_session(key)

    gateway.http.discard_session = AsyncMock(side_effect=discard)
    try:
        response = await gateway.http.dispatch_webui_mutation(
            connection, "session.delete", {"key": "websocket:parent"},
        )
        assert response.status_code == 200
        assert response.result == {"deleted": True}
        gateway.http.discard_session.assert_awaited_once_with("websocket:parent")
        assert sessions.read_session_file("websocket:parent") is None
        assert sessions.read_session_file(child_key) is None
        assert manager.bus.inbound_size == 0
        assert manager.get_running_count() == 0
    finally:
        await manager.close()

    # History outlives runtime cache eviction, stays excluded from forks, and follows parent deletion
    hist_case = tmp_path / "history_eviction"
    manager, sessions, runtime = manager_with_storage(hist_case / "agent", hist_case / "sessions")
    manager.MAX_TERMINAL = 1
    manager.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="Verified"))
    try:
        for name in ("first", "second"):
            await manager.run_inline(name, session_key="websocket:parent", origin_turn_id="turn-1", runtime=runtime)
        tasks = manager.statuses_for_session("websocket:parent")
        assert len(tasks) == 2
        assert len(manager.runtime_statuses()) == 1
        assert len(manager.statuses_for_session("websocket:parent", include_history=False)) == 1
        first_task = next(status for status in tasks.values() if status.task_description == "first")
        assert manager.check(first_task.task_id, "websocket:parent").result == "Verified"
        fork = await sessions.state.fork("websocket:parent", "websocket:fork", 0)
        assert TASK_METADATA_KEY not in fork.metadata
        assert sessions.child_session_keys(fork.key) == []
        child_keys = [SubagentSessions.key(tid) for tid in tasks]
        assert all(sessions.read_session_file(key) is not None for key in child_keys)
        assert await sessions.state.delete("websocket:parent")
        assert all(sessions.read_session_file(key) is None for key in child_keys)
        assert manager.statuses_for_session("websocket:parent") == {}
        with pytest.raises(SubagentControlError):
            manager.check(first_task.task_id, "websocket:parent")
        assert not await manager.sessions.save(first_task)
        assert sessions.read_session_file("websocket:parent") is None
        assert all(sessions.read_session_file(key) is None for key in child_keys)
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_cancelled_creation_and_abrupt_exit_recovery(tmp_path, monkeypatch):
    # Cancelling task creation removes committed child for both wait=False and wait=True
    for wait in (False, True):
        cancel_case = tmp_path / f"cancel_{wait}"
        manager, sessions, runtime = manager_with_storage(cancel_case / "agent", cancel_case / "sessions")
        owner = "websocket:parent"
        await sessions.state.get(owner)
        entered, release = asyncio.Event(), threading.Event()
        loop = asyncio.get_running_loop()
        save = sessions._store.save
        children = []

        def blocked_save(session, **kwargs):
            save(session, **kwargs)
            if session.key.startswith("subagent:"):
                children.append(session.key)
                loop.call_soon_threadsafe(entered.set)
                assert release.wait(5), "test did not release child persistence"

        with monkeypatch.context() as mp:
            mp.setattr(sessions._store, "save", blocked_save)
            manager.runner.run = AsyncMock()

            async def create():
                with request_context(RequestContext(
                    channel="websocket", chat_id="parent", session_key=owner,
                    runtime=runtime, can_receive_background_results=True,
                )):
                    return await SubagentTool(manager).execute(action="create", task="Inspect config", wait=wait)

            task = asyncio.create_task(create())
            try:
                await asyncio.wait_for(entered.wait(), 5)
                task.cancel()
                release.set()
                with pytest.raises(asyncio.CancelledError):
                    await asyncio.wait_for(task, 5)
                assert len(children) == 1, f"wait={wait}"
                assert await sessions.state.read(children[0]) is None, f"wait={wait}"
                assert sessions.child_session_keys(owner) == [], f"wait={wait}"
                assert manager.statuses_for_session(owner) == {}, f"wait={wait}"
                assert manager.get_running_count() == 0, f"wait={wait}"
                manager.runner.run.assert_not_awaited()
                assert await sessions.state.read(owner) is not None, f"wait={wait}"
            finally:
                release.set()
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                await manager.close()
                await sessions.state.aclose()

    # Abrupt process exit preserves terminal records and interrupts running/queued work on recovery
    exit_case = tmp_path / "abrupt_exit"
    exit_case.mkdir()
    workspace, sessions_root = exit_case / "agent", exit_case / "sessions"
    script = exit_case / "host.py"
    result_path = exit_case / "ids.json"
    script.write_text(textwrap.dedent('''
        import asyncio, json, os, sys
        from pathlib import Path
        from unittest.mock import AsyncMock, MagicMock
        from nanobot.agent.hook import AgentHookContext
        from nanobot.agent.memory import Consolidator
        from nanobot.agent.runner import AgentRunResult
        from nanobot.agent.subagent import SubagentManager
        from nanobot.bus.queue import MessageBus
        from nanobot.providers.base import GenerationSettings, LLMProvider, LLMResponse, LLMUsage
        from nanobot.session.manager import SessionManager
        from nanobot.utils.llm_runtime import LLMRuntime

        async def main():
            workspace = Path(sys.argv[1])
            sessions = SessionManager(workspace, sessions_root=Path(sys.argv[2]))
            parent = sessions.get_or_create("websocket:parent")
            parent.add_message("user", "Delegate the inspection", webui_turn_id="turn-1")
            sessions.save(parent)
            manager = SubagentManager(workspace=workspace, bus=MessageBus(), max_tool_result_chars=16000,
                max_concurrent_subagents=1, consolidator=MagicMock(spec=Consolidator), session_manager=sessions)
            provider = MagicMock(spec=LLMProvider)
            provider.generation = GenerationSettings()
            runtime = LLMRuntime.capture(provider, "test", context_window_tokens=128000)
            manager.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="Verified"))
            await manager.run_inline("completed", session_key=parent.key, origin_turn_id="turn-1", runtime=runtime)
            done, = manager.statuses_for_session(parent.key)
            entered = asyncio.Event()
            async def pending(spec):
                await spec.hook.after_iteration(AgentHookContext(iteration=1, messages=[], response=LLMResponse(content="Partial findings"), usage=LLMUsage.reported(input_tokens=10, output_tokens=5)))
                entered.set()
                await asyncio.Event().wait()
            manager.runner.run = pending
            await manager.spawn("running", session_key=parent.key, origin_turn_id="turn-1", runtime=runtime)
            await entered.wait()
            await manager.spawn("queued", session_key=parent.key, origin_turn_id="turn-1", runtime=runtime)
            statuses = manager.statuses_for_session(parent.key)
            ids = {status.task_description: task_id for task_id, status in statuses.items()}
            await manager.send(ids["running"], parent.key, "Not yet delivered")
            Path(sys.argv[3]).write_text(json.dumps(ids))
            os._exit(0)
        asyncio.run(main())
    '''), encoding="utf-8")
    subprocess.run([sys.executable, str(script), str(workspace), str(sessions_root), str(result_path)], check=True, timeout=15)
    ids = json.loads(result_path.read_text())
    manager, sessions, _ = manager_with_storage(workspace, sessions_root)
    manager.runner.run = AsyncMock()
    assert manager.check(ids["running"], "websocket:parent").state == "running"
    await manager.recover_interrupted()
    gateway, connection, headers = gateway_for(manager, sessions, workspace)
    path = f"/api/sessions/{quote('websocket:parent', safe='')}/subagents"
    try:
        first = await gateway.http.dispatch(connection, Request(path, headers))
        assert first.status_code == 200
        by_id = {task["task_id"]: task for task in json.loads(first.body)["tasks"]}
        assert by_id[ids["completed"]]["state"] == "done"
        assert by_id[ids["completed"]]["result"] == "Verified"
        for name in ("running", "queued"):
            assert by_id[ids[name]]["state"] == "interrupted"
            assert by_id[ids[name]]["stop_reason"] == "host_restarted"
        assert by_id[ids["running"]]["result"] == "Partial findings"
        assert by_id[ids["running"]]["partial"] is True
        assert by_id[ids["running"]]["usage"]["input_tokens"] == 10
        assert list(by_id[ids["running"]]["receipts"].values()) == ["undelivered"]
        assert by_id[ids["queued"]]["partial"] is False
        assert all(task["origin_turn_id"] == "turn-1" for task in by_id.values())
        assert all(task["created_at"] > 0 and task["completed_at"] > 0 for task in by_id.values())
        assert manager.get_running_count() == 0
        assert manager.bus.inbound_size == 0
        manager.runner.run.assert_not_called()
        second = await gateway.http.dispatch(connection, Request(path, headers))
        assert second.body == first.body
        persisted_parent = sessions.read_session_file("websocket:parent")
        assert [row["content"] for row in persisted_parent["messages"]] == ["Delegate the inspection"]
        assert {row["key"] for row in sessions.list_sessions()} == {
            "websocket:parent", *(SubagentSessions.key(task_id) for task_id in ids.values()),
        }
        assert [handle.session_key for handle in await SessionHandleResolver(sessions).alist_all()] == ["websocket:parent"]
        assert not list(sessions.sessions_dir.glob("*.subagents.json"))
        with pytest.raises(SubagentControlError, match="task unavailable"):
            manager.check(ids["completed"], "websocket:other")
        third_manager, _, _ = manager_with_storage(workspace, sessions_root)
        assert {key: value.as_dict() for key, value in third_manager.statuses_for_session("websocket:parent").items()} == by_id
        await third_manager.close()
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_child_session_isolation_transcript_and_parent_checkpoint_integrity(tmp_path):
    # Child preserves transcript, provider_state, and summary in common session while hiding delegation tools
    case = tmp_path / "transcript"
    manager, sessions, runtime = manager_with_storage(case / "agent", case / "sessions")
    provider_state = ProviderConversationState(
        kind="openai_responses", provider="openai:test", model="test", version=1,
        payload={"response_id": "child-response"},
    )

    async def run(spec):
        request = current_request_context()
        assert request.session_key == spec.session_key
        assert spec.session_key.startswith("subagent:")
        assert spec.initial_messages[-1] == {"role": "user", "content": "Inspect the config"}
        assert {"subagent", "send_session_message"}.isdisjoint(
            definition["function"]["name"] for definition in spec.tools.get_definitions()
        )
        return AgentRunResult(
            messages=[*spec.initial_messages,
                      {"role": "assistant", "content": "Inspecting", "tool_calls": [
                          {"id": "read-1", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
                      ]},
                      {"role": "tool", "tool_call_id": "read-1", "content": "config contents"},
                      {"role": "assistant", "content": "Verified"}],
            final_content="Verified", provider_state=provider_state,
            summary_checkpoint=SessionSummaryCheckpoint("Configuration inspected", 4),
        )

    manager.runner.run = run
    try:
        await manager.run_inline("Inspect the config", session_key="websocket:parent", runtime=runtime)
        task_id, = manager.statuses_for_session("websocket:parent")
        reopened, restored, _ = manager_with_storage(case / "agent", case / "sessions")
        child = restored.get_existing(SubagentSessions.key(task_id))
        assert child.metadata[SESSION_TYPE_KEY] == SUBAGENT.name
        assert child.metadata[PARENT_SESSION_KEY] == "websocket:parent"
        assert [message["role"] for message in child.messages] == ["user", "assistant", "tool", "user", "assistant"]
        assert is_summary_checkpoint(child.messages[3])
        assert child.metadata["_last_summary"]["text"] == "Configuration inspected"
        assert child.provider_state == provider_state
        assert reopened.check(task_id, "websocket:parent").result == "Verified"
        await reopened.close()
    finally:
        await manager.close()

    # Child session is unavailable to public session search/read/message tools
    pub_case = tmp_path / "public_tools"
    manager, sessions, runtime = manager_with_storage(pub_case / "agent", pub_case / "sessions")
    sessions.save(sessions.get_or_create("websocket:other"))
    manager.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="Private findings"))
    try:
        await manager.run_inline("Private investigation", session_key="websocket:parent", runtime=runtime)
        task_id, = manager.statuses_for_session("websocket:parent")
        child_key = SubagentSessions.key(task_id)
        public_handle = await SessionHandleResolver(sessions).ahandle_for_session("websocket:other")
        sender = SendSessionMessageTool(sessions=sessions, bus=manager.bus)
        with request_context(RequestContext(channel="websocket", chat_id="other", session_key="websocket:other")):
            assert json.loads(await SearchSessionsTool(sessions).execute(query="Private investigation"))["results"] == []
            assert "not found" in await ReadSessionTool(sessions).execute(session_key=child_key)
            assert "Error:" in await sender.execute(to=child_key, content="bypass parent", expect_reply=False)
        with request_context(RequestContext(channel="websocket", chat_id="parent", session_key=child_key)):
            assert "Error:" in await sender.execute(to=public_handle.name, content="bypass parent", expect_reply=False)
        assert manager.bus.inbound_size == 0
        assert manager.check(task_id, "websocket:parent").result == "Private findings"
    finally:
        await manager.close()

    # Task progress does not rewrite parent history or invalidate parent checkpoint / provider_state
    ckpt_case = tmp_path / "parent_checkpoint"
    manager, sessions, runtime = manager_with_storage(ckpt_case / "agent", ckpt_case / "sessions")
    parent = sessions.get_or_create("websocket:parent")
    parent.add_message("user", "Inspect config", webui_turn_id="turn-1")
    sessions.save(parent)
    parent = await sessions.state.read(parent.key)
    parent.provider_state = ProviderConversationState(
        kind="openai_responses", provider="openai:test", model="test", version=1,
        payload={"response_id": "private-response"},
    )
    await sessions.state.checkpoint_view(parent, {"phase": "tools_completed"})
    before = sessions.read_session_file(parent.key)
    manager.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="Verified"))
    try:
        await manager.run_inline("check", session_key=parent.key, runtime=runtime)
        assert sessions.read_session_file(parent.key) == before
        restored = SessionManager(ckpt_case / "agent", sessions_root=ckpt_case / "sessions").get_or_create(parent.key)
        assert restored.metadata["runtime_checkpoint"]["phase"] == "tools_completed"
        assert restored.provider_state.payload == {"response_id": "private-response"}
        assert len(manager.statuses_for_session(parent.key)) == 1
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_panel_metadata_reads_off_loop_concurrency_and_reader_isolation(tmp_path, monkeypatch):
    # Constructing another reader does not interrupt running work or mutate child session file
    reader_case = tmp_path / "reader"
    workspace, root = reader_case / "agent", reader_case / "sessions"
    manager, sessions, runtime = manager_with_storage(workspace, root)
    entered, release = asyncio.Event(), asyncio.Event()

    async def held(_spec):
        entered.set()
        await release.wait()
        return AgentRunResult(messages=[], final_content="Verified")

    manager.runner.run = held
    try:
        await manager.spawn("inspect", session_key="websocket:parent", runtime=runtime)
        await entered.wait()
        task_id, = manager.statuses_for_session("websocket:parent")
        receipt = await manager.send(task_id, "websocket:parent", "Follow-up")
        child_key = SubagentSessions.key(task_id)
        before = sessions.read_session_file(child_key)
        reader, _, _ = manager_with_storage(workspace, root)
        observed = reader.check(task_id, "websocket:parent")
        assert observed.state == "running"
        assert observed.receipts[receipt["message_id"]] == "accepted"
        assert sessions.read_session_file(child_key) == before
        await reader.close()
        assert sessions.read_session_file(child_key) == before
    finally:
        release.set()
        await manager.close()

    # Task control and panel reads query child metadata directly without reading history or listing all sessions
    meta_case = tmp_path / "meta_only"
    manager, sessions, runtime = manager_with_storage(meta_case / "agent", meta_case / "sessions")
    parent = sessions.get_or_create("websocket:parent")
    parent.add_message("user", "Inspect configuration.")
    sessions.save(parent)
    await sessions.state.read(parent.key)
    manager.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="Verified"))
    gateway, connection, headers = gateway_for(manager, sessions, meta_case / "agent")
    try:
        assert await manager.run_inline("check", session_key=parent.key, runtime=runtime) == "Verified"
        status, = manager.statuses_for_session(parent.key).values()

        def history_unavailable(*_args, **_kwargs):
            pytest.fail("task ownership and status reads must not request conversation history")

        def all_sessions_unavailable(*_args, **_kwargs):
            pytest.fail("task panels must query their own child metadata directly")

        with monkeypatch.context() as mp:
            mp.setattr(sessions, "get_cached", history_unavailable)
            mp.setattr(sessions._store, "list_metadata", all_sessions_unavailable)
            assert manager.sessions.exists(parent.key)
            assert manager.sessions.contains(status.task_id, parent.key)
            assert not manager.sessions.contains(status.task_id, "websocket:other")
            metadata = sessions.get_cached_metadata(SubagentSessions.key(status.task_id))
            assert metadata[TASK_METADATA_KEY]["state"] == "done"
            assert metadata[TASK_METADATA_KEY]["revision"] == status.revision
            assert manager.check(status.task_id, parent.key).result == "Verified"
            response = await gateway.http.dispatch(
                connection, Request("/api/sessions/websocket%3Aparent/subagents", headers),
            )
            assert response.status_code == 200
            assert [task["task_id"] for task in json.loads(response.body)["tasks"]] == [status.task_id]
    finally:
        await manager.close()

    # Task panel reads storage off the event loop and preserves newer completion revision
    offloop_case = tmp_path / "offloop"
    manager, sessions, runtime = manager_with_storage(offloop_case / "agent", offloop_case / "sessions")
    gateway, connection, headers = gateway_for(manager, sessions, offloop_case / "agent")
    runner_entered, finish_task = asyncio.Event(), asyncio.Event()
    history_entered = asyncio.Event()
    release_history = threading.Event()
    loop = asyncio.get_running_loop()
    owner_thread = threading.get_ident()
    original_load = manager.sessions.load
    request_task = None

    async def run_offloop(_spec):
        runner_entered.set()
        await finish_task.wait()
        return AgentRunResult(messages=[], final_content="Verified")

    def paused_history(owner):
        assert threading.get_ident() != owner_thread, "task panel storage reads must leave the event loop"
        loop.call_soon_threadsafe(history_entered.set)
        assert release_history.wait(5), "task panel history read was not released"
        return original_load(owner)

    manager.runner.run = run_offloop
    with monkeypatch.context() as mp:
        try:
            await manager.spawn("check", session_key="websocket:parent", runtime=runtime)
            await asyncio.wait_for(runner_entered.wait(), 5)
            task_id, = manager.statuses_for_session("websocket:parent")
            previous_revision = manager.check(task_id, "websocket:parent").revision
            execution = manager._running_tasks[task_id]
            mp.setattr(manager.sessions, "load", paused_history)
            request_task = asyncio.create_task(gateway.http.dispatch(
                connection, Request("/api/sessions/websocket%3Aparent/subagents", headers),
            ))
            await asyncio.wait_for(history_entered.wait(), 5)
            finish_task.set()
            await asyncio.wait_for(execution, 5)
            release_history.set()

            response = await asyncio.wait_for(request_task, 5)
            assert response.status_code == 200
            task, = json.loads(response.body)["tasks"]
            assert task["task_id"] == task_id and task["state"] == "done"
            assert task["revision"] > previous_revision
        finally:
            release_history.set()
            finish_task.set()
            if request_task is not None:
                request_task.cancel()
                await asyncio.gather(request_task, return_exceptions=True)
            await manager.close()


@pytest.mark.asyncio
async def test_temporary_parent_non_persistence_and_legacy_jsonl_migration(tmp_path, monkeypatch):
    # Temporary parent never persists task content and respects metadata-only access
    temp_case = tmp_path / "temporary"
    manager, sessions, runtime = manager_with_storage(temp_case / "agent", temp_case / "sessions")
    parent = await sessions.state.register_transient("websocket:temporary")

    async def run(_spec):
        assert current_request_context().log_content is False
        return AgentRunResult(messages=[], final_content="Private findings")

    manager.runner.run = run
    try:
        await manager.run_inline("private task", session_key=parent.key, runtime=runtime)
        assert len(manager.statuses_for_session(parent.key)) == 1
        assert sessions.read_session_file(parent.key) is None
        task_id, = manager.statuses_for_session(parent.key)
        child = sessions.get_cached(SubagentSessions.key(task_id))
        assert child is not None and not child.policy.persist
        assert sessions.read_session_file(child.key) is None

        def history_unavailable(*_args, **_kwargs):
            pytest.fail("temporary task control must not request conversation history")

        with monkeypatch.context() as mp:
            mp.setattr(sessions, "get_cached", history_unavailable)
            assert sessions.get_cached_metadata(child.key)[TASK_METADATA_KEY]["state"] == "done"
            assert manager.check(task_id, parent.key).result == "Private findings"
            assert len(manager.statuses_for_session(parent.key)) == 1
        reopened, _, _ = manager_with_storage(temp_case / "agent", temp_case / "sessions")
        assert reopened.statuses_for_session(parent.key) == {}
        await reopened.close()
    finally:
        await manager.close()

    # Child sessions migrate cleanly from legacy JSONL with intact backups and survive reopen
    mig_case = tmp_path / "legacy_migration"
    workspace, root = mig_case / "agent", mig_case / "sessions"
    parent_key, task_id = "websocket:parent", "legacy-inspection"
    child_key = SubagentSessions.key(task_id)
    task_metadata = {
        "task_id": task_id, "owner": parent_key, "revision": 3,
        "label": "inspect", "task_description": "inspect", "state": "done", "phase": "done",
        "created_at": 1767225600.0, "completed_at": 1767225601.2, "elapsed_seconds": 1.2,
        "origin_turn_id": "turn-1", "iteration": 1, "result": "Verified", "stop_reason": "stop",
    }
    fixtures = {
        parent_key: [
            {"_type": "metadata", "key": parent_key, "metadata": {"webui": True},
             "created_at": "2026-01-01T00:00:00", "updated_at": "2026-01-01T00:00:00",
             "last_archived": 0},
            {"role": "user", "content": "Inspect config"},
        ],
        child_key: [
            {"_type": "metadata", "key": child_key,
             "metadata": {SESSION_TYPE_KEY: SUBAGENT.name, PARENT_SESSION_KEY: parent_key,
                          TASK_METADATA_KEY: task_metadata},
             "created_at": "2026-01-01T00:00:00", "updated_at": "2026-01-01T00:00:01.200000",
             "last_archived": 0},
            {"role": "user", "content": "inspect"},
            {"role": "assistant", "content": "Verified"},
        ],
    }
    legacy = workspace / "sessions"
    legacy.mkdir(parents=True)
    for key, records in fixtures.items():
        (legacy / f"{SessionLocation.storage_key(key)}.jsonl").write_text(
            "\n".join(json.dumps(record) for record in records) + "\n", encoding="utf-8",
        )
    source_hashes = {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in legacy.glob("*.jsonl")}

    for _ in range(2):
        manager, sessions, _ = manager_with_storage(workspace, root)
        try:
            assert {row["key"] for row in sessions.list_sessions()} == set(fixtures)
            assert sessions.child_session_keys(parent_key) == [child_key]
            status = manager.check(task_id, parent_key)
            assert status.state == "done" and status.result == "Verified"
            assert status.origin_turn_id == "turn-1"
            assert manager.get_running_count() == 0
            for key, records in fixtures.items():
                restored = sessions.read_session_file(key)
                assert restored["metadata"] == records[0]["metadata"]
                assert restored["messages"] == records[1:]
            assert list(legacy.glob("*.jsonl")) == []
            backups = sessions.sessions_dir / WORKSPACE_BACKUP_DIR
            assert {path.name: hashlib.sha256(path.read_bytes()).hexdigest()
                    for path in backups.glob("*.jsonl")} == source_hashes
        finally:
            await manager.close()
