import asyncio
from dataclasses import replace

import pytest
from agent.session_helpers import make_agent_loop, visible_message

from nanobot.agent.tools.context import RequestContext
from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import INBOUND_META_USER_SHELL, InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import LLMProvider, LLMResponse
from nanobot.security.workspace_access import (
    WORKSPACE_SCOPE_METADATA_KEY,
    build_workspace_scope,
    current_workspace_scope,
)
from nanobot.session.manager import SessionManager, SessionPolicy
from nanobot.session.session_handles import SessionHandleResolver
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.session.webui_turns import (
    WebuiTurnCoordinator,
    WebuiTurnRoutePolicy,
    clear_websocket_turns,
    latest_live_websocket_turn,
    websocket_turn_owner_is_registered,
)
from nanobot.webui.metadata import (
    WEBSOCKET_TURN_OWNER_METADATA_KEY,
    WEBUI_SESSION_TOOLS_METADATA_KEY,
    WEBUI_TURN_METADATA_KEY,
)
from nanobot.webui.session_identity import is_valid_webui_chat_id
from nanobot.webui.workbench_sessions import (
    archive_saved_session,
    start_workbench_session,
)


@pytest.fixture
async def gateway(tmp_path, monkeypatch):
    sessions = SessionManager(tmp_path / "workspace")
    project = tmp_path / "project"
    project.mkdir()
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    scope = build_workspace_scope(project, "restricted", source_channel="websocket")
    generation, _ = await sessions.state.open_with_metadata("websocket:parent", {
        "webui": True, WORKSPACE_SCOPE_METADATA_KEY: scope.metadata(),
    })
    request = RequestContext("websocket", "parent", session_key="websocket:parent", session_generation=generation,
                             workspace_scope=scope, metadata={WEBUI_SESSION_TOOLS_METADATA_KEY: ["parent", "websocket:parent"],
                                                             INBOUND_META_USER_SHELL: True})
    try:
        yield sessions, MessageBus(), request
    finally:
        for row in sessions.list_handle_metadata():
            clear_websocket_turns(row["key"].removeprefix("websocket:"))
        await sessions.state.aclose()


async def test_created_chat_keeps_its_replies_and_accepts_direct_input(gateway):
    sessions, bus, request = gateway
    policy = SessionPolicy(disabled_tools=frozenset({"exec"}))
    await sessions.state.set_policy(request.session_key, policy)
    key, handle = await start_workbench_session(sessions, bus, request, " Check birds ", "Count birds")
    assert latest_live_websocket_turn(key.split(":", 1)[1]) is not None  # Prior to any bus consumption.
    task = bus.inbound.get_nowait()
    assert websocket_turn_owner_is_registered(task.chat_id, task.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY],
                                              task.metadata[WEBUI_TURN_METADATA_KEY])
    child = await sessions.state.read_header(key)
    assert child.policy == policy and child.metadata["title"] == "Check birds" and child.metadata["webui"] is True
    assert is_valid_webui_chat_id(task.chat_id) and key == "websocket:" + task.chat_id
    assert task.session_generation == child.generation and task.require_existing_session
    assert task.metadata[WORKSPACE_SCOPE_METADATA_KEY] == child.metadata[WORKSPACE_SCOPE_METADATA_KEY] == request.workspace_scope.metadata()
    assert INBOUND_META_USER_SHELL not in task.metadata
    assert (await SessionHandleResolver(sessions).aresolve(handle)).session_key == key

    scopes = []

    class Provider(LLMProvider):
        def get_default_model(self):
            return "test-model"

        async def chat(self, messages, **kwargs):
            if not scopes:  # The launched chat is executing its first turn.
                with pytest.raises(ValueError, match="pending"):
                    await archive_saved_session(sessions, bus, request, handle)
            scopes.append(current_workspace_scope())
            return LLMResponse(content="/stop", finish_reason="stop")

    loop = make_agent_loop(bus=bus, provider=Provider(provider_name="test"), workspace=sessions.workspace, session_manager=sessions,
                           turn_delivery_factory=TurnDeliveryFactory(bus, route_policy=WebuiTurnRoutePolicy(sessions)))

    async def dispatch(msg):
        await loop._dispatch_inbound(msg)
        await asyncio.gather(*tuple(loop._active_tasks[msg.session_key]))

    try:
        with WebuiTurnCoordinator(bus, sessions).connected():
            await dispatch(task)
            assert bus.inbound.empty()  # A reply must not start a turn in the creator.
            await dispatch(InboundMessage("websocket", "human", task.chat_id, "Direct follow-up",
                                          metadata={"webui": True}, session_generation=child.generation))
            assert bus.inbound.empty()  # Subsequent direct child conversation stays there.
        assert scopes == [request.workspace_scope] * 2
        saved = await sessions.state.read(key)
        assert [visible_message(m)["content"] for m in saved.messages if m["role"] == "user"] == ["Count birds", "Direct follow-up"]
        assert saved.messages[-1]["content"] == "/stop"
        assert not (await sessions.state.read(request.session_key)).messages
    finally:
        await loop.aclose()


