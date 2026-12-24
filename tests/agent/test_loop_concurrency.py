from __future__ import annotations

import asyncio
import gc
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.hook import AgentHook, AgentRunHookContext
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import GoalStatusEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketChannel
from nanobot.providers.base import GenerationSettings, LLMResponse
from nanobot.session import webui_turns as wth
from nanobot.session.manager import Session, SessionManager
from nanobot.session.recovery import PENDING_FOLLOWUP_ID_KEY, pending_followups
from nanobot.session.webui_turns import WebuiTurnCoordinator, WebuiTurnRoutePolicy
from nanobot.webui.metadata import WEBSOCKET_TURN_OWNER_METADATA_KEY
from nanobot.webui.recovery import RecoveryCoordinator
from nanobot.webui.transcript import WebUITranscriptRecorder


def _provider() -> MagicMock:
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    provider.generation = SimpleNamespace(
        max_tokens=4096,
        temperature=0.1,
        reasoning_effort=None,
    )
    return provider


def test_request_concurrency_is_unlimited_by_default(
    monkeypatch: pytest.MonkeyPatch,
    loop_factory,
) -> None:
    monkeypatch.delenv("NANOBOT_MAX_CONCURRENT_REQUESTS", raising=False)

    loop = loop_factory(provider=_provider(), patch_deps=True)

    assert loop._concurrency_gate is None


@pytest.mark.asyncio
async def test_positive_request_concurrency_keeps_explicit_cap(
    monkeypatch: pytest.MonkeyPatch,
    loop_factory,
) -> None:
    monkeypatch.setenv("NANOBOT_MAX_CONCURRENT_REQUESTS", "2")
    loop = loop_factory(provider=_provider(), patch_deps=True)
    gate = loop._concurrency_gate

    assert gate is not None
    for _ in range(2):
        await gate.acquire()
    try:
        assert gate.locked()
    finally:
        for _ in range(2):
            gate.release()


def test_idle_agent_session_locks_are_released(loop_factory):
    loop = loop_factory(provider=_provider())

    for index in range(1000):
        lock = loop._get_session_lock(f"api:temporary-{index}")

    del lock
    gc.collect()

    assert len(loop._session_locks) == 0


@pytest.mark.asyncio
async def test_waiter_keeps_agent_session_lock_alive(loop_factory):
    loop = loop_factory(provider=_provider())
    owner_lock = loop._get_session_lock("api:shared")
    await owner_lock.acquire()
    waiter_started = asyncio.Event()
    waiter_entered = asyncio.Event()

    async def wait_for_lock() -> None:
        lock = loop._get_session_lock("api:shared")
        waiter_started.set()
        async with lock:
            waiter_entered.set()

    waiter = asyncio.create_task(wait_for_lock())
    await waiter_started.wait()

    assert loop._get_session_lock("api:shared") is owner_lock
    assert not waiter_entered.is_set()

    owner_lock.release()
    await waiter
    del owner_lock
    gc.collect()

    assert "api:shared" not in loop._session_locks


@pytest.fixture
async def _idle_loop(tmp_path):
    provider = MagicMock(aclose=AsyncMock(), generation=GenerationSettings())
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="answer"))
    workspace = tmp_path / "workspace"
    manager = SessionManager(workspace, sessions_root=tmp_path / "sessions")
    agent = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=workspace, model="test-model", session_manager=manager,
    )
    try:
        yield agent
    finally:
        await agent.aclose()


def _idle_message(text: str = "question") -> InboundMessage:
    return InboundMessage(
        channel="websocket", sender_id="webui", chat_id="test", content=text,
        metadata={"webui": True, "webui_turn_id": text},
    )


async def _drain_loop(loop) -> None:
    tasks = [task for group in loop._active_tasks.values() for task in group]
    if tasks:
        await asyncio.wait_for(asyncio.gather(*tasks), 10)


@pytest.mark.parametrize("lane", ["execution", "control"])
async def test_busy_session_does_not_run_preparation(_idle_loop, lane):
    msg = _idle_message()
    prepare = AsyncMock(return_value=True)
    owner = (
        _idle_loop._get_session_lock(msg.session_key)
        if lane == "execution"
        else _idle_loop._pending_queues.controlling(msg.session_key)
    )
    async with owner:
        assert not await _idle_loop.enqueue_if_idle(msg, prepare)
    prepare.assert_not_awaited()


@pytest.mark.parametrize("admit", [True, False])
async def test_idle_input_and_racing_ordinary_input_share_fifo(_idle_loop, admit):
    entered, release = asyncio.Event(), asyncio.Event()
    idle, ordinary = _idle_message("prepared"), _idle_message("ordinary")
    _idle_loop._dispatch_one = AsyncMock()

    async def prepare():
        entered.set()
        await release.wait()
        return admit

    task = asyncio.create_task(_idle_loop.enqueue_if_idle(idle, prepare))
    async with asyncio.timeout(5):
        await entered.wait()
        followup = asyncio.create_task(_idle_loop._enqueue_session_message(ordinary))
        try:
            await asyncio.sleep(0)
            assert not followup.done()
            task.cancel()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        await followup
        await _drain_loop(_idle_loop)
    assert [call.args[0].content for call in _idle_loop._dispatch_one.await_args_list] == (
        [idle.content, ordinary.content] if admit else [ordinary.content]
    )


