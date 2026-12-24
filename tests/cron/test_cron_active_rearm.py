import asyncio
from pathlib import Path

import pytest
from agent.session_helpers import run_cron_job

from nanobot.cron.service import CronService
from nanobot.cron.types import CronJob, CronPayload, CronSchedule
from nanobot.runtime_admission import RuntimeBusyError


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["add", "update", "remove", "disable"])
@pytest.mark.parametrize("edit_from_callback", [True, False])
async def test_edit_during_timer_execution_preserves_turn(
    tmp_path: Path, action: str, edit_from_callback: bool,
) -> None:
    entered = asyncio.Event()
    release = asyncio.Event()
    outcomes: list[str] = []

    def add_job(name: str) -> CronJob:
        return service.add_job(
            name=name,
            schedule=CronSchedule(kind="every", every_ms=3_600_000),
            message=name,
            session_key=f"websocket:{name}",
            origin_channel="websocket",
            origin_chat_id=name,
        )

    def edit_store() -> None:
        if action == "add":
            add_job("new-job")
        elif action == "update":
            service.update_job(other.id, message="updated")
        elif action == "remove":
            service.remove_job(other.id)
        else:
            service.enable_job(other.id, False)

    async def on_job(job: CronJob) -> None:
        entered.set()
        try:
            if edit_from_callback:
                edit_store()
            await release.wait()
            outcomes.append("completed")
        except asyncio.CancelledError:
            outcomes.append("cancelled")
            raise

    service = CronService(tmp_path / "cron" / "jobs.json", on_job=on_job)
    await service.start()
    try:
        other = add_job("other")
        active = add_job("active")
        active.state.next_run_at_ms = 1
        service._save_store()
        service._arm_timer()
        timer = service._timer_task
        assert timer is not None
        await asyncio.wait_for(entered.wait(), 3)
        check = service._checks[active.id]
        if not edit_from_callback:
            edit_store()
        release.set()
        await asyncio.wait_for(check, 3)
        assert outcomes == ["completed"]
        assert service._active_executions == 0
        restored = CronService(service.store_path).get_job(active.id)
        assert restored is not None
        assert restored.state.last_status == "ok"
        assert len(restored.state.run_history) == 1
        assert restored.state.next_run_at_ms is not None
        assert restored.state.last_run_at_ms is not None
        assert restored.state.next_run_at_ms > restored.state.last_run_at_ms
        assert service._timer_task is not None
        assert not service._timer_task.done()
    finally:
        timer = service._timer_task
        service.stop()
        if timer is not None:
            await asyncio.gather(timer, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["remove", "disable", "reschedule"])
