import asyncio
import threading
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop, run_session, stop_loop, visible_message
from nanobot.agent.subagent import SubagentControlError
from nanobot.agent.tools.context import current_request_context
from nanobot.agent.tools.cron import CronTool
from nanobot.bus.delivery import DELIVERY_RUN_META
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import CommandResultEvent, TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnCompleted
from nanobot.command.results import message_text
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.cron.service import CronService
from nanobot.goal.assembly import install_goal
from nanobot.providers.base import GenerationSettings, LLMResponse, LLMUsage, ToolCallRequest
from nanobot.providers.factory import build_provider_snapshot
from nanobot.runtime_context import public_history_messages
from nanobot.security.workspace_access import current_workspace_scope
from nanobot.session.goal_state import GOAL_STATE_KEY
from nanobot.session.history_visibility import is_hidden_history_message
from nanobot.session.manager import SessionManager
from nanobot.session.model_selection import SessionModelPreset
from nanobot.session.recovery import (
    PENDING_FOLLOWUPS_KEY,
    RECOVERY_INBOUND_METADATA_KEY,
    REQUEST_ORIGIN_METADATA_KEY,
    pending_followups,
)
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.webui.recovery import RecoveryCoordinator


@asynccontextmanager
async def _open_loop(workspace, **kwargs):
    workspace.mkdir(parents=True, exist_ok=True)
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = False
    provider.estimate_prompt_tokens.return_value = (100, "test")
    agent = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=workspace, model="test-model",
        builtin_assembly=install_goal, **kwargs,
    )
    agent.tools.get_definitions = MagicMock(return_value=[])
    try:
        yield agent
    finally:
        await agent.aclose()


def _install_handoff_stub(loop, mp):
    started = asyncio.Event()

    async def process_message(msg, **_kwargs):
        if msg.content == "original turn":
            started.set()
            await asyncio.Event().wait()
        return OutboundMessage(channel=msg.channel, chat_id=msg.chat_id, content=msg.content)

    mp.setattr(loop.sessions.state, "read", AsyncMock(return_value=None))
    mp.setattr(loop, "_process_message", process_message)
    return started


def _message(content: str, *, chat_id: str = "test") -> InboundMessage:
    return InboundMessage(channel="websocket", sender_id="user", chat_id=chat_id, content=content)


async def _next_reply(loop):
    while True:
        reply = await loop.bus.consume_outbound()
        if reply.event is None or isinstance(reply.event, (CommandResultEvent, TurnFailureNotice)):
            return reply


async def test_new_command_resets_idle_queued_and_active_sessions(tmp_path):
    async with _open_loop(tmp_path / "idle_new") as loop:
        key = "websocket:new-test"
        session = loop.sessions.get_or_create(key)
        session.add_message("user", "old message")
        session.last_archived = len(session.messages)
        loop.sessions.save(session)
        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="fresh reply"))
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
            await stop_loop(loop, worker, timeout=15)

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
        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="fresh reply"))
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
                    await asyncio.sleep(0)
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
            await stop_loop(loop, worker, timeout=15)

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

        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat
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
            await stop_loop(loop, worker, timeout=15)


async def test_followup_workspace_authority_and_rejected_input_isolation(tmp_path, monkeypatch):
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

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat
            loop.runner.run = AsyncMock(wraps=loop.runner.run)
            worker = asyncio.create_task(loop.run())
            try:
                await loop.bus.publish_inbound(InboundMessage(
                    channel="websocket", sender_id="owner", chat_id="initial", content="first",
                    metadata={"workspace_scope": initial_scope},
                ))
                async with asyncio.timeout(15):
                    while not observed or "websocket:initial" in loop._pending_queues:
                        await asyncio.sleep(0)
                assert observed == [initial_scope, next_scope], followup_scope
                assert loop.runner.run.await_count == (1 if followup_scope == "same" else 2), followup_scope
            finally:
                await stop_loop(loop, worker, timeout=15)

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

                loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat_reject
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