async def test_created_chat_can_start_another_from_its_launch_turn(gateway):
    sessions, bus, request = gateway
    key, handle = await start_workbench_session(sessions, bus, request, "Check", "Count")
    task = bus.inbound.get_nowait()
    with pytest.raises(ValueError, match="pending"):
        await archive_saved_session(sessions, bus, request, handle)
    assert not await sessions.state.archived_keys()
    child_request = replace(request, chat_id=task.chat_id, session_key=key, session_generation=task.session_generation,
                            metadata=task.metadata)
    next_key, next_handle = await start_workbench_session(sessions, bus, child_request, "Nested", "Count again")
    nested = bus.inbound.get_nowait()
    assert nested.session_key == next_key and next_handle != handle
    assert nested.metadata[WEBUI_SESSION_TOOLS_METADATA_KEY] == [nested.chat_id, next_key]
    assert (await sessions.state.read_header(next_key)).metadata["_created_by_session"] == key
    assert (await sessions.state.read_header(key)).metadata["_created_by_session"] == request.session_key


async def test_archive_named_preexisting_session_preserves_history_and_checks_scope(gateway, monkeypatch):
    sessions, bus, request = gateway
    key = "websocket:older"
    draft = await sessions.state.get(key)
    draft.metadata.update({"webui": True, WORKSPACE_SCOPE_METADATA_KEY: request.workspace_scope.metadata()})
    draft.add_message("user", "old message")
    await sessions.state.prepare_input(draft)
    name = "@" + (await SessionHandleResolver(sessions).ahandle_for_session(key)).name
    other = replace(request, workspace_scope=replace(request.workspace_scope, project_path=request.workspace_scope.project_path.parent))
    with pytest.raises(ValueError, match="current project"):
        await archive_saved_session(sessions, bus, other, name)
    assert not await sessions.state.archived_keys()
    archive_snapshot = sessions.state.archive_snapshot

    async def update_before_archive(snapshot):
        await sessions.state.update_metadata(key, {"title": "New title"})
        await archive_snapshot(snapshot)

    with monkeypatch.context() as patch:
        patch.setattr(sessions.state, "archive_snapshot", update_before_archive)
        with pytest.raises(SessionConflictError, match="changed"):
            await archive_saved_session(sessions, bus, request, name)
    assert not await sessions.state.archived_keys()
    await archive_saved_session(sessions, bus, request, name)
    assert await sessions.state.archived_keys() == [key]
    assert (await sessions.state.read(key)).messages[0]["content"] == "old message"


async def test_replaced_creator_cannot_start_or_archive_chats(gateway):
    sessions, bus, request = gateway
    key, handle = await start_workbench_session(sessions, bus, request, "Check", "Count")
    bus.inbound.get_nowait()
    await sessions.state.reset(request.session_key)
    with pytest.raises(ValueError, match="originating chat"):
        await start_workbench_session(sessions, bus, request, "Stale", "Count")
    with pytest.raises(ValueError, match="originating chat"):
        await archive_saved_session(sessions, bus, request, handle)
    assert bus.inbound.empty() and await sessions.state.read_header(key) is not None


@pytest.mark.parametrize("title,task", [("Check", " \n/restart"), ("Bad\nTitle", "Count"), ("OK", " "), ("OK", "x" * 16001)])
async def test_bad_inputs_rejected_before_dispatch(gateway, title, task):
    sessions, bus, request = gateway
    with pytest.raises(ValueError):
        await start_workbench_session(sessions, bus, request, title, task)
    assert bus.inbound.empty()


async def test_untrusted_temporary_or_unscoped_requests_cannot_launch(gateway):
    sessions, bus, request = gateway
    for restriction in ({"metadata": {}}, {"persist_session": False}, {"workspace_scope": None}, {"chat_id": "spoof"}):
        with pytest.raises(ValueError):
            await start_workbench_session(sessions, bus, replace(request, **restriction), "Check", "Count")
    assert bus.inbound.empty()


async def test_failed_admission_retires_queued_owner_and_session(gateway, monkeypatch):
    sessions, bus, request = gateway
    seen = []

    async def reject(msg):
        seen.append(msg)
        assert latest_live_websocket_turn(msg.chat_id) is not None
        raise RuntimeError("Admission failed")

    monkeypatch.setattr(bus, "publish_inbound", reject)
    with pytest.raises(RuntimeError, match="Admission failed"):
        await start_workbench_session(sessions, bus, request, "Check", "Count")
    msg, = seen
    assert latest_live_websocket_turn(msg.chat_id) is None
    assert await sessions.state.read_header(msg.session_key) is None and bus.inbound.empty()
