from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest

from nanobot.agent.subagent import SUBAGENT_RUN_META, SubagentService
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults
from nanobot.session.manager import SessionManager


@pytest.fixture
async def children(tmp_path):
    turns: asyncio.Queue[InboundMessage] = asyncio.Queue()
    sessions = SessionManager(tmp_path)
    service = SubagentService(
        sessions=sessions,
        bus=MessageBus(),
        settings_store=SettingsStore.from_defaults(AgentDefaults()),
        enqueue_turn=turns.put,
        cancel_session=AsyncMock(return_value=0),
    )
    try:
        yield service, turns
    finally:
        await service.close()
        await sessions.state.aclose()


@pytest.mark.parametrize(
    "parent,first_turn,second_turn,first_message,second_message,expected",
    [
        ("websocket:parent", "turn", "turn", "wire-a", "wire-b", 1),
        ("websocket:other", "turn", "turn", None, None, 0),
        ("websocket:parent", "old", "new", "same-wire", "same-wire", 0),
        ("websocket:parent", None, None, "wire", "wire", 1),
        ("websocket:parent", None, None, "old-wire", "new-wire", 0),
        ("websocket:parent", None, None, None, None, 0),
        ("websocket:parent", "identity", None, None, "identity", 0),
    ],
)
async def test_pending_announcements_follow_parent_and_turn(
    children, parent, first_turn, second_turn, first_message, second_message, expected,
):
    service, turns = children
    await service.sessions.state.get_header(parent)
    await service.sessions.state.get_header("websocket:parent")
    await service.create("older", parent_key=parent, origin_turn_id=first_turn, origin_message_id=first_message)
    older = await asyncio.wait_for(turns.get(), 5)
    await service.create(
        "newer", parent_key="websocket:parent", origin_turn_id=second_turn, origin_message_id=second_message,
    )
    newer = await asyncio.wait_for(turns.get(), 5)
    service.complete_turn(newer, final_content="newer result")
    result = await asyncio.wait_for(service.bus.consume_inbound(), 5)
    assert result.metadata["subagent_remaining_count"] == expected
    assert ("Other results for this turn" in result.content) is bool(expected)
    assert result.metadata.get("origin_message_id") == second_message
    assert result.content.rstrip().endswith("newer result")

    service.complete_turn(older, final_content="older result")
    last = await asyncio.wait_for(service.bus.consume_inbound(), 5)
    assert last.metadata["subagent_remaining_count"] == 0
    assert "Other results for this turn" not in last.content


async def test_two_finished_turns_still_owe_two_announcements(children):
    service, turns = children
    parent = "websocket:parent"
    await service.sessions.state.get_header(parent)
    for name in ("first", "second"):
        await service.create(name, parent_key=parent, origin_turn_id="turn")
    first = await asyncio.wait_for(turns.get(), 5)
    second = await asyncio.wait_for(turns.get(), 5)
    service.complete_turn(first, error="failure")
    service.complete_turn(second, final_content="done")
    results = [await asyncio.wait_for(service.bus.consume_inbound(), 5) for _ in range(2)]
    assert [msg.metadata["subagent_remaining_count"] for msg in results] == [1, 0]
    assert {msg.metadata["subagent_state"] for msg in results} == {"error", "done"}


@pytest.mark.parametrize("mode", ["inline", "promoted", "cancelled"])
async def test_child_without_background_notice_is_not_pending(children, mode):
    service, turns = children
    parent = "websocket:parent"
    await service.sessions.state.get_header(parent)
    child = asyncio.create_task(service.create(
        "other", parent_key=parent, origin_turn_id="turn", wait=mode == "inline",
    ))
    try:
        other = await asyncio.wait_for(turns.get(), 5)
        task_id = other.metadata[SUBAGENT_RUN_META]
        if mode == "promoted":
            await service.promote(task_id, parent)
        elif mode == "cancelled":
            await service.cancel(task_id, parent)

        await service.create("background", parent_key=parent, origin_turn_id="turn")
        background = await asyncio.wait_for(turns.get(), 5)
        service.complete_turn(background, final_content="background result")
        result = await asyncio.wait_for(service.bus.consume_inbound(), 5)
        assert result.metadata["subagent_remaining_count"] == 0
        assert result.content.rstrip().endswith("background result")
        service.complete_turn(other, final_content="other result")
        if mode == "inline":
            assert await asyncio.wait_for(child, 5) == "other result"
    finally:
        child.cancel()
        await asyncio.gather(child, return_exceptions=True)
