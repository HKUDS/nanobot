import asyncio
import itertools
import sqlite3
import subprocess
import sys
from unittest.mock import AsyncMock, MagicMock

import pytest
import pytest_asyncio
from agent.session_helpers import make_agent_loop

from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import GoalStateSyncEvent
from nanobot.bus.queue import MessageBus
from nanobot.command.results import message_text
from nanobot.goal.assembly import install_goal
from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest
from nanobot.session.goal_state import GOAL_STATE_KEY
from nanobot.session.manager import SessionManager
from nanobot.session.webui_turns import WebuiTurnCoordinator
from nanobot.webui.session_projection import WebUISessionProjection

_CANCEL_COUNTER = itertools.count(1)


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def _shared_loop(tmp_path_factory):
    base = tmp_path_factory.mktemp("cancel_goal_shared")
    workspace = base / "workspace"
    sessions = SessionManager(workspace, sessions_root=base / "sessions")
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.estimate_prompt_tokens.return_value = (100, "test")
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Answer."))
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr("nanobot.agent.tools.loader.entry_points", lambda **_kwargs: ())
        agent = make_agent_loop(
            bus=MessageBus(), provider=provider, workspace=workspace,
            model="test-model", session_manager=sessions, builtin_assembly=install_goal,
        )
    WebuiTurnCoordinator(bus=agent.bus, sessions=agent.sessions).subscribe()
    try:
        yield agent
    finally:
        await agent.aclose()


@pytest_asyncio.fixture(loop_scope="module")
async def loop(_shared_loop):
    while not _shared_loop.bus.outbound.empty():
        _shared_loop.bus.outbound.get_nowait()
    _shared_loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
        return_value=LLMResponse(content="Answer.")
    )
    try:
        yield _shared_loop
    finally:
        while not _shared_loop.bus.outbound.empty():
            _shared_loop.bus.outbound.get_nowait()


def cancel_message(channel="websocket"):
    return InboundMessage(
        channel=channel,
        sender_id="user",
        chat_id=f"cancel-{next(_CANCEL_COUNTER)}",
        content="/cancel_goal",
    )


@pytest.mark.asyncio(loop_scope="module")
@pytest.mark.parametrize("status", ["active", "blocked"])
async def test_user_command_cancels_goal_without_a_model_and_survives_reconnect(loop, status):
    msg = cancel_message()
    session = await loop.sessions.state.get(msg.session_key)
    await loop.sessions.state.update_metadata(session.key, {
        GOAL_STATE_KEY: {"status": status, "objective": "Finish the task"},
    })
    await loop._dispatch_inbound(msg)
    goal = (await loop.sessions.state.read_header(session.key)).metadata[GOAL_STATE_KEY]
    assert goal["status"] == "cancelled"
    assert SessionManager(
        loop.workspace, sessions_root=loop.sessions.sessions_dir.parent,
    ).get_or_create(session.key).metadata[GOAL_STATE_KEY] == goal
    outbound = []
    while not loop.bus.outbound.empty():
        outbound.append(loop.bus.outbound.get_nowait())
    assert message_text(outbound[-1]) == "Goal cancelled."
    sync = [item.event for item in outbound if isinstance(item.event, GoalStateSyncEvent)]
    assert [event.goal_state for event in sync] == [{"active": False}]
    assert await WebUISessionProjection(loop.sessions).persisted_goal_state(session.key) == {"active": False}
    await loop._dispatch_inbound(msg)
    assert message_text(loop.bus.outbound.get_nowait()) == "No goal to cancel."
    assert (await loop.sessions.state.read_header(session.key)).metadata[GOAL_STATE_KEY] == goal
    loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_not_awaited()


@pytest.mark.asyncio(loop_scope="module")
@pytest.mark.parametrize("status", ["active", "blocked", None])
@pytest.mark.parametrize("content", ["Continue chatting", "/goal Finish the task"])
async def test_cancel_leaves_current_reply_running_without_goal_continuation(loop, status, content):
    msg = cancel_message("telegram")
    session = await loop.sessions.state.get(msg.session_key)
    if status:
        await loop.sessions.state.update_metadata(session.key, {
            GOAL_STATE_KEY: {"status": status, "objective": "Finish the task"},
        })
    entered, release = asyncio.Event(), asyncio.Event()

    async def respond(**_kwargs):
        entered.set()
        await release.wait()
        return LLMResponse(content="Answer.")

    loop.runtime_resolver.runtime.provider.chat_stream_with_retry.side_effect = respond
    await loop._dispatch_inbound(InboundMessage(
        channel=msg.channel, sender_id="user", chat_id=msg.chat_id, content=content,
    ))
    await asyncio.wait_for(entered.wait(), 3)
    workers = tuple(loop._active_tasks[session.key])
    await asyncio.wait_for(loop._dispatch_inbound(msg), 3)
    release.set()
    await asyncio.wait_for(asyncio.gather(*workers), 5)
    replies = []
    while not loop.bus.outbound.empty():
        replies.append(message_text(loop.bus.outbound.get_nowait()))
    requested = content.startswith("/goal")
    assert ("Goal cancelled." if status or requested else "No goal to cancel.") in replies
    assert "Answer." in replies
    assert loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_count == 1
    goal = (await loop.sessions.state.read_header(session.key)).metadata.get(GOAL_STATE_KEY, {})
    assert goal.get("status") == ("cancelled" if status else None)