@pytest.mark.parametrize("status_chat", ["idle", "busy"])
async def test_status_failure_preserves_other_work(tmp_path, status_chat):
    config = Config()
    config.model_presets["broken"] = ModelPresetConfig(provider="openai", model="gpt-4.1")
    async with _open_loop(
        tmp_path, model_presets=config.model_presets,
        preset_snapshot_loader=lambda name: build_provider_snapshot(config, preset_name=name),
    ) as loop:
        started, release = asyncio.Event(), asyncio.Event()
        completions = []
        loop.bus.subscribe(completions.append, TurnCompleted)

        async def chat(**kwargs):
            if not started.is_set():
                started.set()
                await release.wait()
            return LLMResponse(content="still responsive")

        provider = loop.runtime_resolver.runtime.provider
        provider.chat_stream_with_retry = chat
        worker = asyncio.create_task(loop.run())
        try:
            async with asyncio.timeout(3):
                await loop.bus.publish_inbound(InboundMessage("telegram", "u", "busy", "first"))
                await started.wait()
                # A previously selected preset can lose its credentials during a turn.
                await loop.sessions.state.update_metadata(
                    f"telegram:{status_chat}", SessionModelPreset("broken").metadata_update(),
                    create_if_missing=True,
                )
                await loop.bus.publish_inbound(InboundMessage(
                    "telegram", "u", status_chat, "/status",
                    metadata={"message_id": "status-request", "thread_id": "status-thread"},
                ))
                failed = await _next_reply(loop)
                assert failed.chat_id == status_chat
                assert (failed.event, failed.content) == (TurnFailureNotice("internal"), "")
                assert failed.metadata["message_id"] == "status-request"
                assert failed.metadata["thread_id"] == "status-thread"

                # The error reply is queued before its completion event. Wait for the next dispatch.
                await loop.bus.publish_inbound(InboundMessage("telegram", "u", "other", "hello"))
                other = await _next_reply(loop)
                assert (other.chat_id, other.content) == ("other", "still responsive")
                outcomes = [event.outcome for event in completions if event.context.chat_id == status_chat]
                assert outcomes == (["failed"] if status_chat == "idle" else [])
                provider.aclose.assert_not_awaited()
                release.set()
                busy = await _next_reply(loop)
                assert (busy.chat_id, busy.content) == ("busy", "still responsive")
        finally:
            release.set()
            await stop_loop(loop, worker, timeout=3)


async def test_shutdown_cancellation_propagates_during_status(tmp_path, monkeypatch):
    async with _open_loop(tmp_path) as loop:
        resolving = asyncio.Event()

        async def blocked_runtime(session):
            resolving.set()
            await asyncio.Event().wait()

        monkeypatch.setattr(loop, "runtime_for_session", blocked_runtime)
        worker = asyncio.create_task(loop.run())
        try:
            await loop.bus.publish_inbound(InboundMessage("telegram", "u", "status", "/status"))
            await asyncio.wait_for(resolving.wait(), timeout=3)
            worker.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(worker, timeout=3)
            loop.runtime_resolver.runtime.provider.aclose.assert_awaited_once()
            assert loop.bus.outbound_size == 0
        finally:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)


async def test_session_worker_continues_after_failure_notice_rejected(tmp_path):
    async with _open_loop(tmp_path) as loop:
        msg = InboundMessage("telegram", "user", "test", "unavailable")
        started, release = asyncio.Event(), asyncio.Event()
        failure = RuntimeError("turn failed")
        rejected = []

        async def chat(**kwargs):
            if not started.is_set():
                started.set()
                await release.wait()
                raise failure
            return LLMResponse(content="recovered")

        def reject_notice(outbound):
            if isinstance(outbound.event, TurnFailureNotice):
                rejected.append(outbound.event)
                raise RuntimeError("outbox full")
            return outbound

        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat
        loop.bus.prepare_outbound = reject_notice
        loop.subagents.complete_turn = MagicMock(wraps=loop.subagents.complete_turn)
        async with asyncio.timeout(15):
            await loop._enqueue_session_message(msg)
            await started.wait()
            await loop._enqueue_session_message(InboundMessage("telegram", "user", "test", "try again"))
            release.set()
            await asyncio.gather(*loop._active_tasks[msg.session_key])
            assert rejected == [TurnFailureNotice("internal")]
            assert loop.subagents.complete_turn.call_args_list[0].kwargs["error"] is failure
            assert (await _next_reply(loop)).content == "recovered"
            assert msg.session_key not in loop._pending_queues


