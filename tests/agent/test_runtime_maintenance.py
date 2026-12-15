import asyncio
import inspect
import json
import os
import sys
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import pytest

from nanobot.agent.runner import AgentRunResult
from nanobot.agent.tools.context import current_request_context
from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import TurnFailureNotice
from nanobot.bus.runtime_events import RuntimeModelChanged
from nanobot.command.results import message_text
from nanobot.cron.bound_runner import run_bound_cron_job
from nanobot.cron.service import CronService
from nanobot.cron.types import CronSchedule
from nanobot.execution import processes
from nanobot.providers.base import LLMResponse
from nanobot.runtime_admission import RuntimeBusyError, RuntimeMaintenanceError
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.triggers.local_runner import run_local_trigger_queue
from nanobot.triggers.local_store import LocalTriggerStore
from nanobot.utils.llm_runtime import LLMRuntime


@asynccontextmanager
async def _make_agent(loop_factory):
    loop = loop_factory()
    loop.provider.provider_name = "test"
    loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
    loop.provider.can_resume_conversation_state.return_value = False
    loop.provider.aclose = AsyncMock()
    try:
        yield loop
    finally:
        loop.stop()
        await loop.aclose()


def message(content="hello", *, kind=None):
    metadata = {}
    if kind == "cron":
        metadata = {"_cron_trigger": {"job_id": "job", "run_id": "run"}}
    elif kind == "trigger":
        metadata = {"_local_trigger": {"trigger_id": "trigger", "delivery_id": "delivery"}}
    return InboundMessage("cli", "user", "direct", content, metadata=metadata)


async def settle(agent):
    async with asyncio.timeout(3):
        while agent._has_pending_work():
            await asyncio.sleep(0)