@pytest.mark.asyncio(loop_scope="module")
@pytest.mark.parametrize("case", ["merged", "finished", "closed", "elsewhere"])
async def test_cancel_only_affects_the_current_sessions_pending_goal(loop, case):
    msg, other = cancel_message("telegram"), cancel_message("telegram")
    session = await loop.sessions.state.get(msg.session_key)
    text = LLMResponse(content="Answer.")
    create = LLMResponse(content=None, tool_calls=[ToolCallRequest(
        id="create", name="create_goal", arguments={"objective": "Finish the task"},
    )])
    block = LLMResponse(content=None, tool_calls=[ToolCallRequest(
        id="block", name="update_goal", arguments={"action": "block"},
    )])
    script = [text, text]
    if case == "merged":
        script = [text, create, text]
    elif case == "closed":
        script = [create, block, text]
    entered, release = [asyncio.Event() for _ in script], [asyncio.Event() for _ in script]
    chat = loop.runtime_resolver.runtime.provider.chat_stream_with_retry

    async def respond(**_kwargs):
        index = chat.await_count - 1
        entered[index].set()
        await release[index].wait()
        return script[index]

    async def send(chat_id, content):
        await loop._dispatch_inbound(InboundMessage(
            channel=msg.channel, sender_id="user", chat_id=chat_id, content=content,
        ))
        return tuple(loop._active_tasks[f"{msg.channel}:{chat_id}"])

    chat.side_effect = respond
    goal, unrelated = "/goal Finish the task", "Continue chatting"
    if case == "merged":
        workers = await send(msg.chat_id, unrelated)
        await asyncio.wait_for(entered[0].wait(), 3)
        await send(msg.chat_id, goal)
        release[0].set()
    elif case == "finished":
        release[0].set()
        await asyncio.wait_for(asyncio.gather(*await send(msg.chat_id, goal)), 3)
        workers = await send(msg.chat_id, unrelated)
    elif case == "closed":
        workers = await send(msg.chat_id, goal)
        release[0].set()
        release[1].set()
    else:
        workers = await send(other.chat_id, goal)
        await asyncio.wait_for(entered[0].wait(), 3)
        workers += await send(msg.chat_id, unrelated)
    await asyncio.wait_for(entered[1 if case == "merged" else -1].wait(), 3)
    await asyncio.wait_for(loop._dispatch_inbound(msg), 3)
    for event in release:
        event.set()
    await asyncio.wait_for(asyncio.gather(*workers), 5)
    replies = []
    while not loop.bus.outbound.empty():
        replies.append(message_text(loop.bus.outbound.get_nowait()))
    assert ("Goal cancelled." if case in {"merged", "closed"} else "No goal to cancel.") in replies
    assert chat.await_count == len(script)
    goal_state = (await loop.sessions.state.read_header(session.key)).metadata.get(GOAL_STATE_KEY, {})
    assert goal_state.get("status") == ("cancelled" if case == "closed" else None)

    if case == "merged":
        # An explicit new /goal can register the same objective again.
        chat.side_effect = [create, block, text]
        await asyncio.wait_for(asyncio.gather(*await send(msg.chat_id, goal)), 5)
        fresh = (await loop.sessions.state.read_header(session.key)).metadata[GOAL_STATE_KEY]
        assert fresh["objective"] == "Finish the task"
        assert fresh["status"] == "blocked"


@pytest.mark.asyncio(loop_scope="module")
@pytest.mark.parametrize("source", ["system", "continuation", "stale"])
async def test_cancellation_requires_a_current_user_request(loop, source):
    msg = cancel_message()
    session = await loop.sessions.state.get(msg.session_key)
    if source == "system":
        msg.input_role = "system"
    elif source == "continuation":
        msg.metadata = {"_internal_continuation": True}
    else:
        msg.session_generation = session.generation
        await loop.sessions.state.reset(session.key)
        session = await loop.sessions.state.get_header(session.key)
    await loop.sessions.state.update_metadata(session.key, {
        GOAL_STATE_KEY: {"status": "blocked", "objective": "Keep this goal"},
    })
    await loop._dispatch_inbound(msg)
    assert (await loop.sessions.state.read_header(session.key)).metadata[GOAL_STATE_KEY]["status"] == "blocked"
    reply = loop.bus.outbound.get_nowait()
    assert "only be cancelled by a user" in message_text(reply) or "changed" in message_text(reply)
    loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_not_awaited()


