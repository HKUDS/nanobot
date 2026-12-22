import asyncio
from pathlib import Path
from typing import Callable
from unittest.mock import patch

import pytest

from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.session_messages import (
    SendSessionMessageTool,
    SessionMessageError,
)
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import ToolsConfig
from nanobot.session.manager import SessionManager
from nanobot.session.session_handles import SessionHandle, SessionHandleResolver
from nanobot.session.session_messages import (
    SESSION_MESSAGE_METADATA_KEY,
    session_message_envelope,
)


def _persist(manager: SessionManager, *keys: str) -> None:
    for key in keys:
        manager.save(manager.get_or_create(key))


async def _handle(manager: SessionManager, key: str) -> SessionHandle:
    handle = await SessionHandleResolver(manager).ahandle_for_session(key)
    assert handle is not None
    return handle


class _Timer:
    def __init__(self, callback: Callable[[], None]) -> None:
        self.callback = callback
        self.cancelled = False

    def cancel(self) -> None:
        self.cancelled = True

    def fire(self) -> None:
        if not self.cancelled:
            self.callback()


class _Scheduler:
    def __init__(self) -> None:
        self.calls: list[tuple[float, _Timer]] = []

    def __call__(self, delay: float, callback: Callable[[], None]) -> _Timer:
        timer = _Timer(callback)
        self.calls.append((delay, timer))
        return timer


@pytest.mark.asyncio
async def test_schema_send_validation_and_recycled_handle(tmp_path: Path) -> None:
    schema_dir = tmp_path / "schema"
    schema_dir.mkdir()
    tool = SendSessionMessageTool(sessions=SessionManager(schema_dir), bus=MessageBus())
    assert ToolsConfig.model_fields["max_session_messages_per_minute"].default == 6
    assert tool.parameters["required"] == ["to", "content", "expect_reply"]
    timeout = tool.parameters["properties"]["reply_timeout_seconds"]
    assert (timeout["minimum"], timeout["maximum"]) == (5, 60)

    send_dir = tmp_path / "send"
    send_dir.mkdir()
    sessions = SessionManager(send_dir)
    _persist(sessions, "websocket:source", "telegram:target")
    bus = MessageBus()
    tool = SendSessionMessageTool(sessions=sessions, bus=bus)
    target = await _handle(sessions, "telegram:target")

    sent_to = await tool.enqueue(
        source_session_key="websocket:source",
        target_handle=f"@{target.name}",
        content="Please review this.",
        expect_reply=False,
    )
    inbound = await bus.consume_inbound()
    envelope = session_message_envelope(inbound.metadata)
    assert sent_to == f"@{target.name}"
    assert inbound.channel == "system"
    assert inbound.chat_id == "telegram:target"
    assert inbound.session_key_override == "telegram:target"
    assert inbound.is_user_input
    assert inbound.content == "Please review this."
    assert envelope is not None
    assert envelope["source_session_key"] == "websocket:source"
    assert envelope["target_session_key"] == "telegram:target"
    assert inbound.metadata == {SESSION_MESSAGE_METADATA_KEY: envelope}

    self_dir = tmp_path / "self_send"
    self_dir.mkdir()
    sessions = SessionManager(self_dir)
    _persist(sessions, "websocket:source")
    source = await _handle(sessions, "websocket:source")
    bus = MessageBus()
    scheduler = _Scheduler()
    tool = SendSessionMessageTool(sessions=sessions, bus=bus, schedule_later=scheduler)
    with request_context(RequestContext(
        channel="websocket", chat_id="source", session_key=source.session_key,
    )):
        result = await tool.execute(
            to=f"@{source.name.upper()}",
            content="Hello",
            expect_reply=True,
            reply_timeout_seconds=5,
        )
    assert result == "Error: You cannot send messages to yourself."
    assert bus.inbound.empty()
    assert not scheduler.calls

    with pytest.raises(SessionMessageError, match="was not found"):
        await tool.enqueue(
            source_session_key="websocket:source",
            target_handle="@zzzz",
            content="Hello",
            expect_reply=False,
        )
    assert bus.inbound.empty()

    recycle_dir = tmp_path / "recycle"
    recycle_dir.mkdir()
    sessions = SessionManager(recycle_dir)
    _persist(sessions, "websocket:source", "websocket:target")
    bus = MessageBus()
    tool = SendSessionMessageTool(sessions=sessions, bus=bus)
    source = await _handle(sessions, "websocket:source")
    target = await _handle(sessions, "websocket:target")

    await tool.enqueue(
        source_session_key=source.session_key,
        target_handle=target.name,
        content="Question",
        expect_reply=False,
    )
    received = await bus.consume_inbound()
    assert await sessions.state.delete(source.session_key)
    await sessions.state.get("websocket:replacement")
    replacement = await SessionHandleResolver(sessions).ahandle_for_session(
        "websocket:replacement"
    )
    assert replacement is not None
    assert replacement.name == source.name

    with request_context(RequestContext(
        channel="system",
        chat_id=target.session_key,
        session_key=target.session_key,
        metadata=received.metadata,
    )):
        result = await tool.execute(
            to=f"@{source.name}",
            content="Answer",
            expect_reply=False,
        )
    assert result == f"Sent to @{source.name}."
    reply = await bus.consume_inbound()
    assert reply.chat_id == replacement.session_key


