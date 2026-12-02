import asyncio
import threading
from dataclasses import replace
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop, run_session, stop_loop, visible_message
from nanobot.agent.automation_turns import AutomationTurnError
from nanobot.agent.session_inbox import SessionInbox
from nanobot.agent.tools.context import current_request_context
from nanobot.agent.tools.cron import CronTool
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import CommandResultEvent, TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnCompleted
from nanobot.command.results import message_text
from nanobot.cron.service import CronService
from nanobot.cron.session_turns import CRON_DEFER_UNTIL_IDLE_META, CRON_TRIGGER_META
from nanobot.goal.assembly import install_goal
from nanobot.providers.base import GenerationSettings, LLMResponse, LLMUsage, ToolCallRequest
from nanobot.runtime_context import public_history_messages
from nanobot.security.workspace_access import current_workspace_scope
from nanobot.session.automation_turns import AUTOMATION_HISTORY_META
from nanobot.session.goal_state import GOAL_STATE_KEY
from nanobot.session.history_visibility import is_hidden_history_message
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import (
    PENDING_FOLLOWUPS_KEY,
    REQUEST_ORIGIN_METADATA_KEY,
    pending_followups,
)
from nanobot.triggers.local_session_turns import LOCAL_TRIGGER_META
from nanobot.webui.recovery import RecoveryCoordinator


@pytest.fixture
async def loop(tmp_path):
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = False
    provider.estimate_prompt_tokens.return_value = (100, "test")
    agent = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=tmp_path, model="test-model",
        builtin_assembly=install_goal,
    )
    agent.tools.get_definitions = MagicMock(return_value=[])
    try:
        yield agent
    finally:
        await agent.aclose()


async def test_idle_new_resets_session_and_accepts_next_message(loop):
    key = "websocket:new-test"
    session = loop.sessions.get_or_create(key)
    session.add_message("user", "old message")
    session.last_archived = len(session.messages)
    loop.sessions.save(session)
    loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="fresh reply"))
    worker = asyncio.create_task(loop.run())
    try:
        await loop.bus.publish_inbound(InboundMessage(
            channel="websocket", sender_id="client", chat_id="new-test", content="/new",
        ))
        async with asyncio.timeout(5):
            while True:
                reply = await loop.bus.consume_outbound()
                if isinstance(reply.event, CommandResultEvent) and reply.event.command == "/new":
                    break
        assert message_text(reply) == "New session started."
        assert (await loop.sessions.state.read(key)).messages == []

        await loop.bus.publish_inbound(InboundMessage(
            channel="websocket", sender_id="client", chat_id="new-test", content="hello",
        ))
        async with asyncio.timeout(5):
            while True:
                reply = await loop.bus.consume_outbound()
                if reply.event is None:
                    break
        assert reply.content == "fresh reply"
        assert "old message" not in str((await loop.sessions.state.read(key)).messages)
    finally:
        loop.stop()
        await asyncio.wait_for(worker, timeout=3)


async def test_message_queued_during_idle_new_runs_in_reset_session(loop):
    key = "websocket:queued-new"
    entered, release = asyncio.Event(), asyncio.Event()
    cancel_tasks = loop._cancel_active_tasks

    async def blocked_cancel(session_key):
        entered.set()
        await release.wait()
        result = await cancel_tasks(session_key)
        assert asyncio.current_task() in loop._active_tasks[session_key]
        assert session_key in loop._pending_queues
        return result

    loop._cancel_active_tasks = blocked_cancel
    loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="fresh reply"))
    worker = asyncio.create_task(loop.run())
    try:
        await loop.bus.publish_inbound(InboundMessage(
            channel="websocket", sender_id="client", chat_id="queued-new", content="/new",
        ))
        await asyncio.wait_for(entered.wait(), timeout=5)
        await loop.bus.publish_inbound(InboundMessage(
            channel="websocket", sender_id="client", chat_id="queued-new", content="hello",
        ))
        async with asyncio.timeout(5):
            while loop._pending_queues[key].empty():
                await asyncio.sleep(0.01)
        release.set()
        replies = []
        async with asyncio.timeout(5):
            while len(replies) < 2:
                reply = await loop.bus.consume_outbound()
                if reply.event is None or (isinstance(reply.event, CommandResultEvent) and reply.event.command == "/new"):
                    replies.append(message_text(reply))
        assert replies == ["New session started.", "fresh reply"]
        session = await loop.sessions.state.read(key)
        assert any(str(message.get("content", "")).startswith("hello") for message in session.messages)
    finally:
        release.set()
        loop.stop()
        await asyncio.wait_for(worker, timeout=3)


async def test_new_during_active_turn_stops_it_and_resets_session(loop):
    key = "websocket:busy-new"
    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def chat(**kwargs):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    loop.provider.chat_stream_with_retry = chat
    loop.consolidator.archive_session = AsyncMock()
    worker = asyncio.create_task(loop.run())
    try:
        await loop.bus.publish_inbound(InboundMessage(
            channel="websocket", sender_id="client", chat_id="busy-new", content="old message",
        ))
        await asyncio.wait_for(started.wait(), timeout=5)
        await loop.bus.publish_inbound(InboundMessage(
            channel="websocket", sender_id="client", chat_id="busy-new", content="/new",
        ))
        async with asyncio.timeout(5):
            while True:
                reply = await loop.bus.consume_outbound()
                if isinstance(reply.event, CommandResultEvent) and reply.event.command == "/new":
                    break
        assert cancelled.is_set()
        assert (await loop.sessions.state.read(key)).messages == []
    finally:
        loop.stop()
        await asyncio.wait_for(worker, timeout=3)