@pytest.mark.asyncio(loop_scope="module")
async def test_cancel_save_failure_keeps_goal_visible_and_reports_failure(loop, monkeypatch):
    msg = cancel_message()
    await loop.sessions.state.get(msg.session_key)
    await loop.sessions.state.update_metadata(msg.session_key, {
        GOAL_STATE_KEY: {"status": "blocked", "objective": "Keep this goal"},
    })
    replace_metadata = loop.sessions._store.replace_metadata

    def fail_cancellation(key, metadata, **kwargs):
        if metadata.get(GOAL_STATE_KEY, {}).get("status") == "cancelled":
            raise sqlite3.OperationalError("disk full")
        return replace_metadata(key, metadata, **kwargs)

    monkeypatch.setattr(loop.sessions._store, "replace_metadata", fail_cancellation)
    await loop._dispatch_inbound(msg)
    reply = loop.bus.outbound.get_nowait()
    assert "Could not save" in message_text(reply)
    assert loop.bus.outbound.empty()
    goal = await WebUISessionProjection(loop.sessions).persisted_goal_state(msg.session_key)
    assert goal["status"] == "blocked"


@pytest.mark.asyncio(loop_scope="module")
async def test_direct_command_preserves_cancelled_goal_when_saving_command_history(loop):
    key = "cli:direct"
    await loop.sessions.state.get(key)
    await loop.sessions.state.update_metadata(key, {
        GOAL_STATE_KEY: {"status": "active", "objective": "Cancel this task"},
    })
    result = await loop.process_direct("/cancel_goal")
    assert message_text(result) == "Goal cancelled."
    saved = await loop.sessions.state.read(key)
    assert saved.metadata[GOAL_STATE_KEY]["status"] == "cancelled"
    loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_not_awaited()


@pytest.mark.asyncio(loop_scope="module")
@pytest.mark.parametrize(("status", "action"), [
    (None, "create"), ("blocked", "create"), ("active", "replace"),
    ("active", "complete"), ("active", "block"),
])
async def test_cancel_during_goal_save_is_not_overwritten(loop, monkeypatch, status, action):
    msg = cancel_message()
    state = loop.sessions.state
    session = await state.get(msg.session_key)
    if status:
        await state.update_metadata(session.key, {
            GOAL_STATE_KEY: {"status": status, "objective": "Finish the task"},
        })
    name = "create_goal" if action == "create" else "update_goal"
    arguments = {} if action == "create" else {"action": action}
    content = "Continue chatting"
    if action in {"create", "replace"}:
        arguments["objective"] = "Finish the task"
        content = "/goal Finish the task"
    write = state.mutate_metadata
    ready, resume = asyncio.Event(), asyncio.Event()

    async def delayed_write(*args, **kwargs):
        monkeypatch.setattr(state, "mutate_metadata", write)
        ready.set()
        await resume.wait()
        return await write(*args, **kwargs)

    monkeypatch.setattr(state, "mutate_metadata", delayed_write)
    chat = loop.runtime_resolver.runtime.provider.chat_stream_with_retry
    chat.side_effect = [
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            id="retry", name=name, arguments=arguments,
        )]),
        LLMResponse(content="End of turn."),
    ]
    await loop._dispatch_inbound(InboundMessage(
        channel=msg.channel, sender_id=msg.sender_id, chat_id=msg.chat_id,
        content=content,
    ))
    workers = tuple(loop._active_tasks[session.key])
    try:
        await asyncio.wait_for(ready.wait(), 3)
        await asyncio.wait_for(loop._dispatch_inbound(msg), 3)
        cancelled = (await state.read_header(session.key)).metadata.get(GOAL_STATE_KEY, {})
        assert cancelled.get("status") == ("cancelled" if status else None)
    finally:
        resume.set()
        await asyncio.wait_for(asyncio.gather(*workers), 5)

    replies = []
    while not loop.bus.outbound.empty():
        item = loop.bus.outbound.get_nowait()
        if isinstance(item.event, GoalStateSyncEvent):
            assert item.event.goal_state == {"active": False}
        replies.append(message_text(item))
    assert "Goal cancelled." in replies
    assert "End of turn." in replies
    assert chat.await_count == 2
    assert (await state.read_header(session.key)).metadata.get(GOAL_STATE_KEY, {}) == cancelled


@pytest.fixture(scope="module")
def _goal_import_order_results() -> dict[str, tuple[int, str]]:
    modules = ("nanobot.goal.command", "nanobot.command.builtin")
    procs = {}
    for first_module in modules:
        script = f"""
import {first_module}
from nanobot.goal.command import register_goal_command
from nanobot.command import CommandRouter, register_builtin_commands

router = CommandRouter()
register_builtin_commands(router)
assert router.is_dispatchable_command('/goal ship it')
standalone = CommandRouter()
register_goal_command(standalone)
assert standalone.is_dispatchable_command('/goal ship it')
"""
        procs[first_module] = subprocess.Popen(
            [sys.executable, "-B", "-c", script],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
    results: dict[str, tuple[int, str]] = {}
    try:
        for first_module, proc in procs.items():
            _, stderr = proc.communicate(timeout=30)
            results[first_module] = (proc.returncode, stderr)
    finally:
        for proc in procs.values():
            if proc.poll() is None:
                proc.kill()
                proc.wait()
    return results


@pytest.mark.parametrize("first_module", ["nanobot.goal.command", "nanobot.command.builtin"])
def test_goal_and_builtin_commands_import_in_either_order(_goal_import_order_results, first_module):
    returncode, stderr = _goal_import_order_results[first_module]
    assert returncode == 0, stderr
