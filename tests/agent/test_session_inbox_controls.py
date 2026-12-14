import asyncio
import threading
from contextlib import asynccontextmanager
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
    RECOVERY_INBOUND_METADATA_KEY,
    REQUEST_ORIGIN_METADATA_KEY,
    pending_followups,
)
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.triggers.local_session_turns import LOCAL_TRIGGER_META
from nanobot.webui.recovery import RecoveryCoordinator


@asynccontextmanager
async def _open_loop(workspace):
    workspace.mkdir(parents=True, exist_ok=True)
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = False
    provider.estimate_prompt_tokens.return_value = (100, "test")
    agent = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=workspace, model="test-model",
        builtin_assembly=install_goal,
    )
    agent.tools.get_definitions = MagicMock(return_value=[])
    try:
        yield agent
    finally:
        await agent.aclose()


def _install_handoff_stub(loop, mp):
    """Exercise the real dispatcher and inbox without waiting on turn storage."""
    started = asyncio.Event()

    async def process_message(msg, **_kwargs):
        if msg.content == "original turn":
            started.set()
            await asyncio.Event().wait()
        return OutboundMessage(channel=msg.channel, chat_id=msg.chat_id, content="automation finished")

    mp.setattr(loop.sessions.state, "read", AsyncMock(return_value=None))
    mp.setattr(loop, "_process_message", process_message)
    return started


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


async def test_new_command_resets_idle_queued_and_active_sessions(tmp_path):
    # Idle /new resets session and accepts next message.
    async with _open_loop(tmp_path / "idle_new") as loop:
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
            async with asyncio.timeout(15):
                while True:
                    reply = await loop.bus.consume_outbound()
                    if isinstance(reply.event, CommandResultEvent) and reply.event.command == "/new":
                        break
            assert message_text(reply) == "New session started."
            assert (await loop.sessions.state.read(key)).messages == []

            await loop.bus.publish_inbound(InboundMessage(
                channel="websocket", sender_id="client", chat_id="new-test", content="hello",
            ))
            async with asyncio.timeout(15):
                while True:
                    reply = await loop.bus.consume_outbound()
                    if reply.event is None:
                        break
            assert reply.content == "fresh reply"
            assert "old message" not in str((await loop.sessions.state.read(key)).messages)
        finally:
            loop.stop()
            await asyncio.wait_for(worker, timeout=15)

    # Message queued during idle /new runs in the reset session.
    async with _open_loop(tmp_path / "queued_new") as loop:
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
            await asyncio.wait_for(entered.wait(), timeout=15)
            await loop.bus.publish_inbound(InboundMessage(
                channel="websocket", sender_id="client", chat_id="queued-new", content="hello",
            ))
            async with asyncio.timeout(15):
                while loop._pending_queues[key].empty():
                    await asyncio.sleep(0.01)
            release.set()
            replies = []
            async with asyncio.timeout(15):
                while len(replies) < 2:
                    reply = await loop.bus.consume_outbound()
                    if reply.event is None or (
                        isinstance(reply.event, CommandResultEvent) and reply.event.command == "/new"
                    ):
                        replies.append(message_text(reply))
            assert replies == ["New session started.", "fresh reply"]
            session = await loop.sessions.state.read(key)
            assert any(str(message.get("content", "")).startswith("hello") for message in session.messages)
        finally:
            release.set()
            loop.stop()
            await asyncio.wait_for(worker, timeout=15)

    # /new during an active turn stops it and resets the session.
    async with _open_loop(tmp_path / "busy_new") as loop:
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
            await asyncio.wait_for(started.wait(), timeout=15)
            await loop.bus.publish_inbound(InboundMessage(
                channel="websocket", sender_id="client", chat_id="busy-new", content="/new",
            ))
            async with asyncio.timeout(15):
                while True:
                    reply = await loop.bus.consume_outbound()
                    if isinstance(reply.event, CommandResultEvent) and reply.event.command == "/new":
                        break
            assert cancelled.is_set()
            assert (await loop.sessions.state.read(key)).messages == []
        finally:
            loop.stop()
            await asyncio.wait_for(worker, timeout=15)