@pytest.mark.asyncio
async def test_named_agent_handles_cannot_bypass_delegation_in_either_direction(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path)
    bus = MessageBus()
    scheduler = _Scheduler()
    tool = SendSessionMessageTool(sessions=sessions, bus=bus, schedule_later=scheduler)
    try:
        parent = await sessions.state.get_header("telegram:parent")
        legacy = await sessions.state.get_header("websocket:agent-legacy")
        home = await sessions.state.import_messages(
            "websocket:agent-editor", [], metadata={"agent_id": "editor", "agent_home": True},
        )
        work = await sessions.state.import_messages("websocket:ordinary-id", [], metadata={
            "agent_id": "editor", "delegated_from": parent.key, "delegated_generation": parent.generation,
        })
        handles = await SessionHandleResolver(sessions).alist_all_by_key()
        for source, target in ((parent, work), (legacy, home), (home, work), (work, parent)):
            channel, chat_id = source.key.split(":", 1)
            with request_context(RequestContext(
                channel, chat_id, session_key=source.key, session_generation=source.generation,
            )):
                result = await tool.execute(
                    to=f"@{handles[target.key].name}", content="continue", expect_reply=True, reply_timeout_seconds=5,
                )
            assert result.is_error
            if target is not parent:
                assert "agents(action='continue', session=" in result
        assert bus.inbound.empty() and not scheduler.calls
        assert not tool._sent_at

        await tool.enqueue(source_session_key=parent.key, target_handle=handles[legacy.key].name,
                           content="ordinary message", expect_reply=False)
        assert (await bus.consume_inbound()).session_key == legacy.key
    finally:
        await sessions.state.aclose()


@pytest.mark.asyncio
async def test_rate_limit_rolling_window_and_source_cleanup(tmp_path: Path) -> None:
    dir1 = tmp_path / "rolling"
    dir1.mkdir()
    sessions = SessionManager(dir1)
    _persist(sessions, "websocket:a", "websocket:b", "websocket:target")
    now = 0.0
    tool = SendSessionMessageTool(
        sessions=sessions,
        bus=MessageBus(),
        max_messages_per_minute=1,
        clock=lambda: now,
    )
    target = (await _handle(sessions, "websocket:target")).name

    await tool.enqueue(
        source_session_key="websocket:a",
        target_handle=target,
        content="A1",
        expect_reply=False,
    )
    await tool.enqueue(
        source_session_key="websocket:b",
        target_handle=target,
        content="B1",
        expect_reply=False,
    )
    with pytest.raises(SessionMessageError, match="rate limit"):
        await tool.enqueue(
            source_session_key="websocket:a",
            target_handle=target,
            content="A2",
            expect_reply=False,
        )
    now = 61.0
    await tool.enqueue(
        source_session_key="websocket:a",
        target_handle=target,
        content="A3",
        expect_reply=False,
    )

    dir2 = tmp_path / "cleanup"
    dir2.mkdir()
    sessions = SessionManager(dir2)
    _persist(sessions, "websocket:a", "websocket:b", "websocket:c", "websocket:target")
    now = 0.0
    tool = SendSessionMessageTool(
        sessions=sessions,
        bus=MessageBus(),
        max_messages_per_minute=2,
        clock=lambda: now,
    )
    target = (await _handle(sessions, "websocket:target")).name

    for source in ("websocket:a", "websocket:b"):
        await tool.enqueue(
            source_session_key=source,
            target_handle=target,
            content="initial",
            expect_reply=False,
        )
    now = 30.0
    await tool.enqueue(
        source_session_key="websocket:a",
        target_handle=target,
        content="recent",
        expect_reply=False,
    )
    now = 61.0
    await tool.enqueue(
        source_session_key="websocket:c",
        target_handle=target,
        content="trigger cleanup",
        expect_reply=False,
    )

    assert set(tool._sent_at) == {"websocket:a", "websocket:c"}
    await tool.enqueue(
        source_session_key="websocket:a",
        target_handle=target,
        content="within rolling window",
        expect_reply=False,
    )
    with pytest.raises(SessionMessageError, match="rate limit"):
        await tool.enqueue(
            source_session_key="websocket:a",
            target_handle=target,
            content="over limit",
            expect_reply=False,
        )