async def test_due_job_edited_while_waiting_is_skipped(tmp_path: Path, action: str) -> None:
    entered = asyncio.Event()
    release = asyncio.Event()
    calls: list[str] = []

    async def on_job(job: CronJob) -> None:
        calls.append(job.name)
        if job.name == "first":
            entered.set()
            await release.wait()

    service = CronService(tmp_path / "cron" / "jobs.json", on_job=on_job)
    await service.start()
    try:
        for name in ("first", "waiting", "last"):
            service.add_job(
                name=name,
                schedule=CronSchedule(kind="every", every_ms=3_600_000),
                message=name,
                session_key=f"websocket:{name}",
                origin_channel="websocket",
                origin_chat_id=name,
            )
        jobs = service.list_jobs()
        waiting = next(job for job in jobs if job.name == "waiting")
        for job in jobs:
            job.state.next_run_at_ms = 1
        service._save_store()
        await service._on_timer()
        assert len(service._checks) == 3
        if action == "remove":
            assert service.remove_job(waiting.id) == "removed"
        elif action == "disable":
            service.enable_job(waiting.id, False)
        else:
            service.update_job(
                waiting.id, schedule=CronSchedule(kind="every", every_ms=7_200_000),
            )
        edited = service.get_job(waiting.id)
        next_run = edited.state.next_run_at_ms if edited is not None else None
        await asyncio.wait_for(entered.wait(), 3)
        release.set()
        await asyncio.gather(*service._checks.values())
        assert service._active_executions == 0

        assert calls == ["first", "last"]
        restored = CronService(service.store_path)
        for job in jobs:
            if job.id == waiting.id:
                continue
            completed = restored.get_job(job.id)
            assert completed is not None
            assert completed.state.last_status == "ok"
            assert len(completed.state.run_history) == 1
        skipped = restored.get_job(waiting.id)
        if action == "remove":
            assert skipped is None
        else:
            assert skipped is not None
            assert skipped.state.run_history == []
            assert skipped.state.next_run_at_ms == next_run
            assert skipped.enabled is (action == "reschedule")
        assert service._timer_task is not None
        assert not service._timer_task.done()
    finally:
        timer = service._timer_task
        service.stop()
        if timer is not None:
            await asyncio.gather(timer, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("staggered", [False, True])
async def test_background_checks_overlap_without_reentering_or_losing_results(tmp_path, staggered):
    entered = {name: asyncio.Event() for name in ("a", "b")}
    release = asyncio.Event()
    calls = []

    async def on_job(job):
        calls.append(job.name)
        entered[job.name].set()
        if job.name == "a":
            await release.wait()

    service = CronService(tmp_path / "cron/jobs.json", on_job=on_job)
    service._SAVE_COALESCE_SECONDS = 0.02  # type: ignore[misc]
    await service.start()
    try:
        for name in entered:
            service.add_job(name, CronSchedule(kind="every", every_ms=3600000), name,
                            session_key="websocket:room", origin_channel="websocket", origin_chat_id="room")
        first, second = sorted(service.list_jobs(), key=lambda j: j.name)
        first.state.next_run_at_ms = 1
        if not staggered:
            second.state.next_run_at_ms = 1
        service._save_store()
        service._arm_timer()
        await asyncio.wait_for(entered["a"].wait(), 3)
        if staggered:
            service.get_job(second.id).state.next_run_at_ms = 1
            service._save_store()
            service._arm_timer()
        await asyncio.wait_for(entered["b"].wait(), 3)
        assert not await run_cron_job(service, first.id, force=True)
        disk = CronService(service.store_path)
        async with asyncio.timeout(3):
            while not disk.get_job(second.id).state.run_history:
                await asyncio.sleep(.01)
            assert not disk.get_job(first.id).state.run_history
            release.set()
            while not disk.get_job(first.id).state.run_history:
                await asyncio.sleep(.01)
        assert sorted(calls) == ["a", "b"]
        for job in disk.list_jobs():
            record, = job.state.run_history
            assert record.status == "ok"
            assert job.state.next_run_at_ms > record.run_at_ms
    finally:
        release.set()
        service.stop()


@pytest.mark.asyncio
async def test_detached_check_blocks_maintenance_until_stopped(tmp_path):
    started = asyncio.Event()
    stopped = asyncio.Event()

    async def on_job(job):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    service = CronService(tmp_path / "cron/jobs.json", on_job=on_job)
    service._SAVE_COALESCE_SECONDS = 0.02  # type: ignore[misc]
    await service.start()
    try:
        job = service.add_job("check", CronSchedule(kind="every", every_ms=3600000), "Check",
                              session_key="websocket:room", origin_channel="websocket", origin_chat_id="room")
        job.state.next_run_at_ms = 1
        service._save_store()
        await service._on_timer()
        with pytest.raises(RuntimeBusyError), service.admission.pause_if_idle(lambda: False):
            pytest.fail("accepted check was not counted as pending")
        await asyncio.wait_for(started.wait(), 3)
        task = service._checks[job.id]
    finally:
        await service.aclose()
    assert task.cancelled()
    assert stopped.is_set()
    with service.admission.pause_if_idle(lambda: False):
        assert service._active_executions == 0


async def test_system_job_cannot_reenter_from_a_forced_run(tmp_path):
    started = asyncio.Event()
    release = asyncio.Event()
    calls = []

    async def on_job(job):
        calls.append(job.id)
        if len(calls) == 1:
            started.set()
            await release.wait()

    service = CronService(tmp_path / "cron/jobs.json", on_job=on_job)
    service._SAVE_COALESCE_SECONDS = 0.02  # type: ignore[misc]
    await service.start()
    try:
        job = service.register_system_job(CronJob(
            id="dream", name="dream", schedule=CronSchedule(kind="every", every_ms=60_000),
            payload=CronPayload(kind="system_event"),
        ))
        job.state.next_run_at_ms = 1
        service._save_store()
        service._arm_timer()
        await asyncio.wait_for(started.wait(), 3)
        assert not await run_cron_job(service, job.id, force=True)
        assert calls == [job.id]
        release.set()
        await asyncio.wait_for(service._timer_task, 3)
        assert not service.is_running(job.id)
    finally:
        release.set()
        await service.aclose()