@pytest.mark.parametrize("followup_scope", ["same", "restricted", "other-project"])
async def test_followup_keeps_its_workspace_authority(loop, tmp_path, followup_scope):
    project = tmp_path / "other-project"
    project.mkdir()
    initial_scope = {"project_path": str(tmp_path), "access_mode": "full"}
    next_scope = {
        "project_path": str(project if followup_scope == "other-project" else tmp_path),
        "access_mode": "restricted" if followup_scope == "restricted" else "full",
    }
    observed = []

    async def chat(**kwargs):
        scope = current_workspace_scope()
        observed.append(scope.metadata())
        if len(observed) == 1:
            await loop.bus.publish_inbound(InboundMessage(
                channel="websocket", sender_id="client", chat_id="initial", content="second",
                metadata={"workspace_scope": next_scope},
            ))
            async with asyncio.timeout(3):
                while loop._pending_queues["websocket:initial"].empty():
                    await asyncio.sleep(0)
        return LLMResponse(content="done")

    loop.provider.chat_stream_with_retry = chat
    loop.runner.run = AsyncMock(wraps=loop.runner.run)
    worker = asyncio.create_task(loop.run())
    try:
        await loop.bus.publish_inbound(InboundMessage(
            channel="websocket", sender_id="owner", chat_id="initial", content="first",
            metadata={"workspace_scope": initial_scope},
        ))
        async with asyncio.timeout(5):
            while not observed or "websocket:initial" in loop._pending_queues:
                await asyncio.sleep(0.01)
        assert observed == [initial_scope, next_scope]
        assert loop.runner.run.await_count == (1 if followup_scope == "same" else 2)
    finally:
        loop.stop()
        await asyncio.wait_for(worker, timeout=3)


@pytest.mark.parametrize("rejection", ["stop", "followup", "replaced-followup", "idle"])
async def test_rejected_input_does_not_stop_other_sessions(loop, monkeypatch, rejection):
    state = loop.sessions.state
    session = await state.get("websocket:busy")
    model_started, release_model = asyncio.Event(), asyncio.Event()
    readers_started, release_readers = threading.Event(), threading.Event()
    idle_checked = asyncio.Event()
    active_turn = rejection in {"followup", "replaced-followup"}
    readers = []

    async def chat(**kwargs):
        if active_turn and not model_started.is_set():
            model_started.set()
            await release_model.wait()
        return LLMResponse(content="still responsive")

    async def reply(chat_id):
        async with asyncio.timeout(5):
            while True:
                message = await loop.bus.consume_outbound()
                if message.chat_id == chat_id and (message.event is None or isinstance(message.event, TurnFailureNotice)):
                    return message

    original_list = loop.sessions._store.list_metadata

    def blocked_list(**filters):
        readers_started.set()
        assert release_readers.wait(5)
        return original_list(**filters)

    loop.provider.chat_stream_with_retry = chat
    if rejection == "idle":
        loop.settings_store.update(lambda s: replace(s, session_ttl_minutes=15))
        original_check = loop.auto_compact.check_expired

        async def observed_check(*args, **kwargs):
            try:
                await original_check(*args, **kwargs)
            finally:
                idle_checked.set()

        monkeypatch.setattr(loop.auto_compact, "check_expired", observed_check)
        loop._next_idle_compact_check_at = 0
    run_task = asyncio.create_task(loop.run())
    try:
        if active_turn:
            await loop.bus.publish_inbound(InboundMessage(
                channel="websocket", sender_id="u", chat_id="busy", content="first",
                metadata={"webui": True}, session_generation=session.generation,
            ))
            await asyncio.wait_for(model_started.wait(), timeout=3)
        if rejection == "replaced-followup":
            await state.reset(session.key)
        else:
            monkeypatch.setattr(loop.sessions._store, "list_metadata", blocked_list)
            readers = [asyncio.create_task(state.list_metadata()) for _ in range(64)]
            assert await asyncio.to_thread(readers_started.wait, 2)

        if rejection == "idle":
            await asyncio.wait_for(idle_checked.wait(), timeout=3)
        else:
            rejected = InboundMessage(
                channel="telegram" if rejection == "stop" else "websocket",
                sender_id="u", chat_id="busy",
                content="/stop" if rejection == "stop" else "rejected follow-up",
                metadata={"webui": True}, session_generation=session.generation,
            )
            await loop.bus.publish_inbound(rejected)
            notice = await reply("busy")
            assert (notice.event, notice.content) == (TurnFailureNotice("internal"), "")
        assert not run_task.done()

        release_readers.set()
        await asyncio.gather(*readers)
        await loop.bus.publish_inbound(InboundMessage(
            channel="telegram", sender_id="u", chat_id="other", content="hello",
        ))
        assert (await reply("other")).content == "still responsive"
        if active_turn:
            assert not release_model.is_set()
            assert loop._pending_queues[session.key].empty()
            saved = await state.read(session.key)
            assert pending_followups(saved) == []
    finally:
        release_readers.set()
        await asyncio.gather(*readers, return_exceptions=True)
        loop.stop()
        run_task.cancel()
        await asyncio.gather(run_task, return_exceptions=True)


def _automation_message(kind: str, name: str, *, turn_id: str | None = None) -> InboundMessage:
    turn_id = name if turn_id is None else turn_id
    metadata = (
        {
            CRON_TRIGGER_META: {"job_id": name, "run_id": turn_id, "persist_content": name},
            CRON_DEFER_UNTIL_IDLE_META: True,
        }
        if kind == "cron"
        else {
            LOCAL_TRIGGER_META: {
                "trigger_id": name, "delivery_id": turn_id, "persist_content": name,
            },
        }
    )
    return InboundMessage(
        channel="websocket", sender_id=kind, chat_id="test", content=name, metadata=metadata,
    )