async def test_maintenance_admission_direct_turns_and_dispatch_ownership(loop_factory, monkeypatch):
    # 1. Idle maintenance refuses all new work and abort restores normal admission
    async with _make_agent(loop_factory) as agent:
        background = asyncio.sleep(0)
        with pytest.raises(ValueError, match="abort"):
            with agent.maintenance():
                with pytest.raises(RuntimeMaintenanceError):
                    await agent.bus.publish_inbound(message())
                with pytest.raises(RuntimeMaintenanceError):
                    await agent.process_direct("not accepted")
                with pytest.raises(RuntimeMaintenanceError):
                    await agent.discard_session("cli:direct")
                for kind in ("cron", "trigger"):
                    with pytest.raises(RuntimeMaintenanceError):
                        await agent.submit_automation_turn(message(kind=kind))
                with pytest.raises(RuntimeMaintenanceError):
                    await agent.subagents.spawn("not accepted")
                with pytest.raises(RuntimeMaintenanceError):
                    agent.schedule_background(background)
                assert inspect.getcoroutinestate(background) == inspect.CORO_CLOSED
                assert agent.bus.inbound_size == 0
                assert not agent._pending_queues
                assert agent.sessions.get_existing("cli:direct") is None
                with pytest.raises(RuntimeMaintenanceError):
                    with agent.maintenance():
                        pytest.fail("duplicate maintenance was admitted")
                assert agent.bus.admission.paused
                raise ValueError("abort")
        assert not agent.bus.admission.paused
        response = await agent.process_direct("accepted after abort")
        assert response.content == "done"

    # 2. Direct turn (normal completion & cancellation) stays busy through final notification
    for cancel in (False, True):
        async with _make_agent(loop_factory) as agent:
            entered, release, notifying, notified = (asyncio.Event() for _ in range(4))

            async def reply(*args, _e=entered, _r=release, **kwargs):
                _e.set()
                await _r.wait()
                return LLMResponse(content="done")

            original = agent.runtime_event_publisher.run_status_changed

            async def notify(msg, key, status, *args, _n=notifying, _nd=notified, _o=original, **kwargs):
                if status == "idle":
                    _n.set()
                    await _nd.wait()
                await _o(msg, key, status, *args, **kwargs)

            agent.provider.chat_stream_with_retry.side_effect = reply
            agent.runtime_event_publisher.run_status_changed = notify
            task = asyncio.create_task(agent.process_direct("work"))
            try:
                async with asyncio.timeout(3):
                    await entered.wait()
                with pytest.raises(RuntimeBusyError):
                    with agent.maintenance():
                        pytest.fail("active direct turn was missed")
                assert not agent.bus.admission.paused
                assert not task.done()
                if cancel:
                    task.cancel()
                else:
                    release.set()
                async with asyncio.timeout(3):
                    await notifying.wait()
                with pytest.raises(RuntimeBusyError):
                    with agent.maintenance():
                        pytest.fail("final notification was missed")
                notified.set()
                async with asyncio.timeout(3):
                    if cancel:
                        with pytest.raises(asyncio.CancelledError):
                            await task
                    else:
                        await task
                await settle(agent)
                with agent.maintenance():
                    assert agent.bus.admission.paused
            finally:
                release.set()
                notified.set()
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    # 3. Dequeue and inline dispatch have no false idle gap
    async with _make_agent(loop_factory) as agent:
        entered, release = asyncio.Event(), asyncio.Event()
        outcomes = []
        consume = agent.bus.consume_inbound

        def attempt_maintenance():
            try:
                with agent.maintenance():
                    outcomes.append("incorrectly idle")
            except RuntimeBusyError:
                outcomes.append("busy")

        async def dequeue():
            msg = await consume()
            asyncio.get_running_loop().call_soon(attempt_maintenance)
            return msg

        async def accept(*args, **kwargs):
            entered.set()
            await release.wait()

        with monkeypatch.context() as mp:
            mp.setattr(agent.bus, "consume_inbound", dequeue)
            mp.setattr(agent.runtime_event_publisher, "user_input_accepted", accept)
            await agent.bus.publish_inbound(message())
            with pytest.raises(RuntimeBusyError):
                with agent.maintenance():
                    pytest.fail("queued message was missed")
            consumer = asyncio.create_task(agent.run())
            try:
                async with asyncio.timeout(3):
                    await entered.wait()
                    await asyncio.sleep(0)
                    assert outcomes == ["busy"]
                    assert agent.bus.inbound_size == 0
                    assert not agent._active_tasks
                    with pytest.raises(RuntimeBusyError):
                        with agent.maintenance():
                            pytest.fail("inline acceptance was missed")
                    release.set()
                    await agent.bus.consume_outbound()
                    await settle(agent)
                with agent.maintenance():
                    assert agent.bus.admission.paused
            finally:
                release.set()
                consumer.cancel()
                await asyncio.gather(consumer, return_exceptions=True)

    # 4. Rejected input keeps failure delivery owned
    async with _make_agent(loop_factory) as agent:
        notice = asyncio.get_running_loop().create_future()
        release = asyncio.Event()

        async def reject(msg):
            raise SessionConflictError("session changed before admission")

        async def hold_delivery(msg):
            notice.set_result(msg.event)
            await release.wait()

        with monkeypatch.context() as mp:
            mp.setattr(agent, "_dispatch_inbound", reject)
            mp.setattr(agent.bus, "publish_outbound", hold_delivery)
            await agent.bus.publish_inbound(message())
            consumer = asyncio.create_task(agent.run())
            try:
                async with asyncio.timeout(3):
                    assert await notice == TurnFailureNotice("internal")
                assert agent.bus.inbound_size == 0
                assert not agent._active_tasks
                with pytest.raises(RuntimeBusyError):
                    with agent.maintenance():
                        pytest.fail("failure notification was interrupted by maintenance")
            finally:
                release.set()
                consumer.cancel()
                await asyncio.gather(consumer, return_exceptions=True)