async def test_cancelled_session_drains_queued_commands(tmp_path):
    async with _open_loop(tmp_path) as loop:
        started = asyncio.Event()
        completed = []
        loop.bus.subscribe(completed.append, TurnCompleted)

        async def chat_block(**kwargs):
            started.set()
            await asyncio.Event().wait()

        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat_block
        worker = asyncio.create_task(run_session(loop, _message("user request")))
        try:
            await asyncio.wait_for(started.wait(), timeout=15)
            for name in ("one", "two"):
                command = _message("/compact")
                command.metadata["message_id"] = name
                await loop._dispatch_inbound(command)
            assert loop._pending_queues["websocket:test"].qsize() == 2
            worker.cancel()
            with pytest.raises(asyncio.CancelledError):
                await worker
            assert [event.context.metadata.get("message_id") for event in completed] == [None, "one", "two"]
            assert "websocket:test" not in loop._pending_queues
            session = loop.sessions.get_or_create("websocket:test")
            assert PENDING_FOLLOWUPS_KEY not in session.metadata
        finally:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)


async def test_followup_journal_cancellation_and_shutdown_recovery(tmp_path, monkeypatch):
    for shutdown in (True, False):
        for followup_still_queued in (True, False):
            case_dir = tmp_path / f"journal_{shutdown}_{followup_still_queued}"
            with monkeypatch.context() as mp:
                async with _open_loop(case_dir) as loop:
                    started = asyncio.Event()

                    async def hold_turn(_msg, **_kwargs):
                        started.set()
                        await asyncio.Event().wait()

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

        loop.sessions.state.forget_transient(key)
        assert [message.content for message in pending_followups(
            loop.sessions.get_or_create(key)
        )] == ["new followup"]


async def test_stop_and_queue_cancellation_handoff_do_not_strand_new_input(tmp_path, monkeypatch):
    with monkeypatch.context() as mp:
        async with _open_loop(tmp_path / "stop_cleanup") as loop:
            handoff_started = _install_handoff_stub(loop, mp)
            cleaning_exec = asyncio.Event()
            cancel_launches = loop._exec_session_manager._cancel_launches

            async def observe_launch_cleanup(launches):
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
                await loop._enqueue_session_message(_message("new work"))
                await stop
                assert (await _next_reply(loop)).event.command == "/stop"
                assert (await _next_reply(loop)).content == "new work"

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
                    await loop._enqueue_session_message(_message("after queue cancellation"))
                finally:
                    release_notification.set()
                await stop
                assert (await _next_reply(loop)).event.command == "/stop"
                assert (await _next_reply(loop)).content == "after queue cancellation"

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
                return LLMResponse(content="finished")

            async def observe_dispatch(msg, pending):
                if msg.content == "same session":
                    cleanup_at_dispatch.append(release.is_set())
                await dispatch_one(msg, pending)

            async def blocked_cleanup(key):
                cleaning.set()
                await release.wait()
                return await terminate_by_owner(key)

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat
            mp.setattr(loop, "_dispatch_one", observe_dispatch)
            mp.setattr(loop._exec_session_manager, "terminate_by_owner", blocked_cleanup)
            dispatcher = asyncio.create_task(loop.run())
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
                    await loop._enqueue_session_message(_message("same session"))
                    await loop._enqueue_session_message(_message("other session", chat_id="other"))
                    other = await _next_reply(loop)
                    assert (other.chat_id, other.content) == ("other", "finished")
                    release.set()
                    assert (await _next_reply(loop)).event.command == "/stop"
                    same = await _next_reply(loop)
                    assert (same.chat_id, same.content) == ("test", "finished")
                assert cleanup_at_dispatch == [True]
            finally:
                release.set()
                await stop_loop(loop, dispatcher, timeout=15)