async def test_cron_failure_completes_even_if_its_notice_cannot_be_queued(loop):
    msg = _automation_message("cron", "unavailable")
    msg.channel = "telegram"
    loop.provider.chat_stream_with_retry = AsyncMock(side_effect=RuntimeError("turn failed"))

    def reject_notice(outbound):
        if isinstance(outbound.event, TurnFailureNotice):
            raise RuntimeError("outbox full")
        return outbound

    loop.bus.prepare_outbound = reject_notice
    with pytest.raises(AutomationTurnError, match="turn failed"):
        await asyncio.wait_for(loop.submit_automation_turn(msg), timeout=3)


@pytest.mark.parametrize("kind", ["cron", "local_trigger"])
async def test_automation_turn_is_deferred_while_session_active(loop, kind):
    key = "websocket:test"
    pending = SessionInbox()
    loop._pending_queues.install(key, pending)
    pending_ids = (
        loop.pending_cron_job_ids_for_session
        if kind == "cron"
        else loop.pending_local_trigger_ids_for_session
    )
    msg = _automation_message(kind, "deferred")
    run_task = asyncio.create_task(loop.run())

    try:
        await loop.bus.publish_inbound(msg)
        async with asyncio.timeout(3):
            while not pending.deferred:
                await asyncio.sleep(0)
        assert pending.empty()
        assert loop._active_tasks == {}
        assert pending.deferred == (msg,)
        assert pending_ids(key) == {"deferred"}

        loop._process_message = AsyncMock(return_value=None)
        await loop._run_session_queue(key, pending)
        assert loop._process_message.await_args.args[0] is msg
        assert not pending.deferred
        assert pending_ids(key) == set()
    finally:
        loop.stop()
        if not run_task.done():
            run_task.cancel()
        await asyncio.gather(run_task, return_exceptions=True)


@pytest.mark.parametrize("kind", ["cron", "local_trigger"])
async def test_submitted_automation_reports_pending_until_completed(loop, kind):
    coordinator = loop._automation_turns
    coordinator._enqueue = AsyncMock()
    pending_ids = (
        loop.pending_cron_job_ids_for_session
        if kind == "cron"
        else loop.pending_local_trigger_ids_for_session
    )
    msg = _automation_message(kind, "pending")
    submit_task = asyncio.create_task(loop.submit_automation_turn(msg))

    try:
        await asyncio.sleep(0)
        assert pending_ids(msg.session_key) == {"pending"}

        response = OutboundMessage(channel="websocket", chat_id="test", content="done")
        coordinator.complete(msg, response=response)

        assert await asyncio.wait_for(submit_task, timeout=1) is response
        assert pending_ids(msg.session_key) == set()
    finally:
        if not submit_task.done():
            submit_task.cancel()
        await asyncio.gather(submit_task, return_exceptions=True)