async def test_followup_workspace_authority_and_rejected_input_isolation(tmp_path, monkeypatch):
    # Followups keep their workspace authority across same, restricted, and other-project scopes.
    for followup_scope in ("same", "restricted", "other-project"):
        case_dir = tmp_path / f"scope_{followup_scope}"
        async with _open_loop(case_dir) as loop:
            project = case_dir / "other-project"
            project.mkdir()
            initial_scope = {"project_path": str(case_dir), "access_mode": "full"}
            next_scope = {
                "project_path": str(project if followup_scope == "other-project" else case_dir),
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
                    async with asyncio.timeout(15):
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
                async with asyncio.timeout(15):
                    while not observed or "websocket:initial" in loop._pending_queues:
                        await asyncio.sleep(0.01)
                assert observed == [initial_scope, next_scope], followup_scope
                assert loop.runner.run.await_count == (1 if followup_scope == "same" else 2), followup_scope
            finally:
                loop.stop()
                await asyncio.wait_for(worker, timeout=15)

    # Rejected inputs (stop, followup, replaced-followup, idle) do not stall other sessions.
    for rejection in ("stop", "followup", "replaced-followup", "idle"):
        case_dir = tmp_path / f"reject_{rejection}"
        with monkeypatch.context() as mp:
            async with _open_loop(case_dir) as loop:
                state = loop.sessions.state
                session = await state.get("websocket:busy")
                model_started, release_model = asyncio.Event(), asyncio.Event()
                readers_started, release_readers = threading.Event(), threading.Event()
                idle_checked = asyncio.Event()
                active_turn = rejection in {"followup", "replaced-followup"}
                readers = []

                async def chat_reject(**kwargs):
                    if active_turn and not model_started.is_set():
                        model_started.set()
                        await release_model.wait()
                    return LLMResponse(content="still responsive")

                async def reply(chat_id):
                    async with asyncio.timeout(15):
                        while True:
                            message = await loop.bus.consume_outbound()
                            if message.chat_id == chat_id and (
                                message.event is None or isinstance(message.event, TurnFailureNotice)
                            ):
                                return message

                original_list = loop.sessions._store.list_metadata

                def blocked_list(**filters):
                    readers_started.set()
                    assert release_readers.wait(5)
                    return original_list(**filters)

                loop.provider.chat_stream_with_retry = chat_reject
                if rejection == "idle":
                    loop.settings_store.update(session_ttl_minutes=15)
                    original_check = loop.auto_compact.check_expired

                    async def observed_check(*args, **kwargs):
                        try:
                            await original_check(*args, **kwargs)
                        finally:
                            idle_checked.set()

                    mp.setattr(loop.auto_compact, "check_expired", observed_check)
                    loop._next_idle_compact_check_at = 0
                run_task = asyncio.create_task(loop.run())
                try:
                    if active_turn:
                        await loop.bus.publish_inbound(InboundMessage(
                            channel="websocket", sender_id="u", chat_id="busy", content="first",
                            metadata={"webui": True}, session_generation=session.generation,
                        ))
                        await asyncio.wait_for(model_started.wait(), timeout=15)
                    if rejection == "replaced-followup":
                        await state.reset(session.key)
                    else:
                        mp.setattr(loop.sessions._store, "list_metadata", blocked_list)
                        readers = [asyncio.create_task(state.list_metadata()) for _ in range(64)]
                        assert await asyncio.to_thread(readers_started.wait, 2)

                    if rejection == "idle":
                        await asyncio.wait_for(idle_checked.wait(), timeout=15)
                    else:
                        rejected = InboundMessage(
                            channel="telegram" if rejection == "stop" else "websocket",
                            sender_id="u", chat_id="busy",
                            content="/stop" if rejection == "stop" else "rejected follow-up",
                            metadata={"webui": True}, session_generation=session.generation,
                        )
                        await loop.bus.publish_inbound(rejected)
                        notice = await reply("busy")
                        assert (notice.event, notice.content) == (TurnFailureNotice("internal"), ""), rejection
                    assert not run_task.done()

                    release_readers.set()
                    await asyncio.gather(*readers)
                    await loop.bus.publish_inbound(InboundMessage(
                        channel="telegram", sender_id="u", chat_id="other", content="hello",
                    ))
                    assert (await reply("other")).content == "still responsive", rejection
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


async def test_automation_deferral_pending_tracking_and_notice_failure(tmp_path):
    # Cron failure still completes even when its failure notice cannot be queued.
    async with _open_loop(tmp_path / "notice_fail") as loop:
        msg = _automation_message("cron", "unavailable")
        msg.channel = "telegram"
        loop.provider.chat_stream_with_retry = AsyncMock(side_effect=RuntimeError("turn failed"))

        def reject_notice(outbound):
            if isinstance(outbound.event, TurnFailureNotice):
                raise RuntimeError("outbox full")
            return outbound

        loop.bus.prepare_outbound = reject_notice
        with pytest.raises(AutomationTurnError, match="turn failed"):
            await asyncio.wait_for(loop.submit_automation_turn(msg), timeout=15)

    # Automation turns are deferred while the session inbox is active.
    for kind in ("cron", "local_trigger"):
        async with _open_loop(tmp_path / f"defer_{kind}") as loop:
            key = "websocket:test"
            pending = SessionInbox()
            loop._pending_queues.install(key, pending)
            msg = _automation_message(kind, "deferred")
            run_task = asyncio.create_task(loop.run())
            try:
                await loop.bus.publish_inbound(msg)
                async with asyncio.timeout(15):
                    while not pending.deferred:
                        await asyncio.sleep(0)
                assert pending.empty()
                assert loop._active_tasks == {}
                assert pending.deferred == (msg,)
                assert loop.pending_automations_for_session(key) == {(kind, "deferred")}

                loop._process_message = AsyncMock(return_value=None)
                await loop._run_session_queue(key, pending)
                assert loop._process_message.await_args.args[0] is msg
                assert not pending.deferred
                assert loop.pending_automations_for_session(key) == set()
            finally:
                loop.stop()
                if not run_task.done():
                    run_task.cancel()
                await asyncio.gather(run_task, return_exceptions=True)

    # An off-thread listing combines submitted and direct bus turns for just one session.
    async with _open_loop(tmp_path / "pending") as loop:
        coordinator = loop._automation_turns
        coordinator._enqueue = AsyncMock()
        msg = _automation_message("cron", "shared")
        other = _automation_message("cron", "other")
        other.chat_id = "other"
        inbox = SessionInbox()
        loop._pending_queues.install(msg.session_key, inbox)
        inbox.defer(_automation_message("local_trigger", "shared"))
        tasks = [asyncio.create_task(loop.submit_automation_turn(m)) for m in (msg, other)]
        try:
            await asyncio.sleep(0)
            pending = loop.pending_automations_for_session
            assert await asyncio.to_thread(pending, msg.session_key) == {
                ("cron", "shared"), ("local_trigger", "shared"),
            }
            assert pending(other.session_key) == {("cron", "other")}

            response = OutboundMessage(channel="websocket", chat_id="test", content="done")
            coordinator.complete(msg, response=response)
            assert await asyncio.wait_for(tasks[0], timeout=1) is response
            assert pending(msg.session_key) == {("local_trigger", "shared")}
            assert pending(other.session_key) == {("cron", "other")}
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


async def test_automation_independent_completion_and_cancelled_session_waiters(tmp_path):
    # Automation turns complete independently across kind, failure, and bus-running combinations.
    cases = [
        ("cron", False, False),
        ("cron", True, True),
        ("local_trigger", False, True),
        ("local_trigger", True, False),
    ]
    for i, (first_kind, second_fails, bus_running) in enumerate(cases):
        async with _open_loop(tmp_path / f"indep_{i}") as loop:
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
            pending = loop.pending_automations_for_session
            key = first_msg.session_key
            tasks = []
            if bus_running:
                tasks.append(asyncio.create_task(loop.run()))
                await asyncio.sleep(0)
            first = asyncio.create_task(loop.submit_automation_turn(first_msg))
            tasks.append(first)
            try:
                await asyncio.wait_for(started.wait(), timeout=15)
                second = asyncio.create_task(loop.submit_automation_turn(second_msg))
                tasks.append(second)
                await asyncio.sleep(0)
                assert pending(key) == {(first_kind, "first"), (second_kind, "second")}
                duplicate = _automation_message(first_kind, "another definition", turn_id="shared")
                with pytest.raises(RuntimeError, match="already pending"):
                    await asyncio.wait_for(loop.submit_automation_turn(duplicate), timeout=15)
                release.set()
                first_response = await asyncio.wait_for(first, timeout=15)
                assert first_response.content == "first response"
                assert pending(key) == {(second_kind, "second")}
                assert not second.done()
                release_second.set()
                if second_fails:
                    with pytest.raises(AutomationTurnError, match="second task failed"):
                        await asyncio.wait_for(second, timeout=15)
                else:
                    second_response = await asyncio.wait_for(second, timeout=15)
                    assert second_response.content == "second response"
                assert senders == [first_kind, second_kind]
                assert pending(key) == set()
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

    # Cancelled session worker completes queued automation waiters with CancellationError.
    async with _open_loop(tmp_path / "cancelled_waiters") as loop:
        started = asyncio.Event()

        async def chat_block(**kwargs):
            started.set()
            await asyncio.Event().wait()

        loop.provider.chat_stream_with_retry = chat_block
        worker = asyncio.create_task(run_session(loop, InboundMessage(
            channel="websocket", sender_id="u", chat_id="test", content="user request",
        )))
        tasks = [worker]
        try:
            await asyncio.wait_for(started.wait(), timeout=15)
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
                    await asyncio.wait_for(task, timeout=15)
            assert "websocket:test" not in loop._pending_queues
            assert loop.pending_automations_for_session("websocket:test") == set()
            session = loop.sessions.get_or_create("websocket:test")
            assert PENDING_FOLLOWUPS_KEY not in session.metadata
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


async def test_followup_journal_cancellation_and_shutdown_recovery(tmp_path, monkeypatch):
    # Stopped followups are not recovered on restart, while shutdown preserves them.
    for shutdown in (True, False):
        for followup_still_queued in (True, False):
            case_dir = tmp_path / f"journal_{shutdown}_{followup_still_queued}"
            with monkeypatch.context() as mp:
                async with _open_loop(case_dir) as loop:
                    started = asyncio.Event()

                    async def hold_turn(_msg, **_kwargs):
                        started.set()
                        await asyncio.Event().wait()

                    # Only the inbox owner must be busy. Keep the real journal, cancellation and
                    # restart scan without making this test depend on prompt or provider startup.
                    mp.setattr(loop, "_process_message", hold_turn)
                    key = "websocket:test"
                    await loop._enqueue_session_message(InboundMessage(
                        channel="websocket", sender_id="u", chat_id="test", content="first",
                        metadata={"webui": True},
                    ))
                    await asyncio.wait_for(started.wait(), timeout=30)
                    await loop._enqueue_session_message(InboundMessage(
                        channel="websocket", sender_id="u", chat_id="test", content="cancel me",
                        metadata={"webui": True},
                    ))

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
                        restarted = SessionManager(case_dir)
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

    # Cancellation preserves followups accepted after cancellation started.
    async with _open_loop(tmp_path / "post_cancel_followup") as loop:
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
            await asyncio.wait_for(cancelling.wait(), timeout=15)
            await journal("new followup")
        finally:
            release.set()
            await stop

        loop.sessions.invalidate(key)
        assert [message.content for message in pending_followups(
            loop.sessions.get_or_create(key)
        )] == ["new followup"]


async def test_stop_and_queue_cancellation_handoff_do_not_strand_automation(tmp_path, monkeypatch):
    # /stop cleanup does not strand automation submitted during exec launch cleanup.
    for kind in ("cron", "local_trigger"):
        with monkeypatch.context() as mp:
            async with _open_loop(tmp_path / f"stop_cleanup_{kind}") as loop:
                handoff_started = _install_handoff_stub(loop, mp)
                cleaning_exec = asyncio.Event()
                cancel_launches = loop._exec_session_manager._cancel_launches

                async def observe_launch_cleanup(launches):
                    # Wake the submitter from the real exec cleanup without adding a
                    # suspension that could hide the late queue removal this test catches.
                    cleaning_exec.set()
                    return await cancel_launches(launches)

                mp.setattr(loop._exec_session_manager, "_cancel_launches", observe_launch_cleanup)
                async with asyncio.timeout(15), asyncio.TaskGroup() as tasks:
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
                    assert result is not None and result.content == "automation finished", kind

    # Automation arriving during queue cancellation notification is not stranded.
    with monkeypatch.context() as mp:
        async with _open_loop(tmp_path / "queue_cancel_handoff") as loop:
            handoff_started = _install_handoff_stub(loop, mp)
            notifying = asyncio.Event()
            release_notification = asyncio.Event()

            async def observe_completion(event):
                if event.context.metadata.get("message_id") == "queued-compact":
                    notifying.set()
                    await release_notification.wait()

            loop.bus.subscribe(observe_completion, TurnCompleted)
            async with asyncio.timeout(15), asyncio.TaskGroup() as tasks:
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
                    while ("cron", msg.content) not in loop.pending_automations_for_session(msg.session_key):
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

    # Replacement automation on the same session waits for resource cleanup while other sessions proceed.
    with monkeypatch.context() as mp:
        async with _open_loop(tmp_path / "replacement_cleanup") as loop:
            started = asyncio.Event()
            cleaning = asyncio.Event()
            release = asyncio.Event()
            cleanup_at_dispatch = []
            dispatch_one = loop._dispatch_one
            terminate_by_owner = loop._exec_session_manager.terminate_by_owner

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
                return await terminate_by_owner(key)

            loop.provider.chat_stream_with_retry = chat
            mp.setattr(loop, "_dispatch_one", observe_dispatch)
            mp.setattr(loop._exec_session_manager, "terminate_by_owner", blocked_cleanup)
            dispatcher = asyncio.create_task(loop.run())
            submitted = None
            try:
                async with asyncio.timeout(15):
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
                await stop_loop(loop, dispatcher, timeout=15)


async def test_shutdown_coordination_and_pre_execution_automation_cancellation(tmp_path, monkeypatch):
    # Shutdown rejects automation before starting cleanup across sessions.
    async with _open_loop(tmp_path / "shutdown_reject") as loop:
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
        await asyncio.wait_for(started.wait(), timeout=15)
        close = asyncio.create_task(loop.aclose())
        try:
            await asyncio.wait_for(cleaning.wait(), timeout=15)
            # The snapshot contains another session; both same-key and cross-session
            # submitters must see the closed runtime, not just its active inboxes.
            with pytest.raises(RuntimeError, match="Session execution is closing"):
                await asyncio.wait_for(loop.submit_automation_turn(
                    _automation_message("local_trigger", "during shutdown"),
                ), timeout=15)
        finally:
            release.set()
            await asyncio.wait_for(close, timeout=15)

    # Shutdown waits for a worker already cancelling from /stop before closing shared resources.
    with monkeypatch.context() as mp:
        async with _open_loop(tmp_path / "shutdown_wait_worker") as loop:
            started = asyncio.Event()
            cancelling = asyncio.Event()
            release = asyncio.Event()
            closing_resources = asyncio.Event()
            close_exec_sessions = loop._exec_session_manager.close_all

            async def chat_cancel(**_kwargs):
                started.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelling.set()
                    await release.wait()

            async def observe_close():
                closing_resources.set()
                await close_exec_sessions()

            loop.provider.chat_stream_with_retry = chat_cancel
            mp.setattr(loop._exec_session_manager, "close_all", observe_close)
            dispatcher = asyncio.create_task(loop.run())
            close = None
            try:
                async with asyncio.timeout(15):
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
                    await asyncio.wait_for(close, timeout=15)
                await stop_loop(loop, dispatcher, timeout=15)
            assert closing_resources.is_set()

    # Shutdown joins in-progress control cleanup even when no worker task remains.
    with monkeypatch.context() as mp:
        async with _open_loop(tmp_path / "shutdown_join_control") as loop:
            cleaning = asyncio.Event()
            release = asyncio.Event()
            closing_resources = asyncio.Event()
            seen_released = []
            terminate_by_owner = loop._exec_session_manager.terminate_by_owner
            close_exec_sessions = loop._exec_session_manager.close_all

            async def blocked_cleanup(key):
                cleaning.set()
                await release.wait()
                return await terminate_by_owner(key)

            async def observe_close_ctrl():
                seen_released.append(release.is_set())
                closing_resources.set()
                await close_exec_sessions()

            mp.setattr(loop._exec_session_manager, "terminate_by_owner", blocked_cleanup)
            mp.setattr(loop._exec_session_manager, "close_all", observe_close_ctrl)
            dispatcher = asyncio.create_task(loop.run())
            close = None
            try:
                async with asyncio.timeout(15):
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
                    await asyncio.wait_for(close, timeout=15)
                await stop_loop(loop, dispatcher, timeout=15)
            assert seen_released and all(seen_released)

    # Cancel before worker runs completes queued automation with CancelledError.
    for action in ("stop", "close"):
        async with _open_loop(tmp_path / f"cancel_before_worker_{action}") as loop:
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
                    await asyncio.wait_for(submit, timeout=15)
                loop.provider.chat_stream_with_retry.assert_not_awaited()
                assert "websocket:test" not in loop._pending_queues
                assert loop.pending_automations_for_session("websocket:test") == set()
            finally:
                if not submit.done():
                    submit.cancel()
                await asyncio.gather(submit, return_exceptions=True)

    # Cancel before execution (waiting on session lock or capacity) completes automation.
    pre_exec_cases = [
        ("cron", "stop", "session_lock"),
        ("cron", "close", "capacity"),
        ("local_trigger", "stop", "capacity"),
        ("local_trigger", "close", "session_lock"),
    ]
    for i, (kind, action, waiting_for) in enumerate(pre_exec_cases):
        async with _open_loop(tmp_path / f"cancel_before_exec_{i}") as loop:
            key = "websocket:test"
            if waiting_for == "capacity":
                blocker = loop._concurrency_gate = asyncio.Semaphore(1)
            else:
                blocker = loop._get_session_lock(key)
            await blocker.acquire()
            loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="unused"))
            submitted = asyncio.create_task(loop.submit_automation_turn(_automation_message(kind, "waiting")))
            try:
                async with asyncio.timeout(15):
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