async def test_background_tasks_events_and_subagent_ownership(loop_factory, monkeypatch):
    # 1. Scheduled background work blocks maintenance before it starts and while running
    async with _make_agent(loop_factory) as agent:
        entered, release = asyncio.Event(), asyncio.Event()

        async def work():
            entered.set()
            await release.wait()

        agent.schedule_background(work())
        try:
            with pytest.raises(RuntimeBusyError):
                with agent.maintenance():
                    pytest.fail("scheduled task was missed")
            async with asyncio.timeout(3):
                await entered.wait()
            with pytest.raises(RuntimeBusyError):
                with agent.maintenance():
                    pytest.fail("running task was missed")
        finally:
            release.set()
            await settle(agent)
        with agent.maintenance():
            await agent._check_expired_sessions_if_due()
            assert not agent._background_tasks

    # 2. Queued event dispatch and subscriber-spawned background work cannot be overtaken
    async with _make_agent(loop_factory) as agent:
        entered, release = asyncio.Event(), asyncio.Event()
        background_finished = asyncio.Event()

        async def background():
            background_finished.set()

        async def observe(event):
            entered.set()
            await release.wait()
            agent.schedule_background(background())

        disconnect = agent.bus.subscribe(observe, RuntimeModelChanged)
        agent.bus.publish_nowait(RuntimeModelChanged("test-model", None))
        try:
            with pytest.raises(RuntimeBusyError):
                with agent.maintenance():
                    pytest.fail("queued event was missed")
            async with asyncio.timeout(3):
                await entered.wait()
            with pytest.raises(RuntimeBusyError):
                with agent.maintenance():
                    pytest.fail("awaiting subscriber was missed")
        finally:
            release.set()
            await agent.bus.drain()
            await settle(agent)
            disconnect()
        with agent.maintenance():
            assert background_finished.is_set()
            assert not agent.bus.has_pending_events

    # 3. Subagent execution and its exec cleanup are both busy
    async with _make_agent(loop_factory) as agent:
        manager = agent.subagents
        manager.runner.run = AsyncMock(return_value=AgentRunResult(messages=[], final_content="finished"))
        runtime = LLMRuntime.capture(agent.provider, "test-model", context_window_tokens=4096)
        await manager.spawn("child", runtime=runtime)
        cleaning, release = asyncio.Event(), asyncio.Event()
        original = agent._exec_session_manager.terminate_by_owner

        async def cleanup(owner):
            cleaning.set()
            await release.wait()
            return await original(owner)

        with monkeypatch.context() as mp:
            mp.setattr(agent._exec_session_manager, "terminate_by_owner", cleanup)
            try:
                with pytest.raises(RuntimeBusyError):
                    with agent.maintenance():
                        pytest.fail("subagent was missed")
                async with asyncio.timeout(3):
                    await cleaning.wait()
                with pytest.raises(RuntimeBusyError):
                    with agent.maintenance():
                        pytest.fail("subagent cleanup was missed")
            finally:
                release.set()
                await manager.close()
                await agent.bus.drain()
        assert not manager.has_pending_work