@pytest.mark.parametrize(
    ("first_kind", "second_fails", "bus_running"),
    [
        ("cron", False, False),
        ("cron", True, True),
        ("local_trigger", False, True),
        ("local_trigger", True, False),
    ],
)
async def test_automation_turns_complete_independently(loop, first_kind, second_fails, bus_running):
    started, release = asyncio.Event(), asyncio.Event()
    release_second = asyncio.Event()
    senders = []

    async def chat(**kwargs):
        senders.append(current_request_context().sender_id)
        if len(senders) == 1:
            started.set()
            await release.wait()
            return LLMResponse(content="first response")
        await release_second.wait()
        if second_fails:
            raise RuntimeError("second task failed")
        return LLMResponse(content="second response")

    loop.provider.chat_stream_with_retry = chat
    second_kind = "local_trigger" if first_kind == "cron" else "cron"
    first_msg = _automation_message(first_kind, "first", turn_id="shared")
    second_msg = _automation_message(second_kind, "second", turn_id="shared")
    pending_ids = {
        "cron": loop.pending_cron_job_ids_for_session,
        "local_trigger": loop.pending_local_trigger_ids_for_session,
    }
    key = first_msg.session_key
    tasks = []
    if bus_running:
        tasks.append(asyncio.create_task(loop.run()))
        await asyncio.sleep(0)
    first = asyncio.create_task(loop.submit_automation_turn(first_msg))
    tasks.append(first)
    try:
        await asyncio.wait_for(started.wait(), timeout=3)
        second = asyncio.create_task(loop.submit_automation_turn(second_msg))
        tasks.append(second)
        await asyncio.sleep(0)
        assert pending_ids[first_kind](key) == {"first"}
        assert pending_ids[second_kind](key) == {"second"}
        duplicate = _automation_message(first_kind, "another definition", turn_id="shared")
        with pytest.raises(RuntimeError, match="already pending"):
            await asyncio.wait_for(loop.submit_automation_turn(duplicate), timeout=3)
        release.set()
        first_response = await asyncio.wait_for(first, timeout=3)
        assert first_response.content == "first response"
        assert pending_ids[first_kind](key) == set()
        assert pending_ids[second_kind](key) == {"second"}
        assert not second.done()
        release_second.set()
        if second_fails:
            with pytest.raises(AutomationTurnError, match="second task failed"):
                await asyncio.wait_for(second, timeout=3)
        else:
            second_response = await asyncio.wait_for(second, timeout=3)
            assert second_response.content == "second response"
        assert senders == [first_kind, second_kind]
        assert pending_ids[second_kind](key) == set()
        loop.sessions.invalidate(key)
        session = loop.sessions.get_or_create(key)
        user_rows = [message for message in session.messages if message["role"] == "user"]
        assert [message[AUTOMATION_HISTORY_META]["kind"] for message in user_rows] == [
            first_kind, second_kind,
        ]
        assert PENDING_FOLLOWUPS_KEY not in session.metadata
    finally:
        release.set()
        release_second.set()
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def test_cancelled_session_completes_queued_automation_waiters(loop):
    started = asyncio.Event()

    async def chat(**kwargs):
        started.set()
        await asyncio.Event().wait()

    loop.provider.chat_stream_with_retry = chat
    worker = asyncio.create_task(run_session(loop, InboundMessage(
        channel="websocket", sender_id="u", chat_id="test", content="user request",
    )))
    tasks = [worker]
    try:
        await asyncio.wait_for(started.wait(), timeout=3)
        cron = asyncio.create_task(loop.submit_automation_turn(_automation_message("cron", "cron")))
        trigger = asyncio.create_task(loop.submit_automation_turn(
            _automation_message("local_trigger", "trigger"),
        ))
        tasks.extend([cron, trigger])
        await asyncio.sleep(0)
        assert len(loop._pending_queues["websocket:test"].deferred) == 2
        worker.cancel()
        with pytest.raises(asyncio.CancelledError):
            await worker
        for task in (cron, trigger):
            with pytest.raises(AutomationTurnError, match="CancelledError"):
                await asyncio.wait_for(task, timeout=3)
        assert "websocket:test" not in loop._pending_queues
        assert loop.pending_cron_job_ids_for_session("websocket:test") == set()
        assert loop.pending_local_trigger_ids_for_session("websocket:test") == set()
        session = loop.sessions.get_or_create("websocket:test")
        assert PENDING_FOLLOWUPS_KEY not in session.metadata
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.parametrize("followup_still_queued", [True, False])
@pytest.mark.parametrize("shutdown", [True, False])
async def test_stopped_followups_are_not_recovered_but_shutdown_preserves_them(
    loop,
    tmp_path,
    monkeypatch,
    followup_still_queued,
    shutdown,
):
    started = asyncio.Event()

    async def hold_turn(_msg, **_kwargs):
        started.set()
        await asyncio.Event().wait()

    # Only the inbox owner must be busy. Keep the real journal, cancellation and
    # restart scan without making this test depend on prompt or provider startup.
    monkeypatch.setattr(loop, "_process_message", hold_turn)
    key = "websocket:test"
    await loop._enqueue_session_message(InboundMessage(
        channel="websocket", sender_id="u", chat_id="test", content="first",
        metadata={"webui": True},
    ))
    await asyncio.wait_for(started.wait(), timeout=30)
    (await loop._enqueue_session_message(InboundMessage(
        channel="websocket", sender_id="u", chat_id="test", content="cancel me",
        metadata={"webui": True},
    )))

    if not followup_still_queued:
        consumed = loop._pending_queues[key].get_nowait()
        assert consumed.content == "cancel me"
    session = loop.sessions.get_or_create(key)
    assert [message.content for message in pending_followups(session)] == ["cancel me"]

    if shutdown:
        loop.preserve_inflight_turns_on_shutdown()
        await loop.aclose()
    else:
        stop = InboundMessage(
            channel="websocket", sender_id="u", chat_id="test", content="/stop",
        )
        await loop._dispatch_command_inline(stop, stop.content, loop.commands.dispatch_priority)

    # Use fresh managers and the real startup scan: a cache-only assertion can
    # miss the canceled journal being replayed from disk on the next restart.
    expected = ["cancel me"] if shutdown else []
    for _ in range(2):
        restarted = SessionManager(tmp_path)
        bus = MessageBus()
        assert key in {item["key"] for item in restarted.list_sessions()}
        assert [message.content for message in pending_followups(
            restarted.get_or_create(key)
        )] == expected
        await RecoveryCoordinator(restarted, bus).scan()
        recovered = []
        while not bus.inbound.empty():
            recovered.append((await bus.consume_inbound()).content)
        assert recovered == expected


async def test_cancel_preserves_followups_accepted_after_cancellation_started(loop):
    key = "websocket:test"
    session = await loop.sessions.state.get(key)

    async def journal(content):
        await loop.sessions.state.queue_followup(key, InboundMessage(
            channel="websocket", sender_id="u", chat_id="test", content=content,
            metadata={"webui": True}, session_generation=session.generation,
        ))

    await journal("old followup")
    started = asyncio.Event()
    cancelling = asyncio.Event()
    release = asyncio.Event()

    async def worker():
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelling.set()
            await release.wait()

    task = asyncio.create_task(worker())
    loop._track_active_task(key, task)
    await started.wait()
    stop = asyncio.create_task(loop._cancel_active_tasks(key))
    try:
        await asyncio.wait_for(cancelling.wait(), timeout=3)
        await journal("new followup")
    finally:
        release.set()
        await stop

    loop.sessions.invalidate(key)
    assert [message.content for message in pending_followups(
        loop.sessions.get_or_create(key)
    )] == ["new followup"]


@pytest.fixture
def handoff_started(loop, monkeypatch):
    """Exercise the real dispatcher and inbox without waiting on turn storage."""
    started = asyncio.Event()

    async def process_message(msg, **_kwargs):
        if msg.content == "original turn":
            started.set()
            await asyncio.Event().wait()
        return OutboundMessage(channel=msg.channel, chat_id=msg.chat_id, content="automation finished")

    monkeypatch.setattr(loop.sessions.state, "read", AsyncMock(return_value=None))
    monkeypatch.setattr(loop, "_process_message", process_message)
    return started