async def test_session_worker_sharing_and_turn_scoped_cron_restriction(tmp_path):
    # All ingress sources share a single session worker whether the bus loop is running or not.
    for bus_running in (False, True):
        async with _open_loop(tmp_path / f"ingress_{bus_running}") as loop:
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
                    await loop._enqueue_session_message(first)
                await asyncio.wait_for(started.wait(), timeout=15)
                cron = asyncio.create_task(loop.submit_automation_turn(_automation_message("cron", "cron")))
                trigger = asyncio.create_task(loop.submit_automation_turn(
                    _automation_message("local_trigger", "trigger"),
                ))
                tasks.extend([cron, trigger])
                await asyncio.sleep(0)
                second = InboundMessage(channel="websocket", sender_id="u", chat_id="test", content="second")
                if bus_running:
                    await loop.bus.publish_inbound(second)
                    async with asyncio.timeout(15):
                        while loop._pending_queues[key].empty():
                            await asyncio.sleep(0)
                else:
                    await loop._enqueue_session_message(second)
                compact = InboundMessage(channel="websocket", sender_id="u", chat_id="test", content="/compact")
                await loop._dispatch_command_inline(compact, compact.content, loop.commands.dispatch)
                assert len(loop._active_tasks[key]) == 1
                release.set()
                results = await asyncio.wait_for(asyncio.gather(cron, trigger), timeout=15)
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

    # Cron job scheduling restriction applies only during cron turns on the shared session worker.
    for start_with_cron in (False, True):
        case_dir = tmp_path / f"cron_restrict_{start_with_cron}"
        async with _open_loop(case_dir) as loop:
            cron = CronService(case_dir / "jobs.json")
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
                await asyncio.wait_for(started.wait(), timeout=15)
                if not start_with_cron:
                    tasks.append(asyncio.create_task(loop.submit_automation_turn(
                        _automation_message("cron", "cron"),
                    )))
                tasks.append(asyncio.create_task(loop.submit_automation_turn(
                    _automation_message("local_trigger", "trigger"),
                )))
                await asyncio.sleep(0)
                release.set()
                await asyncio.wait_for(asyncio.gather(*tasks), timeout=15)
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