async def test_idle_storage_scan_maintenance_and_single_flight(loop_factory, monkeypatch):
    # 1. Async idle scan keeps storage work owned
    async with _make_agent(loop_factory) as agent:
        agent.settings_store.update(session_ttl_minutes=15)
        entered, release = asyncio.Event(), asyncio.Event()

        async def scan(*args, **kwargs):
            entered.set()
            await release.wait()

        with monkeypatch.context() as mp:
            mp.setattr(agent.auto_compact, "check_expired", scan)
            agent._next_idle_compact_check_at = 0
            task = asyncio.create_task(agent._check_expired_sessions_if_due())
            try:
                async with asyncio.timeout(3):
                    await entered.wait()
                with pytest.raises(RuntimeBusyError):
                    with agent.maintenance():
                        pytest.fail("SQLite idle scan was mistaken for an idle runtime")
            finally:
                release.set()
                await task
        with agent.maintenance():
            assert agent.bus.admission.paused

    # 2. Disabled idle scan does not block maintenance on storage
    async with _make_agent(loop_factory) as agent:
        agent.settings_store.update(session_ttl_minutes=0)
        reading, release = asyncio.Event(), asyncio.Event()

        async def list_session_activity():
            reading.set()
            await release.wait()
            return []

        with monkeypatch.context() as mp:
            mp.setattr(agent.sessions.state, "list_session_activity", list_session_activity)
            scan = asyncio.create_task(agent._check_expired_sessions_if_due())
            try:
                await asyncio.sleep(0)
                with agent.maintenance():
                    assert not reading.is_set()
                    assert scan.done()
            finally:
                release.set()
                await scan

    # 3. Idle tick without due work (disabled or not-due) keeps maintenance available
    for ttl, next_check in ((0, 0), (15, float("inf"))):
        async with _make_agent(loop_factory) as agent:
            agent.settings_store.update(session_ttl_minutes=ttl)
            agent._next_idle_compact_check_at = next_check
            inspected, input_ready = asyncio.Event(), asyncio.Event()
            outcomes = []

            def inspect_maintenance(_a=agent, _o=outcomes, _i=inspected):
                try:
                    with _a.maintenance():
                        _o.append("idle")
                except RuntimeBusyError:
                    _o.append("busy")
                finally:
                    _i.set()

            first_tick = True

            async def consume(_fn=inspect_maintenance, _r=input_ready):
                nonlocal first_tick
                if first_tick:
                    first_tick = False
                    asyncio.get_running_loop().call_soon(_fn)
                    raise asyncio.TimeoutError
                await _r.wait()

            with monkeypatch.context() as mp:
                mp.setattr(agent.bus, "consume_inbound", consume)
                consumer = asyncio.create_task(agent.run())
                try:
                    async with asyncio.timeout(3):
                        await inspected.wait()
                    assert outcomes == ["idle"]
                finally:
                    agent.stop()
                    consumer.cancel()
                    await asyncio.gather(consumer, return_exceptions=True)

    # 4. Idle storage scan does not delay /stop while remaining owned against maintenance
    async with _make_agent(loop_factory) as agent:
        agent.settings_store.update(session_ttl_minutes=15)
        model_started, scan_started, release_scan = (asyncio.Event() for _ in range(3))
        original_list = agent.sessions.state.list_session_activity

        async def chat(**kwargs):
            model_started.set()
            await asyncio.Future()

        async def list_activity():
            scan_started.set()
            await release_scan.wait()
            return await original_list()

        agent.provider.chat_stream_with_retry = chat
        with monkeypatch.context() as mp:
            mp.setattr(agent.sessions.state, "list_session_activity", list_activity)
            consumer = asyncio.create_task(agent.run())
            try:
                await agent.bus.publish_inbound(message())
                async with asyncio.timeout(5):
                    await model_started.wait()
                    await scan_started.wait()
                await agent.bus.publish_inbound(message("/stop"))
                async with asyncio.timeout(3):
                    while True:
                        reply = await agent.bus.consume_outbound()
                        if message_text(reply) == "Stopped.":
                            break
                assert not consumer.done()
                assert not release_scan.is_set()
                with pytest.raises(RuntimeBusyError):
                    with agent.maintenance():
                        pytest.fail("pending idle scan was mistaken for an idle runtime")
            finally:
                release_scan.set()
                agent.stop()
                await asyncio.wait_for(consumer, timeout=5)

    # 5. Idle tick during maintenance does not start scan
    async with _make_agent(loop_factory) as agent:
        agent.settings_store.update(session_ttl_minutes=15)

        async def idle_once():
            agent.stop()
            raise asyncio.TimeoutError

        check = AsyncMock()
        with monkeypatch.context() as mp:
            mp.setattr(agent.auto_compact, "check_expired", check)
            mp.setattr(agent.bus, "consume_inbound", idle_once)
            with agent.maintenance():
                await agent.run()
                check.assert_not_awaited()
                assert not agent._background_tasks

    # 6. Idle scan is single-flight and drains spawned child work (both success and failure)
    for scan_fails in (False, True):
        async with _make_agent(loop_factory) as agent:
            agent.settings_store.update(session_ttl_minutes=15)
            entered, release, child_started, release_child = (asyncio.Event() for _ in range(4))

            async def child(_cs=child_started, _rc=release_child):
                _cs.set()
                await _rc.wait()

            async def scan_fn(*args, _a=agent, _e=entered, _r=release, _c=child, _f=scan_fails, **kwargs):
                _e.set()
                await _r.wait()
                _a.schedule_background(_c())
                if _f:
                    raise OSError("idle scan failed after scheduling archival")

            check = AsyncMock(side_effect=scan_fn)
            with monkeypatch.context() as mp:
                mp.setattr(agent.auto_compact, "check_expired", check)
                agent.schedule_background(agent._check_expired_sessions_if_due())
                closing = None
                try:
                    await asyncio.wait_for(entered.wait(), timeout=3)
                    agent._next_idle_compact_check_at = 0
                    await asyncio.wait_for(agent._check_expired_sessions_if_due(), timeout=3)
                    check.assert_awaited_once()
                    closing = asyncio.create_task(agent.aclose())
                    await asyncio.sleep(0)
                    assert not closing.done()
                    release.set()
                    await asyncio.wait_for(child_started.wait(), timeout=3)
                    done, _ = await asyncio.wait((closing,), timeout=0.05)
                    assert not done
                    assert not agent._idle_compact_check_running
                finally:
                    release.set()
                    release_child.set()
                    if closing is not None:
                        await asyncio.wait_for(closing, timeout=3)
            assert not agent._background_tasks