@pytest.mark.parametrize("kind", ["cron", "local_trigger"])
async def test_stop_does_not_strand_automation_submitted_during_cleanup(
    loop, monkeypatch, kind, handoff_started,
):
    cleaning_exec = asyncio.Event()
    cancel_launches = loop._exec_session_manager._cancel_launches

    async def observe_launch_cleanup(launches):
        # Wake the submitter from the real exec cleanup without adding a
        # suspension that could hide the late queue removal this test catches.
        cleaning_exec.set()
        return await cancel_launches(launches)

    monkeypatch.setattr(loop._exec_session_manager, "_cancel_launches", observe_launch_cleanup)
    async with asyncio.timeout(5), asyncio.TaskGroup() as tasks:
        await loop._dispatch_inbound(InboundMessage(
            channel="websocket", sender_id="user", chat_id="test", content="original turn",
        ))
        await handoff_started.wait()
        stop = tasks.create_task(loop._dispatch_inbound(InboundMessage(
            channel="websocket", sender_id="user", chat_id="test", content="/stop",
        )))
        await cleaning_exec.wait()
        submitted = tasks.create_task(loop.submit_automation_turn(_automation_message(kind, "new work")))
        await stop
        while True:
            reply = await loop.bus.consume_outbound()
            if isinstance(reply.event, CommandResultEvent) and reply.event.command == "/stop":
                break
        result = await submitted
        assert result is not None and result.content == "automation finished"


async def test_automation_arriving_during_queue_cancellation_is_not_stranded(loop, handoff_started):
    notifying = asyncio.Event()
    release_notification = asyncio.Event()

    async def observe_completion(event):
        if event.context.metadata.get("message_id") == "queued-compact":
            notifying.set()
            await release_notification.wait()

    loop.bus.subscribe(observe_completion, TurnCompleted)
    async with asyncio.timeout(5), asyncio.TaskGroup() as tasks:
        await loop._dispatch_inbound(InboundMessage(
            channel="websocket", sender_id="user", chat_id="test", content="original turn",
        ))
        await handoff_started.wait()
        await loop._dispatch_inbound(InboundMessage(
            channel="websocket", sender_id="user", chat_id="test", content="/compact",
            metadata={"message_id": "queued-compact"},
        ))
        stop = tasks.create_task(loop._dispatch_inbound(InboundMessage(
            channel="websocket", sender_id="user", chat_id="test", content="/stop",
        )))
        try:
            await notifying.wait()
            msg = _automation_message("cron", "after queue cancellation")
            submitted = tasks.create_task(loop.submit_automation_turn(msg))
            while "after queue cancellation" not in loop.pending_cron_job_ids_for_session(msg.session_key):
                await asyncio.sleep(0)
        finally:
            release_notification.set()
        await stop
        while True:
            reply = await loop.bus.consume_outbound()
            if isinstance(reply.event, CommandResultEvent) and reply.event.command == "/stop":
                break
        result = await submitted
        assert result is not None and result.content == "automation finished"


async def test_shutdown_rejects_automation_before_starting_cleanup(loop):
    started = asyncio.Event()
    cleaning = asyncio.Event()
    release = asyncio.Event()

    async def chat(**_kwargs):
        if not started.is_set():
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleaning.set()
                await release.wait()
        return LLMResponse(content="too late to start")

    loop.provider.chat_stream_with_retry = chat
    await loop._enqueue_session_message(InboundMessage(
        channel="websocket", sender_id="user", chat_id="already-active", content="original turn",
    ))
    await asyncio.wait_for(started.wait(), timeout=3)
    close = asyncio.create_task(loop.aclose())
    try:
        await asyncio.wait_for(cleaning.wait(), timeout=3)
        # The snapshot contains another session; both same-key and cross-session
        # submitters must see the closed runtime, not just its active inboxes.
        with pytest.raises(RuntimeError, match="Session execution is closing"):
            await asyncio.wait_for(loop.submit_automation_turn(
                _automation_message("local_trigger", "during shutdown"),
            ), timeout=3)
    finally:
        release.set()
        await asyncio.wait_for(close, timeout=3)


async def test_shutdown_waits_for_worker_already_cancelling_from_stop(loop, monkeypatch):
    started = asyncio.Event()
    cancelling = asyncio.Event()
    release = asyncio.Event()
    closing_resources = asyncio.Event()
    close_subagents = loop.subagents.close

    async def chat(**_kwargs):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelling.set()
            await release.wait()

    async def observe_close():
        closing_resources.set()
        await close_subagents()

    loop.provider.chat_stream_with_retry = chat
    monkeypatch.setattr(loop.subagents, "close", observe_close)
    dispatcher = asyncio.create_task(loop.run())
    close = None
    try:
        async with asyncio.timeout(5):
            await loop.bus.publish_inbound(InboundMessage(
                channel="websocket", sender_id="user", chat_id="test", content="original turn",
            ))
            await started.wait()
            await loop.bus.publish_inbound(InboundMessage(
                channel="websocket", sender_id="user", chat_id="test", content="/stop",
            ))
            await cancelling.wait()
            close = asyncio.create_task(loop.aclose())
            # With no other workers or background tasks, a close that does not
            # join this worker goes straight to shared resource teardown.
            await asyncio.sleep(0)
            assert not closing_resources.is_set()
    finally:
        release.set()
        if close is not None:
            await asyncio.wait_for(close, timeout=3)
        await stop_loop(loop, dispatcher, timeout=3)
    assert closing_resources.is_set()