async def test_shutdown_joins_preparation_and_restart_replays_its_journal(_idle_loop, tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")
    image = tmp_path / "original.gif"
    image.write_bytes(b"GIF89a" + bytes(16))
    msg = _idle_message()
    msg.media = [str(image)]
    committed, release = asyncio.Event(), asyncio.Event()

    async def prepare():
        msg.metadata[PENDING_FOLLOWUP_ID_KEY] = await _idle_loop.sessions.state.queue_followup(msg.session_key, msg)
        committed.set()
        await release.wait()
        return True

    _idle_loop.preserve_inflight_turns_on_shutdown()
    submission = asyncio.create_task(_idle_loop.enqueue_if_idle(msg, prepare))
    async with asyncio.timeout(5):
        await committed.wait()
        closing = asyncio.create_task(_idle_loop.aclose())
        try:
            await asyncio.sleep(0)
            assert not closing.done()
        finally:
            release.set()
        await asyncio.gather(submission, closing)
    reopened = SessionManager(_idle_loop.workspace, sessions_root=tmp_path / "sessions")
    bus = MessageBus()
    recovery = RecoveryCoordinator(reopened, bus)
    restarted = make_agent_loop(
        bus=bus, provider=_idle_loop.runtime_resolver.runtime.provider, model="test-model",
        workspace=_idle_loop.workspace, session_manager=reopened, recovery_admission=recovery,
    )
    try:
        await recovery.scan()
        replay = await asyncio.wait_for(bus.consume_inbound(), 5)
        assert (replay.content, replay.media, replay.timestamp) == (msg.content, msg.media, msg.timestamp)
        await restarted._enqueue_session_message(replay)
        await _drain_loop(restarted)
        restarted.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_awaited_once()
        saved = await reopened.state.read(msg.session_key)
        assert saved.messages[0]["content"][0]["type"] == "image_attachment"
        assert saved.messages[-1]["content"] == "answer"
        assert not pending_followups(saved)
    finally:
        await restarted.aclose()


def _make_direct_ws_loop(tmp_path):
    bus = MessageBus()
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=0)
    provider.estimate_prompt_tokens.return_value = (0, "test-counter")
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done", tool_calls=[]))

    loop = make_agent_loop(bus=bus, provider=provider, workspace=tmp_path, model="test-model")
    WebuiTurnCoordinator(bus=bus, sessions=loop.sessions).subscribe()
    loop.turn_delivery_factory.route_policy = WebuiTurnRoutePolicy(loop.sessions)
    loop.tools.get_definitions = MagicMock(return_value=[])
    return loop


@pytest.mark.asyncio
async def test_process_direct_websocket_status_lock_reuse_and_per_run_hooks(tmp_path) -> None:
    loop = _make_direct_ws_loop(tmp_path)
    loop.turn_delivery_factory.route_admission = WebuiTurnRoutePolicy(loop.sessions).admit
    gateway = MagicMock()
    gateway.session_manager = loop.sessions
    gateway.transcripts = WebUITranscriptRecorder(loop.sessions)
    channel = WebSocketChannel({"enabled": True, "allowFrom": ["*"]}, loop.bus, gateway=gateway)

    try:
        for chat_id in ("chat-current", "chat-retired"):
            loop.sessions.save(Session(key=f"websocket:{chat_id}"))

        for retire_destination in (False, True):
            chat_id = "chat-retired" if retire_destination else "chat-current"
            target_key = f"websocket:{chat_id}"

            response = await loop.process_direct(
                "deliver reminder",
                session_key=f"cron:reminder-{chat_id}",
                channel="websocket",
                chat_id=chat_id,
            )

            assert response is not None
            assert response.content == "done"
            if retire_destination:
                await loop.sessions.state.delete(target_key)

            events = []
            while loop.bus.outbound_size:
                event = await loop.bus.consume_outbound()
                events.append(event)
                await channel.send(event)

            status_messages = [event for event in events if isinstance(event.event, GoalStatusEvent)]
            statuses = [event.event for event in status_messages]
            assert [status.status for status in statuses] == ["running", "idle"], retire_destination
            assert isinstance(statuses[0].started_at, float)
            assert statuses[1].started_at is None
            owners = {event.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] for event in status_messages}
            assert len(owners) == 1
            assert wth.websocket_turn_wall_started_at(chat_id) is None
            assert chat_id not in wth._WEBSOCKET_ACTIVE_TURNS

        hook_events: list[tuple[str, str | None]] = []

        class RecordingHook(AgentHook):
            async def before_run(self, context: AgentRunHookContext) -> None:
                hook_events.append(("before", None))

            async def after_run(self, context: AgentRunHookContext) -> None:
                hook_events.append(("after", context.final_content))

        hook_response = await loop.process_direct(
            "hello", session_key="api:per-run-hook", hooks=[RecordingHook()],
        )
        assert hook_response is not None and hook_response.content == "done"
        assert hook_events == [("before", None), ("after", "done")]

        session_key = "api:fixed"
        lock = loop._session_locks.setdefault(session_key, asyncio.Lock())
        await lock.acquire()
        entered = asyncio.Event()

        async def _process_message(msg, **_kwargs):
            entered.set()
            return OutboundMessage(channel=msg.channel, chat_id=msg.chat_id, content=msg.content)

        loop._process_message = _process_message
        task = asyncio.create_task(loop.process_direct("direct", session_key=session_key))
        try:
            await asyncio.sleep(0)
            assert not entered.is_set()
            lock.release()
            lock_response = await asyncio.wait_for(task, timeout=1.0)
            assert entered.is_set()
            assert lock_response is not None and lock_response.content == "direct"
        finally:
            if lock.locked():
                lock.release()
            if not task.done():
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
    finally:
        wth._WEBSOCKET_ACTIVE_TURNS.clear()
        wth._WEBSOCKET_TURN_WALL_STARTED_AT.clear()
        wth._WEBSOCKET_TURN_IDS.clear()
        wth._WEBSOCKET_TURN_OWNERS.clear()
        await loop.aclose()