async def test_exec_session_startup_detached_and_cleanup_ownership(loop_factory, tmp_path, monkeypatch):
    # 1. Cancelled exec startup stays busy until cleanup finishes
    async with _make_agent(loop_factory) as agent:
        manager = agent._exec_session_manager
        entered, cancelling, release = (asyncio.Event() for _ in range(3))

        async def spawn(*args, **kwargs):
            entered.set()
            try:
                await asyncio.Future()
            finally:
                cancelling.set()
                await release.wait()

        with monkeypatch.context() as mp:
            mp.setattr(processes, "spawn_process_tree", spawn)
            task = asyncio.create_task(manager.start(
                command=[sys.executable, "-c", "pass"], cwd=str(tmp_path), env=dict(os.environ),
                timeout=10, shell_program=None, login=False, yield_time_ms=0,
                max_output_chars=1000, owner_session_key="cli:direct",
            ))
            stop = None
            try:
                async with asyncio.timeout(3):
                    await entered.wait()
                with pytest.raises(RuntimeBusyError):
                    with agent.maintenance():
                        pytest.fail("launch reservation was missed")
                stop = asyncio.create_task(manager.terminate_by_owner("cli:direct"))
                async with asyncio.timeout(3):
                    await cancelling.wait()
                assert not manager._starting
                with pytest.raises(RuntimeBusyError):
                    with agent.maintenance():
                        pytest.fail("cancelled launch cleanup was missed")
            finally:
                release.set()
                await asyncio.gather(task, *([stop] if stop is not None else []), return_exceptions=True)
        with agent.maintenance():
            assert not manager.has_pending_work

    # 2. Detached real exec blocks maintenance without being killed until it exits
    async with _make_agent(loop_factory) as agent:
        manager = agent._exec_session_manager
        session_id, result = await manager.start(
            command=[sys.executable, "-I", "-c", "import sys; print('ready', flush=True); sys.stdin.readline()"],
            cwd=str(tmp_path), env=dict(os.environ), timeout=10, shell_program=None,
            login=False, yield_time_ms=100, max_output_chars=1000, owner_session_key="cli:direct",
        )
        assert not result.done
        with pytest.raises(RuntimeBusyError):
            with agent.maintenance():
                pytest.fail("detached command was missed")
        assert (await manager.list(owner_session_key="cli:direct"))[0].returncode is None
        result = await manager.write(
            session_id=session_id, chars="finish\n", close_stdin=False, terminate=False,
            yield_time_ms=3000, max_output_chars=1000, owner_session_key="cli:direct",
        )
        assert result.done and result.exit_code == 0 and result.finish_reason == "exit"
        with agent.maintenance():
            assert not manager.has_pending_work

    # 3. Exec cleanup stays owned through failure and retry across all termination entry points
    for operation in ("close_all", "terminate_by_owner", "discard_session"):
        async with _make_agent(loop_factory) as agent:
            manager = agent._exec_session_manager
            session_id, _ = await manager.start(
                command=[sys.executable, "-I", "-c", "import sys; sys.stdin.readline()"],
                cwd=str(tmp_path), env=dict(os.environ), timeout=10, shell_program=None,
                login=False, yield_time_ms=0, max_output_chars=1000, owner_session_key="cli:direct",
            )
            session = manager._sessions[session_id]
            original = session._kill
            entered, release = asyncio.Event(), asyncio.Event()
            fail = True

            async def cleanup(_e=entered, _r=release, _o=original):
                _e.set()
                await _r.wait()
                await _o()
                if fail:
                    raise OSError("cleanup was not confirmed")

            async def terminate(_op=operation, _m=manager, _a=agent):
                if _op == "close_all":
                    await _m.close_all()
                elif _op == "terminate_by_owner":
                    await _m.terminate_by_owner("cli:direct")
                else:
                    await _a.discard_session("cli:direct")

            with monkeypatch.context() as mp:
                mp.setattr(session, "_kill", cleanup)
                task = asyncio.create_task(terminate())
                try:
                    async with asyncio.timeout(3):
                        await entered.wait()
                    with pytest.raises(RuntimeBusyError):
                        with agent.maintenance():
                            pytest.fail("in-flight process cleanup was missed")
                    release.set()
                    with pytest.raises(OSError, match="cleanup was not confirmed"):
                        await task
                    assert session.process.returncode is not None
                    with pytest.raises(RuntimeBusyError):
                        with agent.maintenance():
                            pytest.fail("failed cleanup was treated as idle")
                    fail = False
                    await terminate()
                    with agent.maintenance():
                        assert not manager.has_pending_work
                finally:
                    fail = False
                    release.set()
                    await asyncio.gather(task, return_exceptions=True)
                    await manager.close_all()

    # 4. Cancelled exec close keeps unfinished cleanup owned
    async with _make_agent(loop_factory) as agent:
        manager = agent._exec_session_manager
        session_id, _ = await manager.start(
            command=[sys.executable, "-I", "-c", "import sys; sys.stdin.readline()"],
            cwd=str(tmp_path), env=dict(os.environ), timeout=10, shell_program=None,
            login=False, yield_time_ms=0, max_output_chars=1000, owner_session_key="cli:direct",
        )
        session = manager._sessions[session_id]
        original = session._kill
        entered, release = asyncio.Event(), asyncio.Event()

        async def slow_cleanup():
            entered.set()
            await release.wait()
            await original()

        with monkeypatch.context() as mp:
            mp.setattr(session, "_kill", slow_cleanup)
            task = asyncio.create_task(manager.close_all())
            try:
                async with asyncio.timeout(3):
                    await entered.wait()
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                with pytest.raises(RuntimeBusyError):
                    with agent.maintenance():
                        pytest.fail("cancelled close lost its still-running cleanup")
                release.set()
                await manager.close_all()
                with agent.maintenance():
                    assert not manager.has_pending_work
            finally:
                release.set()
                await asyncio.gather(task, return_exceptions=True)
                await manager.close_all()