async def test_shutdown_coordination_and_pre_execution_cancellation(tmp_path, monkeypatch):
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

        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat
        await loop._enqueue_session_message(InboundMessage(
            channel="websocket", sender_id="user", chat_id="already-active", content="original turn",
        ))
        await asyncio.wait_for(started.wait(), timeout=15)
        close = asyncio.create_task(loop.aclose())
        try:
            await asyncio.wait_for(cleaning.wait(), timeout=15)
            with pytest.raises(RuntimeError, match="Session execution is closing"):
                await asyncio.wait_for(loop._enqueue_session_message(_message("during shutdown")), timeout=15)
        finally:
            release.set()
            await asyncio.wait_for(close, timeout=15)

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

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat_cancel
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
                    await asyncio.sleep(0)
                    assert not closing_resources.is_set()
            finally:
                release.set()
                if close is not None:
                    await asyncio.wait_for(close, timeout=15)
                await stop_loop(loop, dispatcher, timeout=15)
            assert closing_resources.is_set()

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

    for action in ("stop", "close"):
        async with _open_loop(tmp_path / f"cancel_before_worker_{action}") as loop:
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="unused"))
            completed = []
            loop.bus.subscribe(completed.append, TurnCompleted)
            msg = _message("/compact")
            await loop._enqueue_session_message(msg)
            assert loop._pending_queues[msg.session_key].qsize() == 1
            if action == "stop":
                await loop._cancel_active_tasks(msg.session_key)
            else:
                await loop.aclose()
            assert [event.context.session_key for event in completed] == [msg.session_key]
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_not_awaited()
            assert msg.session_key not in loop._pending_queues

    pre_exec_cases = [
        ("stop", "session_lock"), ("close", "capacity"),
        ("stop", "capacity"), ("close", "session_lock"),
    ]
    for i, (action, waiting_for) in enumerate(pre_exec_cases):
        async with _open_loop(tmp_path / f"cancel_before_exec_{i}") as loop:
            key = "websocket:test"
            if waiting_for == "capacity":
                blocker = loop._concurrency_gate = asyncio.Semaphore(1)
            else:
                blocker = loop._get_session_lock(key)
            await blocker.acquire()
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="unused"))
            completed = []
            loop.bus.subscribe(completed.append, TurnCompleted)
            try:
                await loop._enqueue_session_message(_message("/compact"))
                async with asyncio.timeout(15):
                    while not loop._pending_queues[key].empty():
                        await asyncio.sleep(0)
                    if action == "stop":
                        await loop._cancel_active_tasks(key)
                    else:
                        await loop.aclose()
                assert [event.context.session_key for event in completed] == [key]
                assert key not in loop._pending_queues
                loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_not_awaited()
            finally:
                blocker.release()


async def test_session_worker_sharing_and_turn_scoped_cron_restriction(tmp_path):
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
                await asyncio.wait_for(asyncio.gather(*loop._active_tasks[key]), timeout=15)
                assert handled == ["first", "second", "/compact"]
                assert len(set(workers)) == 1
                assert loop.bus.inbound_size == 0
                assert key not in loop._pending_queues
            finally:
                release.set()
                for task in tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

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

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat
            report = InboundMessage(
                channel="system", sender_id="subagent", chat_id="websocket:test", content="Report the result",
                session_key_override="websocket:test",
                metadata={"injected_event": "subagent_result", DELIVERY_RUN_META: "run"},
            )
            if start_with_cron:
                first = asyncio.create_task(run_session(loop, report))
            else:
                first = asyncio.create_task(run_session(loop, InboundMessage(
                    channel="websocket", sender_id="u", chat_id="test", content="first",
                )))
            try:
                await asyncio.wait_for(started.wait(), timeout=15)
                if not start_with_cron:
                    await loop._enqueue_session_message(report)
                # A different route forces a new turn on the same session worker.
                await loop._enqueue_session_message(InboundMessage(
                    channel="telegram", sender_id="user", chat_id="test", content="next",
                    session_key_override=report.session_key,
                ))
                release.set()
                await asyncio.wait_for(first, timeout=15)
                assert [result.startswith("Created job") for result in attempts] == (
                    [False, True] if start_with_cron else [True, False, True]
                )
                blocked = attempts[0 if start_with_cron else 1]
                assert blocked == "Error: cannot schedule new jobs from within a cron job execution"
                assert len(set(workers)) == 1
            finally:
                release.set()
                first.cancel()
                await asyncio.gather(first, return_exceptions=True)