async def test_replacement_waits_for_same_session_resource_cleanup(loop, monkeypatch):
    started = asyncio.Event()
    cleaning = asyncio.Event()
    release = asyncio.Event()
    cleanup_at_dispatch = []
    dispatch_one = loop._dispatch_one
    cancel_by_session = loop.subagents.cancel_by_session

    async def chat(**_kwargs):
        if not started.is_set():
            started.set()
            await asyncio.Event().wait()
        return LLMResponse(content="automation finished")

    async def observe_dispatch(msg, pending):
        if msg.content == "same session":
            cleanup_at_dispatch.append(release.is_set())
        await dispatch_one(msg, pending)

    async def blocked_cleanup(key):
        cleaning.set()
        await release.wait()
        return await cancel_by_session(key)

    loop.provider.chat_stream_with_retry = chat
    monkeypatch.setattr(loop, "_dispatch_one", observe_dispatch)
    monkeypatch.setattr(loop.subagents, "cancel_by_session", blocked_cleanup)
    dispatcher = asyncio.create_task(loop.run())
    submitted = None
    try:
        async with asyncio.timeout(5):
            await loop.bus.publish_inbound(InboundMessage(
                channel="websocket", sender_id="user", chat_id="test", content="original turn",
            ))
            await started.wait()
            await loop.bus.publish_inbound(InboundMessage(
                channel="websocket", sender_id="user", chat_id="test", content="/stop",
            ))
            await cleaning.wait()
            submitted = asyncio.create_task(loop.submit_automation_turn(
                _automation_message("cron", "same session"),
            ))
            other = _automation_message("cron", "other session")
            other.chat_id = "other"
            assert (await loop.submit_automation_turn(other)).content == "automation finished"
            release.set()
            assert (await submitted).content == "automation finished"
        assert cleanup_at_dispatch == [True]
    finally:
        release.set()
        if submitted is not None:
            submitted.cancel()
            await asyncio.gather(submitted, return_exceptions=True)
        await stop_loop(loop, dispatcher, timeout=3)


async def test_shutdown_joins_control_when_no_worker_remains(loop, monkeypatch):
    cleaning = asyncio.Event()
    release = asyncio.Event()
    closing_resources = asyncio.Event()
    seen_released = []
    cancel_by_session = loop.subagents.cancel_by_session
    close_subagents = loop.subagents.close

    async def blocked_cleanup(key):
        cleaning.set()
        await release.wait()
        return await cancel_by_session(key)

    async def observe_close():
        seen_released.append(release.is_set())
        closing_resources.set()
        await close_subagents()

    monkeypatch.setattr(loop.subagents, "cancel_by_session", blocked_cleanup)
    monkeypatch.setattr(loop.subagents, "close", observe_close)
    dispatcher = asyncio.create_task(loop.run())
    close = None
    try:
        async with asyncio.timeout(5):
            await loop.bus.publish_inbound(InboundMessage(
                channel="websocket", sender_id="user", chat_id="test", content="/stop",
            ))
            await cleaning.wait()
            close = asyncio.create_task(loop.aclose())
            await asyncio.sleep(0)
            assert not closing_resources.is_set()
    finally:
        release.set()
        if close is not None:
            await asyncio.wait_for(close, timeout=3)
        await stop_loop(loop, dispatcher, timeout=3)
    assert seen_released and all(seen_released)


@pytest.mark.parametrize("action", ["stop", "close"])
async def test_cancel_before_worker_runs_completes_automation(loop, action):
    loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="unused"))
    submit = asyncio.create_task(loop.submit_automation_turn(_automation_message("cron", "queued")))
    try:
        await asyncio.sleep(0)
        assert "websocket:test" in loop._pending_queues
        if action == "stop":
            await loop._cancel_active_tasks("websocket:test")
        else:
            await loop.aclose()
        with pytest.raises(AutomationTurnError, match="CancelledError"):
            await asyncio.wait_for(submit, timeout=3)
        loop.provider.chat_stream_with_retry.assert_not_awaited()
        assert "websocket:test" not in loop._pending_queues
        assert loop.pending_cron_job_ids_for_session("websocket:test") == set()
    finally:
        if not submit.done():
            submit.cancel()
        await asyncio.gather(submit, return_exceptions=True)


@pytest.mark.parametrize(
    ("kind", "action", "waiting_for"),
    [
        ("cron", "stop", "session_lock"),
        ("cron", "close", "capacity"),
        ("local_trigger", "stop", "capacity"),
        ("local_trigger", "close", "session_lock"),
    ],
)
async def test_cancel_before_execution_completes_automation(loop, kind, action, waiting_for):
    key = "websocket:test"
    if waiting_for == "capacity":
        blocker = loop._concurrency_gate = asyncio.Semaphore(1)
    else:
        blocker = loop._get_session_lock(key)
    await blocker.acquire()
    loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="unused"))
    submitted = asyncio.create_task(loop.submit_automation_turn(_automation_message(kind, "waiting")))
    try:
        async with asyncio.timeout(3):
            while key not in loop._pending_queues or not loop._pending_queues[key].empty():
                await asyncio.sleep(0)
        if action == "stop":
            await loop._cancel_active_tasks(key)
        else:
            await loop.aclose()
        with pytest.raises(AutomationTurnError, match="CancelledError"):
            await asyncio.wait_for(asyncio.shield(submitted), timeout=1)
        loop.provider.chat_stream_with_retry.assert_not_awaited()
    finally:
        blocker.release()
        if not submitted.done():
            submitted.cancel()
        await asyncio.gather(submitted, return_exceptions=True)