async def test_active_goal_followup_priority_origin_tracking_and_obsolete_generation_stop(tmp_path):
    # Active goal prioritizes real user followup before internal continuation prompt.
    for complete_on_followup in (False, True):
        async with _open_loop(tmp_path / f"goal_priority_{complete_on_followup}") as loop:
            loop.settings_store.update(max_tool_iterations=1)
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
                    async with asyncio.timeout(15):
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
                async with asyncio.timeout(15):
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
                    row for row in loop.sessions.get_or_create("cli:test").messages
                    if not is_hidden_history_message(row)
                ])
                assert [message["content"] for message in history if message["role"] == "user"] == [
                    "Start the goal", "Inspect file B first",
                ]
            finally:
                await stop_loop(loop, run_task, timeout=10)

    # Active goal keeps its request origin until a queued independent command runs.
    async with _open_loop(tmp_path / "goal_origin") as loop:
        loop.settings_store.update(max_tool_iterations=1)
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

        async def chat_origin(**kwargs):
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
                async with asyncio.timeout(15):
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

        loop.provider.chat_stream_with_retry = chat_origin
        worker = asyncio.create_task(loop.run())
        try:
            await loop.bus.publish_inbound(InboundMessage(
                channel="feishu", sender_id="user", chat_id="chat-a", content="Start the goal",
                metadata={"message_id": "message-a"},
            ))
            async with asyncio.timeout(15):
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
            await stop_loop(loop, worker, timeout=15)

    # Stopping an active turn does not restore an obsolete reset or deleted generation.
    for operation in ("reset", "delete"):
        async with _open_loop(tmp_path / f"obsolete_{operation}") as loop:
            key = "websocket:stop-old-generation"
            session = loop.sessions.get_or_create(key)
            session.metadata[GOAL_STATE_KEY] = {"status": "active", "objective": "Old goal"}
            loop.sessions.save(session)
            waiting = asyncio.Event()
            release = asyncio.Event()
            calls = 0

            async def chat_obsolete(**_kwargs):
                nonlocal calls
                calls += 1
                if calls == 1:
                    waiting.set()
                    await release.wait()
                return LLMResponse(content="New turn handled.", finish_reason="content_filter")

            loop.provider.chat_stream_with_retry = chat_obsolete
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
                async with asyncio.timeout(15):
                    while calls < 2 or key in loop._pending_queues:
                        await asyncio.sleep(0)
                current = await loop.sessions.state.read_header(key)
                assert current is not None and current.generation != session.generation
                assert GOAL_STATE_KEY not in current.metadata
            finally:
                release.set()
                await stop_loop(loop, worker, timeout=15)