@pytest.mark.asyncio
async def test_reply_timeout_delivery_failure_and_reverse_cancellation(
    tmp_path: Path,
) -> None:
    dir1 = tmp_path / "timeout_fire"
    dir1.mkdir()
    sessions = SessionManager(dir1)
    _persist(sessions, "websocket:source", "websocket:target")
    bus = MessageBus()
    scheduler = _Scheduler()
    tool = SendSessionMessageTool(sessions=sessions, bus=bus, schedule_later=scheduler)
    target = await _handle(sessions, "websocket:target")

    await tool.enqueue(
        source_session_key="websocket:source",
        target_handle=target.name,
        content="Question",
        expect_reply=True,
        reply_timeout_seconds=5,
    )
    inbound = await bus.consume_inbound()
    assert inbound.session_generation == sessions.read_session_version(target.session_key)[0]
    source_generation = sessions.read_session_version("websocket:source")[0]
    await sessions.state.delete("websocket:source")
    await sessions.state.import_messages("websocket:source", [], metadata={"agent_id": "editor"})
    delay, timer = scheduler.calls[0]
    assert delay == 5
    timer.fire()
    await asyncio.sleep(0)
    timeout = await bus.consume_inbound()
    assert timeout.chat_id == "websocket:source"
    assert timeout.session_generation == source_generation
    assert timeout.is_user_input
    assert timeout.content == f"No reply from @{target.name} after 5 seconds."

    dir2 = tmp_path / "timeout_fail"
    dir2.mkdir()
    sessions = SessionManager(dir2)
    _persist(sessions, "websocket:source", "websocket:target")
    bus = MessageBus()
    scheduler = _Scheduler()
    tool = SendSessionMessageTool(sessions=sessions, bus=bus, schedule_later=scheduler)
    target = await _handle(sessions, "websocket:target")

    await tool.enqueue(
        source_session_key="websocket:source",
        target_handle=target.name,
        content="Question",
        expect_reply=True,
        reply_timeout_seconds=5,
    )
    await bus.consume_inbound()

    async def fail_publish(_message) -> None:
        raise RuntimeError("queue unavailable")

    bus.publish_inbound = fail_publish
    with patch("nanobot.agent.tools.session_messages.logger") as logger:
        scheduler.calls[0][1].fire()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
    assert tool._expiry_tasks == set()
    logger.exception.assert_called_once_with("Session reply timeout delivery failed")

    dir3 = tmp_path / "reverse_cancel"
    dir3.mkdir()
    sessions = SessionManager(dir3)
    _persist(sessions, "websocket:source", "websocket:target")
    bus = MessageBus()
    scheduler = _Scheduler()
    tool = SendSessionMessageTool(sessions=sessions, bus=bus, schedule_later=scheduler)
    source = await _handle(sessions, "websocket:source")
    target = await _handle(sessions, "websocket:target")

    await tool.enqueue(
        source_session_key=source.session_key,
        target_handle=target.name,
        content="Question",
        expect_reply=True,
        reply_timeout_seconds=5,
    )
    await tool.enqueue(
        source_session_key=target.session_key,
        target_handle=source.name,
        content="Answer",
        expect_reply=False,
    )
    assert scheduler.calls[0][1].cancelled