@pytest.mark.parametrize("bus_running", [False, True])
async def test_ingress_sources_share_one_session_worker(loop, bus_running):
    started, release = asyncio.Event(), asyncio.Event()
    handled = []
    workers = []
    key = "websocket:test"

    async def process(msg, **kwargs):
        handled.append(msg.content)
        workers.append(asyncio.current_task())
        if msg.content == "first":
            started.set()
            await release.wait()
        return OutboundMessage(channel=msg.channel, chat_id=msg.chat_id, content=msg.content)

    loop._process_message = process
    tasks = []
    if bus_running:
        tasks.append(asyncio.create_task(loop.run()))
    try:
        first = InboundMessage(channel="websocket", sender_id="u", chat_id="test", content="first")
        if bus_running:
            await loop.bus.publish_inbound(first)
        else:
            (await loop._enqueue_session_message(first))
        await asyncio.wait_for(started.wait(), timeout=3)
        cron = asyncio.create_task(loop.submit_automation_turn(_automation_message("cron", "cron")))
        trigger = asyncio.create_task(loop.submit_automation_turn(
            _automation_message("local_trigger", "trigger"),
        ))
        tasks.extend([cron, trigger])
        await asyncio.sleep(0)
        second = InboundMessage(channel="websocket", sender_id="u", chat_id="test", content="second")
        if bus_running:
            await loop.bus.publish_inbound(second)
            async with asyncio.timeout(3):
                while loop._pending_queues[key].empty():
                    await asyncio.sleep(0)
        else:
            (await loop._enqueue_session_message(second))
        compact = InboundMessage(channel="websocket", sender_id="u", chat_id="test", content="/compact")
        await loop._dispatch_command_inline(compact, compact.content, loop.commands.dispatch)
        assert len(loop._active_tasks[key]) == 1
        release.set()
        results = await asyncio.wait_for(asyncio.gather(cron, trigger), timeout=3)
        assert [result.content for result in results] == ["cron", "trigger"]
        assert handled == ["first", "second", "/compact", "cron", "trigger"]
        assert len(set(workers)) == 1
        assert loop.bus.inbound_size == 0
        assert key not in loop._pending_queues
    finally:
        release.set()
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.parametrize("start_with_cron", [False, True])
async def test_cron_restriction_follows_the_current_turn(loop, tmp_path, start_with_cron):
    cron = CronService(tmp_path / "jobs.json")
    tool = CronTool(cron)
    started, release = asyncio.Event(), asyncio.Event()
    attempts = []
    workers = []

    async def chat(**kwargs):
        workers.append(asyncio.current_task())
        result = await tool.execute(action="add", message="reminder", every_seconds=60)
        attempts.append(result)
        if len(attempts) == 1:
            started.set()
            await release.wait()
        return LLMResponse(content="done")

    loop.provider.chat_stream_with_retry = chat
    if start_with_cron:
        first = asyncio.create_task(loop.submit_automation_turn(_automation_message("cron", "first")))
    else:
        first = asyncio.create_task(run_session(loop, InboundMessage(
            channel="websocket", sender_id="u", chat_id="test", content="first",
        )))
    tasks = [first]
    try:
        await asyncio.wait_for(started.wait(), timeout=3)
        if not start_with_cron:
            tasks.append(asyncio.create_task(loop.submit_automation_turn(
                _automation_message("cron", "cron"),
            )))
        tasks.append(asyncio.create_task(loop.submit_automation_turn(
            _automation_message("local_trigger", "trigger"),
        )))
        await asyncio.sleep(0)
        release.set()
        await asyncio.wait_for(asyncio.gather(*tasks), timeout=3)
        assert [result.startswith("Created job") for result in attempts] == (
            [False, True] if start_with_cron else [True, False, True]
        )
        blocked = attempts[0 if start_with_cron else 1]
        assert blocked == "Error: cannot schedule new jobs from within a cron job execution"
        assert len(set(workers)) == 1
    finally:
        release.set()
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.parametrize("complete_on_followup", [False, True])
async def test_active_goal_prioritizes_real_followup_before_internal_prompt(loop, complete_on_followup):
    loop.settings_store.update(lambda s: replace(s, max_tool_iterations=1))
    loop.tools.prepare_call = MagicMock(return_value=(None, {}, None))
    loop.tools.execute = AsyncMock(return_value="ok")
    session = loop.sessions.get_or_create("cli:test")
    session.metadata[GOAL_STATE_KEY] = {"status": "active", "objective": "Finish the long goal"}
    loop.sessions.save(session)
    requests = []

    async def chat(*, messages, **kwargs):
        requests.append([dict(message) for message in messages])
        if len(requests) == 1:
            await loop.bus.publish_inbound(InboundMessage(
                channel="cli", sender_id="u", chat_id="test", content="Inspect file B first",
            ))
            async with asyncio.timeout(3):
                while loop._pending_queues["cli:test"].empty():
                    await asyncio.sleep(0)
        elif complete_on_followup or len(requests) == 3:
            await loop.sessions.state.update_metadata(session.key, {
                GOAL_STATE_KEY: {"status": "completed", "objective": "Finish the long goal"},
            })
            return LLMResponse(content="done")
        assert len(requests) <= 3
        return LLMResponse(content="One more check is needed.")

    loop.provider.chat_stream_with_retry = chat
    loop.runner.run = AsyncMock(wraps=loop.runner.run)
    run_task = asyncio.create_task(loop.run())
    try:
        await loop.bus.publish_inbound(InboundMessage(
            channel="cli", sender_id="u", chat_id="test", content="Start the goal",
        ))
        async with asyncio.timeout(5):
            while not requests or "cli:test" in loop._pending_queues:
                await asyncio.sleep(0.01)
        assert len(requests) == (2 if complete_on_followup else 3)
        assert visible_message(requests[1][-1])["content"] == "Inspect file B first"
        if not complete_on_followup:
            assert is_hidden_history_message(requests[2][-1])
            assert "Please continue working toward the objective" in requests[2][-1]["content"]
        loop.runner.run.assert_awaited_once()
        loop.sessions.invalidate("cli:test")
        history = public_history_messages([
            row for row in loop.sessions.get_or_create("cli:test").messages if not is_hidden_history_message(row)
        ])
        assert [message["content"] for message in history if message["role"] == "user"] == [
            "Start the goal", "Inspect file B first",
        ]
    finally:
        loop.stop()
        await asyncio.wait_for(run_task, timeout=3)