async def test_active_goal_followup_priority_origin_tracking_and_obsolete_generation_stop(tmp_path):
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

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat
            loop.runner.run = AsyncMock(wraps=loop.runner.run)
            run_task = asyncio.create_task(loop.run())
            try:
                await loop.bus.publish_inbound(InboundMessage(
                    channel="cli", sender_id="u", chat_id="test", content="Start the goal",
                ))
                async with asyncio.timeout(15):
                    while not requests or "cli:test" in loop._pending_queues:
                        await asyncio.sleep(0)
                assert len(requests) == (2 if complete_on_followup else 3)
                assert visible_message(requests[1][-1])["content"] == "Inspect file B first"
                if not complete_on_followup:
                    assert is_hidden_history_message(requests[2][-1])
                    assert "Please continue working toward the objective" in requests[2][-1]["content"]
                loop.runner.run.assert_awaited_once()
                loop.sessions.state.forget_transient("cli:test")
                history = public_history_messages([
                    row for row in loop.sessions.get_or_create("cli:test").messages
                    if not is_hidden_history_message(row)
                ])
                assert [message["content"] for message in history if message["role"] == "user"] == [
                    "Start the goal", "Inspect file B first",
                ]
            finally:
                await stop_loop(loop, run_task, timeout=10)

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

        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat_origin
        worker = asyncio.create_task(loop.run())
        try:
            await loop.bus.publish_inbound(InboundMessage(
                channel="feishu", sender_id="user", chat_id="chat-a", content="Start the goal",
                metadata={"message_id": "message-a"},
            ))
            async with asyncio.timeout(15):
                while not requests or key in loop._pending_queues:
                    await asyncio.sleep(0)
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

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat_obsolete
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


@pytest.mark.parametrize("operation", ["delete", "reset", "header_failure"])
async def test_session_worker_settles_conflict_without_stale_reply(tmp_path, monkeypatch, operation):
    async with _open_loop(tmp_path) as loop:
        key = "websocket:test"
        await loop.sessions.state.get(key)
        started, release = asyncio.Event(), asyncio.Event()

        async def chat_conflict(**_kwargs):
            started.set()
            await release.wait()
            return LLMResponse(content="stale reply")

        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat_conflict
        loop.subagents.complete_turn = MagicMock(wraps=loop.subagents.complete_turn)
        task = asyncio.create_task(run_session(loop, _message("conflict")))
        try:
            await asyncio.wait_for(started.wait(), timeout=5)
            if operation == "reset":
                await loop.sessions.state.reset(key)
            else:
                assert await loop.sessions.state.delete(key)
            if operation == "header_failure":
                monkeypatch.setattr(
                    loop.sessions.state, "read_header",
                    AsyncMock(side_effect=RuntimeError("header storage unavailable")),
                )
            release.set()
            await asyncio.wait_for(task, timeout=5)
            error = loop.subagents.complete_turn.call_args_list[0].kwargs["error"]
            assert isinstance(error, SessionConflictError)
            assert key not in loop._pending_queues
            while not loop.bus.outbound.empty():
                outbound = loop.bus.outbound.get_nowait()
                assert not isinstance(outbound.event, TurnFailureNotice)
                assert outbound.content != "stale reply"
        finally:
            release.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


@pytest.mark.parametrize("failure", ["session generation", "recovery admission", "dispatch boundary failed"])
async def test_subagent_settles_on_early_exit_and_dispatch_errors(tmp_path, monkeypatch, failure):
    async with _open_loop(tmp_path) as loop:
        key = "websocket:test"
        await loop.sessions.state.get(key)
        loop._recovery_admission = RecoveryCoordinator(loop.sessions, loop.bus)
        original_dispatch = loop._dispatch_one

        async def failing_first_dispatch(msg, pending):
            if msg.content == "boom":
                if failure == "session generation":
                    msg.session_generation = "stale-generation"
                elif failure == "recovery admission":
                    msg.metadata[RECOVERY_INBOUND_METADATA_KEY] = "stale-recovery-id"
                else:
                    raise RuntimeError("dispatch boundary failed")
            await original_dispatch(msg, pending)

        async def run_check(prompt):
            return await loop.subagents.run_scheduled_task(
                prompt, name="check", instructions=prompt, parent_key=key,
                origin=("websocket", "test", {}), run_id=prompt, kind="local_trigger",
            )

        monkeypatch.setattr(loop, "_dispatch_one", failing_first_dispatch)
        chat = AsyncMock(return_value=LLMResponse(content="recovered"))
        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat
        with pytest.raises(SubagentControlError, match=failure):
            await asyncio.wait_for(run_check("boom"), timeout=5)
        chat.assert_not_awaited()
        assert not loop._pending_queues
        assert loop.bus.inbound.empty()
        following = await asyncio.wait_for(run_check("after-boom"), timeout=5)
        assert following.content == "recovered"
        assert (await asyncio.wait_for(loop.bus.consume_inbound(), timeout=5)).session_key == key