async def test_cron_and_local_trigger_maintenance_pause(loop_factory, tmp_path):
    # 1. Cron timer waits without consuming during maintenance, refuses manual run, handles stop vs resume
    for stop in (False, True):
        case_dir = tmp_path / f"cron_{stop}"
        case_dir.mkdir()
        async with _make_agent(loop_factory) as agent:
            ran = asyncio.Event()

            async def callback(job, _a=agent, _r=ran):
                with pytest.raises(RuntimeBusyError):
                    with _a.maintenance():
                        pytest.fail("cron callback was missed")
                _r.set()

            cron = CronService(case_dir / "cron/jobs.json", callback, admission=agent.bus.admission)
            await cron.start()
            job = cron.add_job(
                name="scheduled", schedule=CronSchedule(kind="every", every_ms=3600000),
                message="work", session_key="websocket:test", origin_channel="websocket",
                origin_chat_id="test",
            )
            timer = None
            try:
                with agent.maintenance():
                    job.state.next_run_at_ms = 1
                    cron._save_store()
                    before = cron.store_path.read_bytes()
                    cron._arm_timer()
                    timer = cron._timer_task
                    await asyncio.sleep(0)
                    await asyncio.sleep(0)
                    assert not ran.is_set() and not timer.done()
                    with pytest.raises(RuntimeMaintenanceError):
                        await cron.run_job(job.id, force=True)
                    assert cron.store_path.read_bytes() == before
                    if stop:
                        cron.stop()
                        await asyncio.gather(timer, return_exceptions=True)
                if stop:
                    assert not ran.is_set()
                else:
                    with agent.maintenance():
                        await asyncio.sleep(0)
                        assert not ran.is_set() and not timer.done()
                        assert cron.store_path.read_bytes() == before
                    async with asyncio.timeout(3):
                        await ran.wait()
                    await asyncio.gather(timer, return_exceptions=True)
                    assert len(cron.get_job(job.id).state.run_history) == 1
                    assert cron._timer_task is not timer and not cron._timer_task.done()
            finally:
                timer = cron._timer_task
                cron.stop()
                if timer is not None:
                    await asyncio.gather(timer, return_exceptions=True)

    # 2. Local trigger intake does not claim deliveries until maintenance is released
    trig_dir = tmp_path / "triggers"
    trig_dir.mkdir()
    async with _make_agent(loop_factory) as agent:
        store = LocalTriggerStore(trig_dir)
        trigger = store.create(name="test", channel="cli", chat_id="test", session_key="cli:test")
        delivery = store.enqueue(trigger.id, "work")
        entered, release = asyncio.Event(), asyncio.Event()

        async def submit(msg):
            entered.set()
            await release.wait()

        worker = None
        try:
            with agent.maintenance():
                worker = asyncio.create_task(run_local_trigger_queue(
                    store=store, submit_turn=submit, is_channel_enabled=lambda name: True,
                    poll_interval_s=0.01, admission=agent.bus.admission,
                ))
                await asyncio.sleep(0)
                assert not entered.is_set()
                assert len(list(store.inbox_dir.glob("*.json"))) == 1
                assert not list(store.processing_dir.glob("*.json"))
            async with asyncio.timeout(3):
                await entered.wait()
                with pytest.raises(RuntimeBusyError):
                    with agent.maintenance():
                        pytest.fail("claimed trigger batch was missed")
                release.set()
                path = store.runs_dir / f"{delivery.id}.json"
                while json.loads(path.read_text())["status"] != "ok":
                    await asyncio.sleep(0)
            with agent.maintenance():
                assert not list(store.inbox_dir.glob("*.json"))
        finally:
            release.set()
            if worker is not None:
                worker.cancel()
                await asyncio.gather(worker, return_exceptions=True)