async def test_active_goal_keeps_origin_until_queued_independent_command_runs(loop):
    loop.settings_store.update(lambda s: replace(s, max_tool_iterations=1))
    loop.tools.prepare_call = MagicMock(return_value=(None, {}, None))
    loop.tools.execute = AsyncMock(return_value="ok")
    key = "feishu:chat-a"
    session = loop.sessions.get_or_create(key)
    session.metadata[GOAL_STATE_KEY] = {"status": "active", "objective": "Finish the goal"}
    loop.sessions.save(session)
    requests = []
    completed = []
    loop.bus.subscribe(completed.append, TurnCompleted)
    loop.consolidator.compact_idle_session = AsyncMock()
    loop.runner.run = AsyncMock(wraps=loop.runner.run)
    persisted_origin = None

    async def chat(**kwargs):
        nonlocal persisted_origin
        context = current_request_context()
        requests.append((context.chat_id, context.message_id, context.turn_id))
        tokens = len(requests) * 10
        usage = LLMUsage(input_tokens=tokens, output_tokens=0, total_tokens=tokens, reported_tokens=tokens)
        if len(requests) == 1:
            await loop.bus.publish_inbound(InboundMessage(
                channel="feishu", sender_id="user", chat_id="chat-a", content="/compact",
                metadata={"message_id": "message-b"},
            ))
            async with asyncio.timeout(3):
                while loop._pending_queues[key].empty():
                    await asyncio.sleep(0)
        elif len(requests) == 3:
            persisted = SessionManager(loop.workspace).get_or_create(key)
            persisted_origin = persisted.metadata[REQUEST_ORIGIN_METADATA_KEY]
            loop.consolidator.compact_idle_session.assert_not_awaited()
            await loop.tools.get("message").execute(content="Goal reply")
            await loop.sessions.state.mutate_metadata(
                key, lambda metadata: metadata[GOAL_STATE_KEY].update(status="completed"),
            )
            return LLMResponse(content="done", usage=usage)
        return LLMResponse(content="working", finish_reason="tool_calls", usage=usage, tool_calls=[
            ToolCallRequest(id=f"call-{len(requests)}", name="noop", arguments={}),
        ])

    loop.provider.chat_stream_with_retry = chat
    worker = asyncio.create_task(loop.run())
    try:
        await loop.bus.publish_inbound(InboundMessage(
            channel="feishu", sender_id="user", chat_id="chat-a", content="Start the goal",
            metadata={"message_id": "message-a"},
        ))
        async with asyncio.timeout(5):
            while not requests or key in loop._pending_queues:
                await asyncio.sleep(0.01)
        assert [request[:2] for request in requests] == [("chat-a", "message-a")] * 3
        assert len({request[2] for request in requests}) == 1
        loop.runner.run.assert_awaited_once()
        loop.consolidator.compact_idle_session.assert_awaited_once()
        assert persisted_origin == {"message_id": "message-a", "turn_id": requests[0][2]}
        by_message = {event.context.metadata.get("message_id"): event for event in completed}
        assert set(by_message) == {"message-a", "message-b"}
        assert by_message["message-a"].outcome == "completed"
        assert len(completed) == 2
        assert by_message["message-a"].usage.total_tokens == 60
        assert [usage.total_tokens for usage in by_message["message-a"].round_usages] == [10, 20, 30]
        assert by_message["message-b"].outcome == "completed"
        assert by_message["message-b"].context.metadata["message_id"] == "message-b"
        assert by_message["message-b"].usage is None
        assert by_message["message-b"].round_usages == ()
        replies = []
        while not loop.bus.outbound.empty():
            reply = loop.bus.outbound.get_nowait()
            if reply.content == "Goal reply":
                replies.append((reply.chat_id, reply.metadata.get("message_id")))
        assert replies == [("chat-a", "message-a")]
    finally:
        await stop_loop(loop, worker, timeout=3)


@pytest.mark.parametrize("operation", ["reset", "delete"])
async def test_stop_does_not_restore_an_obsolete_generation(loop, operation):
    key = "websocket:stop-old-generation"
    session = loop.sessions.get_or_create(key)
    session.metadata[GOAL_STATE_KEY] = {"status": "active", "objective": "Old goal"}
    loop.sessions.save(session)
    waiting = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    async def chat(**_kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            waiting.set()
            await release.wait()
        return LLMResponse(content="New turn handled.", finish_reason="content_filter")

    loop.provider.chat_stream_with_retry = chat
    worker = asyncio.create_task(loop.run())
    try:
        await loop.bus.publish_inbound(InboundMessage(
            channel="websocket", sender_id="user", chat_id="stop-old-generation", content="Work",
        ))
        await asyncio.wait_for(waiting.wait(), 5)
        if operation == "reset":
            await loop.sessions.state.reset(key)
        else:
            assert await loop.sessions.state.delete(key)
        assert await loop._cancel_active_tasks(key) == 1
        current = await loop.sessions.state.read_header(key)
        if operation == "delete":
            assert current is None
        else:
            assert current is not None and current.generation != session.generation
            assert GOAL_STATE_KEY not in current.metadata

        release.set()
        await loop.bus.publish_inbound(InboundMessage(
            channel="websocket", sender_id="user", chat_id="stop-old-generation", content="Fresh input",
        ))
        async with asyncio.timeout(5):
            while calls < 2 or key in loop._pending_queues:
                await asyncio.sleep(0)
        current = await loop.sessions.state.read_header(key)
        assert current is not None and current.generation != session.generation
        assert GOAL_STATE_KEY not in current.metadata
    finally:
        release.set()
        await stop_loop(loop, worker, timeout=5)