async def test_automation_settles_on_session_conflict_early_exit_and_dispatch_errors(
    tmp_path, monkeypatch,
):
    # 1. Mid-turn session delete or reset triggers SessionConflictError without hanging submitters.
    for kind, operation in (("cron", "delete"), ("local_trigger", "reset")):
        async with _open_loop(tmp_path / f"conflict_{kind}_{operation}") as loop:
            key = "websocket:test"
            await loop.sessions.state.get(key)
            started, release = asyncio.Event(), asyncio.Event()

            async def chat_conflict(**_kwargs):
                started.set()
                await release.wait()
                return LLMResponse(content="stale automation reply")

            loop.provider.chat_stream_with_retry = chat_conflict
            task = asyncio.create_task(loop.submit_automation_turn(_automation_message(kind, "conflict")))
            try:
                await asyncio.wait_for(started.wait(), timeout=5)
                if operation == "delete":
                    assert await loop.sessions.state.delete(key)
                else:
                    await loop.sessions.state.reset(key)
                release.set()
                with pytest.raises(AutomationTurnError) as exc_info:
                    await asyncio.wait_for(task, timeout=5)
                assert isinstance(exc_info.value.__cause__, SessionConflictError)
                assert key not in loop._pending_queues
                assert loop.pending_automations_for_session(key) == set()
                notices = []
                while not loop.bus.outbound.empty():
                    outbound = loop.bus.outbound.get_nowait()
                    if isinstance(outbound.event, TurnFailureNotice):
                        notices.append(outbound)
                assert notices == []
            finally:
                release.set()
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    # 2. Stale session_generation settles before execution instead of stranding submitters.
    async with _open_loop(tmp_path / "stale_generation") as loop:
        key = "websocket:test"
        session = await loop.sessions.state.get(key)
        stale_generation = session.generation
        await loop.sessions.state.reset(key)
        loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="unused"))
        msg = _automation_message("cron", "stale-gen")
        msg.session_generation = stale_generation
        with pytest.raises(AutomationTurnError, match="session generation"):
            await asyncio.wait_for(loop.submit_automation_turn(msg), timeout=5)
        loop.provider.chat_stream_with_retry.assert_not_awaited()
        assert loop.pending_automations_for_session(key) == set()

    # 3. Recovery admission rejection settles instead of returning silently.
    async with _open_loop(tmp_path / "recovery_rejected") as loop:
        key = "websocket:test"
        loop._recovery_admission = RecoveryCoordinator(loop.sessions, loop.bus)
        loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="unused"))
        msg = _automation_message("local_trigger", "stale-recovery")
        msg.metadata[RECOVERY_INBOUND_METADATA_KEY] = "stale-recovery-id"
        with pytest.raises(AutomationTurnError, match="recovery admission"):
            await asyncio.wait_for(loop.submit_automation_turn(msg), timeout=5)
        loop.provider.chat_stream_with_retry.assert_not_awaited()
        assert loop.pending_automations_for_session(key) == set()

    # 4. Exceptions escaping _dispatch_one settle the turn and keep the session worker moving.
    with monkeypatch.context() as mp:
        async with _open_loop(tmp_path / "dispatch_escape") as loop:
            key = "websocket:test"
            original_dispatch = loop._dispatch_one

            async def failing_first_dispatch(msg, pending):
                if msg.content == "boom":
                    raise RuntimeError("dispatch boundary failed")
                await original_dispatch(msg, pending)

            mp.setattr(loop, "_dispatch_one", failing_first_dispatch)
            loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="recovered"))
            with pytest.raises(AutomationTurnError, match="dispatch boundary failed"):
                await asyncio.wait_for(
                    loop.submit_automation_turn(_automation_message("cron", "boom")),
                    timeout=5,
                )
            following = await asyncio.wait_for(
                loop.submit_automation_turn(_automation_message("cron", "after-boom")),
                timeout=5,
            )
            assert following is not None and following.content == "recovered"
            assert loop.pending_automations_for_session(key) == set()

    # 5. Secondary read_header failure during SessionConflictError handling preserves primary conflict.
    with monkeypatch.context() as mp:
        async with _open_loop(tmp_path / "conflict_read_header_fail") as loop:
            key = "websocket:test"
            await loop.sessions.state.get(key)
            started, release = asyncio.Event(), asyncio.Event()

            async def chat_conflict_err(**_kwargs):
                started.set()
                await release.wait()
                return LLMResponse(content="stale")

            loop.provider.chat_stream_with_retry = chat_conflict_err
            task = asyncio.create_task(loop.submit_automation_turn(_automation_message("cron", "conflict-io")))
            try:
                await asyncio.wait_for(started.wait(), timeout=5)
                assert await loop.sessions.state.delete(key)
                mp.setattr(
                    loop.sessions.state,
                    "read_header",
                    AsyncMock(side_effect=RuntimeError("header storage unavailable")),
                )
                release.set()
                with pytest.raises(AutomationTurnError) as exc_info:
                    await asyncio.wait_for(task, timeout=5)
                assert isinstance(exc_info.value.__cause__, SessionConflictError)
                assert loop.pending_automations_for_session(key) == set()
            finally:
                release.set()
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)