async def test_deleted_session_during_automation_does_not_deadlock_cron_triggers_or_maintenance(
    loop_factory, tmp_path,
):
    # 1. Deleting a bound cron session mid-turn must not stall CronService or agent.maintenance().
    cron_dir = tmp_path / "cron_deleted_session"
    cron_dir.mkdir()
    async with _make_agent(loop_factory) as agent:
        dead_key = "websocket:cron-deleted"
        healthy_key = "websocket:cron-healthy"
        await agent.sessions.state.get(dead_key)
        await agent.sessions.state.get(healthy_key)
        started, release = asyncio.Event(), asyncio.Event()

        async def chat_cron(*args, **kwargs):
            if current_request_context().session_key == dead_key:
                started.set()
                await release.wait()
                return LLMResponse(content="stale cron reply")
            return LLMResponse(content="healthy cron reply")

        agent.provider.chat_stream_with_retry.side_effect = chat_cron
        cron = CronService(
            cron_dir / "cron/jobs.json",
            lambda job: run_bound_cron_job(job, agent=agent, cron=cron),
            admission=agent.bus.admission,
        )
        await cron.start()
        dead_job = cron.add_job(
            name="deleted-session-job",
            schedule=CronSchedule(kind="every", every_ms=3600000),
            message="work on deleted session",
            session_key=dead_key,
            origin_channel="websocket",
            origin_chat_id="cron-deleted",
        )
        try:
            dead_job.state.next_run_at_ms = 1
            cron._save_store()
            cron._arm_timer()

            await asyncio.wait_for(started.wait(), timeout=5)
            with pytest.raises(RuntimeBusyError):
                with agent.maintenance():
                    pytest.fail("active cron turn was missed")
            # Schedule a follow-up job due on the next tick without manually re-arming:
            # only _run_timer's finally -> _arm_timer() can fire it after dead_job settles.
            healthy_job = cron.add_job(
                name="healthy-session-job",
                schedule=CronSchedule(kind="every", every_ms=3600000),
                message="work on healthy session",
                session_key=healthy_key,
                origin_channel="websocket",
                origin_chat_id="cron-healthy",
            )
            healthy_job.state.next_run_at_ms = 1
            cron._save_store()

            assert await agent.sessions.state.delete(dead_key)
            release.set()

            async with asyncio.timeout(5):
                while (
                    cron.get_job(dead_job.id).state.last_status != "error"
                    or cron.get_job(healthy_job.id).state.last_status != "ok"
                ):
                    await asyncio.sleep(0.01)

            await settle(agent)
            with agent.maintenance():
                assert agent.bus.admission.paused
        finally:
            release.set()
            timer = cron._timer_task
            cron.stop()
            if timer is not None:
                await asyncio.gather(timer, return_exceptions=True)

    # 2. Deleting a local trigger session mid-turn must not stall later deliveries or maintenance.
    trig_dir = tmp_path / "trigger_deleted_session"
    trig_dir.mkdir()
    async with _make_agent(loop_factory) as agent:
        dead_key = "websocket:trigger-deleted"
        healthy_key = "websocket:trigger-healthy"
        await agent.sessions.state.get(dead_key)
        await agent.sessions.state.get(healthy_key)
        started, release = asyncio.Event(), asyncio.Event()

        async def chat_trigger(*args, **kwargs):
            if current_request_context().session_key == dead_key:
                started.set()
                await release.wait()
                return LLMResponse(content="stale trigger reply")
            return LLMResponse(content="healthy trigger reply")

        agent.provider.chat_stream_with_retry.side_effect = chat_trigger
        store = LocalTriggerStore(trig_dir)
        dead_trigger = store.create(
            name="dead", channel="websocket", chat_id="trigger-deleted", session_key=dead_key,
        )
        healthy_trigger = store.create(
            name="healthy", channel="websocket", chat_id="trigger-healthy", session_key=healthy_key,
        )
        dead_delivery = store.enqueue(dead_trigger.id, "first event")
        healthy_delivery = store.enqueue(healthy_trigger.id, "second event")
        worker = asyncio.create_task(run_local_trigger_queue(
            store=store,
            submit_turn=agent.submit_automation_turn,
            is_channel_enabled=lambda _name: True,
            poll_interval_s=0.01,
            admission=agent.bus.admission,
        ))
        try:
            await asyncio.wait_for(started.wait(), timeout=5)
            with pytest.raises(RuntimeBusyError):
                with agent.maintenance():
                    pytest.fail("active trigger batch was missed")
            assert await agent.sessions.state.delete(dead_key)
            release.set()

            dead_run = store.runs_dir / f"{dead_delivery.id}.json"
            healthy_run = store.runs_dir / f"{healthy_delivery.id}.json"
            async with asyncio.timeout(5):
                while (
                    not dead_run.exists()
                    or json.loads(dead_run.read_text())["status"] != "error"
                    or not healthy_run.exists()
                    or json.loads(healthy_run.read_text())["status"] != "ok"
                ):
                    await asyncio.sleep(0.01)

            await settle(agent)
            with agent.maintenance():
                assert agent.bus.admission.paused
                assert not list(store.inbox_dir.glob("*.json"))
                assert not list(store.processing_dir.glob("*.json"))
                assert not list(store.failed_dir.glob("*.json"))
        finally:
            release.set()
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
