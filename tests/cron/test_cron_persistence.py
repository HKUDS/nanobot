"""Persistence tests for ``nanobot.cron.service.CronService``.

These tests target the specific failure mode where a corrupt or partially
written ``jobs.json`` would silently turn into an empty job list on the next
start, deleting every scheduled job.  See ``fix(cron): atomic write for
jobs.json + don't silently overwrite corrupt store``.
"""

from __future__ import annotations

import asyncio
import errno
import json
from pathlib import Path
from typing import Callable

import pytest

from nanobot.cron.service import CronService
from nanobot.cron.types import CronJob, CronPayload, CronSchedule


def _seeded_store(tmp_path: Path) -> tuple[CronService, Path]:
    """Build a service with one persisted job on disk and return both the
    service and the resolved store path.  Adds the job via the action log
    (the path used when the service is not running) and then triggers a
    merge so ``jobs.json`` is written, mirroring the persisted on-disk
    state seen in production."""
    store_path = tmp_path / "cron" / "jobs.json"
    service = CronService(store_path)
    service.add_job(
        name="Daily Loving Message",
        schedule=CronSchedule(kind="cron", expr="0 10 * * *", tz="Asia/Kuwait"),
        message="hello",
    )
    service._running = True
    try:
        service._load_store()
    finally:
        service._running = False
    assert store_path.exists()
    return service, store_path


def _corrupt_store(tmp_path: Path) -> Path:
    store_path = tmp_path / "cron" / "jobs.json"
    store_path.parent.mkdir(parents=True)
    store_path.write_text("{not valid json", encoding="utf-8")
    return store_path


def _assert_single_corrupt_backup(store_path: Path) -> None:
    assert not store_path.exists()
    backups = list(store_path.parent.glob("jobs.json.corrupt-*"))
    assert len(backups) == 1
    assert backups[0].read_text(encoding="utf-8") == "{not valid json"


def _system_job(job_id: str = "dream") -> CronJob:
    return CronJob(
        id=job_id,
        name="Dream",
        schedule=CronSchedule(kind="cron", expr="0 */2 * * *", tz="UTC"),
        payload=CronPayload(kind="system_event"),
    )


def test_atomic_save_failure_safety_and_round_trip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Atomic writes leave no stray temp files, preserve prior ``jobs.json`` on
    failure, tolerate unsupported directory fsync, and survive reload."""
    # Atomic save leaves no temp files behind
    atomic_dir = tmp_path / "atomic"
    atomic_dir.mkdir()
    service, store_path = _seeded_store(atomic_dir)
    service._save_store()
    data = json.loads(store_path.read_text(encoding="utf-8"))
    assert len(data["jobs"]) == 1
    tmp_files = list(store_path.parent.glob("*.tmp"))
    assert tmp_files == [], f"unexpected temp files left behind: {tmp_files}"

    # Failed temp-file write preserves existing jobs.json intact
    fail_dir = tmp_path / "fail_write"
    fail_dir.mkdir()
    service, store_path = _seeded_store(fail_dir)
    original = store_path.read_bytes()
    real_open = open

    def boom(path, *args, **kwargs):  # type: ignore[no-untyped-def]
        if str(path).endswith(".tmp"):
            raise OSError("simulated disk full")
        return real_open(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr("builtins.open", boom)
        with pytest.raises(OSError, match="simulated disk full"):
            service._save_store()
    assert store_path.read_bytes() == original

    # Unsupported directory fsync (EINVAL) is ignored cleanly
    fsync_dir = tmp_path / "fsync"
    fsync_dir.mkdir()
    fsync_store = fsync_dir / "cron" / "jobs.json"
    dir_fd = 987654

    def fake_open(path: str, flags: int) -> int:
        # Windows I/O uses an extended path to this same directory.
        assert Path(path).samefile(fsync_store.parent)
        return dir_fd

    def fake_fsync(fd: int) -> None:
        if fd == dir_fd:
            raise OSError(errno.EINVAL, "Invalid argument")

    def fake_close(fd: int) -> None:
        assert fd == dir_fd

    with monkeypatch.context() as patch:
        patch.setattr("os.open", fake_open)
        patch.setattr("os.fsync", fake_fsync)
        patch.setattr("os.close", fake_close)
        CronService._atomic_write(fsync_store, '{"version": 1, "jobs": []}')
    assert fsync_store.read_text(encoding="utf-8") == '{"version": 1, "jobs": []}'
    assert list(fsync_store.parent.glob("*.tmp")) == []

    # Round-trip survives add -> reload across fresh CronService instances
    rt_dir = tmp_path / "round_trip"
    rt_dir.mkdir()
    rt_store = rt_dir / "cron" / "jobs.json"
    s1 = CronService(rt_store)
    s1.add_job(
        name="Daily Loving Message",
        schedule=CronSchedule(kind="cron", expr="0 10 * * *", tz="Asia/Kuwait"),
        message="hello",
    )
    s2 = CronService(rt_store)
    s2._load_store()
    assert s2._store is not None
    assert [j.name for j in s2._store.jobs] == ["Daily Loving Message"]


def test_action_log_recovery_on_save_and_cleanup_failures(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Action log survives failed store save for add, update, and delete
    for operation in ("add", "update", "delete"):
        case_dir = tmp_path / f"op_{operation}"
        case_dir.mkdir()
        writer, store_path = _seeded_store(case_dir)
        job = writer.list_jobs(include_disabled=True)[0]
        if operation == "add":
            writer.add_job(
                name="New reminder",
                schedule=CronSchedule(kind="every", every_ms=60_000),
                message="hello",
                channel="cli",
                to="test",
            )
        elif operation == "update":
            writer.update_job(job.id, name="Updated reminder")
        else:
            assert writer.remove_job(job.id) == "removed"
        expected = [(j.id, j.name) for j in writer.list_jobs(include_disabled=True)]
        action_path = store_path.parent / "action.jsonl"
        pending_actions = action_path.read_bytes()
        original_store = store_path.read_bytes()
        assert pending_actions, operation

        gateway = CronService(store_path)
        gateway._running = True

        def fail_write(path: Path, content: str) -> None:
            raise OSError(errno.ENOSPC, "simulated disk full")

        with monkeypatch.context() as patch:
            patch.setattr(gateway, "_atomic_write", fail_write)
            with pytest.raises(OSError, match="simulated disk full"):
                gateway._load_store()

        assert store_path.read_bytes() == original_store, operation
        assert action_path.read_bytes() == pending_actions, operation

        restarted = CronService(store_path)
        restarted._running = True
        assert [(j.id, j.name) for j in restarted.list_jobs(include_disabled=True)] == expected, operation
        assert action_path.read_bytes() == b"", operation
        assert [(j.id, j.name) for j in CronService(store_path).list_jobs(include_disabled=True)] == expected, operation

    # Saved actions can be replayed idempotently if action log cleanup fails
    cleanup_dir = tmp_path / "cleanup_fail"
    cleanup_dir.mkdir()
    writer, store_path = _seeded_store(cleanup_dir)
    job = writer.add_job(
        name="New reminder",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        channel="cli",
        to="test",
    )
    action_path = store_path.parent / "action.jsonl"
    pending_actions = action_path.read_bytes()
    gateway = CronService(store_path)
    gateway._running = True
    real_atomic_write = gateway._atomic_write

    def fail_cleanup(path: Path, content: str) -> None:
        if path == action_path:
            raise OSError("simulated action log cleanup failure")
        real_atomic_write(path, content)

    with monkeypatch.context() as patch:
        patch.setattr(gateway, "_atomic_write", fail_cleanup)
        with pytest.raises(OSError, match="simulated action log cleanup failure"):
            gateway._load_store()

    saved_ids = [entry["id"] for entry in json.loads(store_path.read_text())["jobs"]]
    assert saved_ids.count(job.id) == 1
    assert action_path.read_bytes() == pending_actions

    restarted = CronService(store_path)
    restarted._running = True
    assert {j.id for j in restarted.list_jobs(include_disabled=True)} == set(saved_ids)
    assert action_path.read_bytes() == b""
    persisted = CronService(store_path).list_jobs(include_disabled=True)
    assert len(persisted) == len(saved_ids)
    assert {j.id for j in persisted} == set(saved_ids)


@pytest.mark.asyncio
async def test_start_and_run_job_corrupt_store_recovery_and_running_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # start() reports recovery path with or without backup rename permission
    for rename_denied in (False, True):
        case_dir = tmp_path / f"start_denied_{rename_denied}"
        case_dir.mkdir()
        store_path = _corrupt_store(case_dir)
        service = CronService(store_path)

        with monkeypatch.context() as patch:
            if rename_denied:
                def deny_rename(self: Path, target: Path) -> Path:
                    raise PermissionError("access denied")

                patch.setattr(Path, "rename", deny_rename)

            with pytest.raises(RuntimeError, match="restore jobs.json") as exc_info:
                await service.start()

        message = str(exc_info.value)
        assert str(store_path) in message, rename_denied
        assert not service._running, rename_denied
        if rename_denied:
            assert "Backup rename failed" in message
            assert store_path.read_text(encoding="utf-8") == "{not valid json"
            assert not list(store_path.parent.glob("jobs.json.corrupt-*"))
        else:
            _assert_single_corrupt_backup(store_path)
            backup, = store_path.parent.glob("jobs.json.corrupt-*")
            assert str(backup) in message

    # run_job() restores _running=False when stopped and backs up corrupt store
    stopped_dir = tmp_path / "run_stopped"
    stopped_dir.mkdir()
    store_path = _corrupt_store(stopped_dir)
    service = CronService(store_path)
    with pytest.raises(RuntimeError, match="corrupt.*restore jobs.json"):
        await service.run_job("missing")
    assert service._running is False
    _assert_single_corrupt_backup(store_path)

    # run_job() preserves _running=True when already running
    running_dir = tmp_path / "run_running"
    running_dir.mkdir()
    store_path = _corrupt_store(running_dir)
    service = CronService(store_path)
    service._running = True
    service._arm_timer = lambda: None
    with pytest.raises(RuntimeError, match="corrupt.*restore jobs.json"):
        await service.run_job("missing")
    assert service._running is True
    service.stop()


def test_public_apis_corrupt_store_error_handling(tmp_path: Path) -> None:
    """Public APIs and running ``add_job`` report the corrupt store explicitly
    instead of leaking ``AttributeError`` when the first load fails."""
    api_cases: list[tuple[str, Callable[[CronService], object]]] = [
        ("list_jobs", lambda service: service.list_jobs()),
        ("get_job", lambda service: service.get_job("missing")),
        ("status", lambda service: service.status()),
        ("remove_job", lambda service: service.remove_job("missing")),
        ("enable_job", lambda service: service.enable_job("missing", enabled=False)),
        ("update_job", lambda service: service.update_job("missing", name="new name")),
        ("register_system_job", lambda service: service.register_system_job(_system_job())),
        ("remove_system_job", lambda service: service.remove_system_job("heartbeat")),
    ]
    for api_name, call in api_cases:
        case_dir = tmp_path / f"api_{api_name}"
        case_dir.mkdir()
        store_path = _corrupt_store(case_dir)
        service = CronService(store_path)

        with pytest.raises(RuntimeError, match="corrupt.*restore jobs.json") as exc_info:
            call(service)

        assert str(store_path) in str(exc_info.value), api_name
        _assert_single_corrupt_backup(store_path)

    # Running service add_job also raises a clear error and backs up corrupt store
    add_dir = tmp_path / "running_add"
    add_dir.mkdir()
    store_path = _corrupt_store(add_dir)
    service = CronService(store_path)
    service._running = True
    with pytest.raises(RuntimeError, match="corrupt.*restore jobs.json"):
        service.add_job(
            name="running add",
            schedule=CronSchedule(kind="every", every_ms=60_000),
            message="hello",
            session_key="websocket:chat-1",
            origin_channel="websocket",
            origin_chat_id="chat-1",
        )
    _assert_single_corrupt_backup(store_path)


def test_corrupt_store_offline_add_and_in_memory_snapshot(tmp_path: Path) -> None:
    # Stopped-service add_job appends to action log without loading or backing up corrupt store
    offline_dir = tmp_path / "offline_add"
    offline_dir.mkdir()
    store_path = _corrupt_store(offline_dir)
    service = CronService(store_path)

    job = service.add_job(
        name="offline add",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        session_key="websocket:chat-1",
        origin_channel="websocket",
        origin_chat_id="chat-1",
    )
    assert job.name == "offline add"
    assert store_path.exists()
    assert store_path.read_text(encoding="utf-8") == "{not valid json"
    assert list(store_path.parent.glob("jobs.json.corrupt-*")) == []
    actions = (store_path.parent / "action.jsonl").read_text(encoding="utf-8").splitlines()
    assert len(actions) == 1
    assert json.loads(actions[0])["action"] == "add"

    # Loaded service keeps serving its in-memory snapshot if disk becomes corrupt
    snapshot_dir = tmp_path / "snapshot"
    snapshot_dir.mkdir()
    service, store_path = _seeded_store(snapshot_dir)
    service._load_store()
    assert service._store is not None
    store_path.write_text("{not valid json", encoding="utf-8")

    jobs = service.list_jobs(include_disabled=True)
    assert len(jobs) == 1
    assert jobs[0].name == "Daily Loving Message"

    # A second read after quarantine must still preserve the snapshot instead of wiping to [].
    jobs_second = service.list_jobs(include_disabled=True)
    assert len(jobs_second) == 1
    assert jobs_second[0].name == "Daily Loving Message"

    service._save_store()
    reloaded = CronService(store_path).list_jobs(include_disabled=True)
    assert len(reloaded) == 1
    assert reloaded[0].name == "Daily Loving Message"


def test_transient_os_error_does_not_quarantine_cron_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, store_path = _seeded_store(tmp_path)
    fresh = CronService(store_path)
    original_read = fresh._read_store_bytes
    calls = 0

    def flaky_read() -> bytes:
        nonlocal calls
        if calls == 0:
            calls += 1
            raise PermissionError("transient sharing violation")
        return original_read()

    with monkeypatch.context() as mp:
        mp.setattr(fresh, "_read_store_bytes", flaky_read)
        with pytest.raises(PermissionError, match="transient sharing violation"):
            fresh.list_jobs(include_disabled=True)

    assert store_path.exists()
    assert list(store_path.parent.glob("jobs.json.corrupt-*")) == []
    jobs = fresh.list_jobs(include_disabled=True)
    assert len(jobs) == 1
    assert jobs[0].name == "Daily Loving Message"


@pytest.mark.asyncio
async def test_concurrent_worker_list_jobs_does_not_overwrite_timer_execution(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import threading
    import time as time_mod

    store_path = tmp_path / "cron" / "jobs.json"
    executed: list[str] = []
    timer_in_job = asyncio.Event()
    release_timer = asyncio.Event()

    async def on_job(job: CronJob) -> str:
        executed.append(job.id)
        timer_in_job.set()
        await asyncio.wait_for(release_timer.wait(), timeout=5)
        return "done"

    service = CronService(store_path, on_job=on_job)
    service._running = True
    job = service.add_job(
        name="Due job",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="run",
        session_key="websocket:chat-1",
        origin_channel="websocket",
        origin_chat_id="chat-1",
    )
    job.state.next_run_at_ms = int(time_mod.time() * 1000) - 1000
    service._save_store()
    service._store = None  # Force fresh load on both callers.

    worker_loaded = threading.Event()
    release_worker = threading.Event()
    orig_load_jobs = service._load_jobs
    worker_tid: list[int] = []

    def gated_load_jobs():
        result = orig_load_jobs()
        if worker_tid and threading.get_ident() == worker_tid[0]:
            worker_loaded.set()
            assert release_worker.wait(timeout=5)
        return result

    monkeypatch.setattr(service, "_load_jobs", gated_load_jobs)

    def run_worker():
        worker_tid.append(threading.get_ident())
        service.list_jobs(include_disabled=True)

    thread = threading.Thread(target=run_worker)
    releaser = threading.Timer(0.1, release_worker.set)
    thread.start()
    try:
        assert await asyncio.to_thread(worker_loaded.wait, 5)
        releaser.start()
        timer_task = asyncio.create_task(service._run_timer())
        # Give timer_task a chance to race ahead if _load_store is unsynchronized.
        try:
            await asyncio.wait_for(timer_in_job.wait(), timeout=0.05)
        except TimeoutError:
            pass
        await asyncio.to_thread(thread.join, 5)
        release_timer.set()
        await asyncio.wait_for(timer_task, timeout=5)
    finally:
        releaser.cancel()
        release_worker.set()
        release_timer.set()
        thread.join(timeout=5)
        service.stop()

    assert executed == [job.id]
    persisted = CronService(store_path).get_job(job.id)
    assert persisted is not None
    assert persisted.state.last_status == "ok"
    assert len(persisted.state.run_history) == 1


@pytest.mark.asyncio
async def test_merge_action_write_failure_recovers_without_deadlock_or_clobbering_disk(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import time as time_mod

    # 1. When self._store is None, a transient _merge_action write error must not leave _store_dirty stuck True.
    empty_dir = tmp_path / "cold_start"
    empty_dir.mkdir()
    store_path = empty_dir / "cron" / "jobs.json"
    seed = CronService(store_path)
    seed._running = True
    job_a = seed.add_job(
        name="Seed job",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="run a",
        session_key="websocket:chat-a",
        origin_channel="websocket",
        origin_chat_id="chat-a",
    )
    job_a.state.next_run_at_ms = int(time_mod.time() * 1000) - 1000
    seed._save_store()
    seed.stop()

    # Queue an external CLI action while gateway is not yet loaded.
    cli = CronService(store_path)
    job_b = cli.add_job(
        name="CLI job",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="run b",
        session_key="websocket:chat-b",
        origin_channel="websocket",
        origin_chat_id="chat-b",
    )

    executed: list[str] = []

    async def on_job(job: CronJob) -> str:
        executed.append(job.id)
        return "ok"

    gateway = CronService(store_path, on_job=on_job)
    gateway._running = True
    gateway._arm_timer = lambda: None
    assert gateway._store is None

    fail_once = {"failed": False}
    real_write = gateway._atomic_write

    def flaky_write(path: Path, content: str) -> None:
        if not fail_once["failed"] and path == store_path:
            fail_once["failed"] = True
            raise OSError(errno.ENOSPC, "transient disk full")
        real_write(path, content)

    try:
        with monkeypatch.context() as mp:
            mp.setattr(gateway, "_atomic_write", flaky_write)
            await gateway._run_timer()
            assert fail_once["failed"] is True
            assert gateway._store is None
            assert gateway._store_dirty is False

            # Next tick after disk recovers must merge action.jsonl and execute due job.
            await gateway._run_timer()
    finally:
        gateway.stop()

    assert executed == [job_a.id]
    persisted_ids = {j.id for j in CronService(store_path).list_jobs(include_disabled=True)}
    assert persisted_ids == {job_a.id, job_b.id}

    # 2. When self._store holds a prior snapshot, a transient _merge_action write error
    #    must not mark the stale snapshot dirty and clobber external jobs.json edits.
    warm_dir = tmp_path / "warm_start"
    warm_dir.mkdir()
    warm_path = warm_dir / "cron" / "jobs.json"
    warm_gw = CronService(warm_path, on_job=on_job)
    warm_gw._running = True
    warm_gw._arm_timer = lambda: None
    orig_job = warm_gw.add_job(
        name="Original name",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="keep",
        session_key="websocket:chat-1",
        origin_channel="websocket",
        origin_chat_id="chat-1",
    )
    assert warm_gw._store is not None

    # External editor updates jobs.json directly, and CLI appends an action to action.jsonl.
    raw_disk = json.loads(warm_path.read_text(encoding="utf-8"))
    raw_disk["jobs"][0]["name"] = "Externally edited"
    warm_path.write_text(json.dumps(raw_disk, indent=2), encoding="utf-8")
    added_cli = CronService(warm_path).add_job(
        name="Added via CLI",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="cli",
        session_key="websocket:chat-2",
        origin_channel="websocket",
        origin_chat_id="chat-2",
    )

    fail_warm = {"failed": False}
    real_warm_write = warm_gw._atomic_write

    def flaky_warm_write(path: Path, content: str) -> None:
        if not fail_warm["failed"] and path == warm_path:
            fail_warm["failed"] = True
            raise OSError(errno.ENOSPC, "transient disk full")
        real_warm_write(path, content)

    try:
        with monkeypatch.context() as mp:
            mp.setattr(warm_gw, "_atomic_write", flaky_warm_write)
            await warm_gw._run_timer()
            assert fail_warm["failed"] is True
            assert warm_gw._store_dirty is False

            # Next tick after disk recovers must keep the external edit AND merge the CLI add.
            await warm_gw._run_timer()
    finally:
        warm_gw.stop()

    after_jobs = {j.id: j for j in CronService(warm_path).list_jobs(include_disabled=True)}
    assert set(after_jobs) == {orig_job.id, added_cli.id}
    assert after_jobs[orig_job.id].name == "Externally edited"


def test_corrupt_store_non_dict_entries_nested_fields_and_bad_version_quarantine(
    tmp_path: Path,
) -> None:
    malformed_cases = [
        ("non_dict_job", {"version": 1, "jobs": ["not-a-dict"]}),
        ("bad_nested_schedule", {"version": 1, "jobs": [{"id": "j1", "name": "bad", "schedule": "oops"}]}),
        ("bool_version", {"version": True, "jobs": []}),
        ("string_version", {"version": "1", "jobs": []}),
    ]
    for label, payload in malformed_cases:
        case_dir = tmp_path / label
        store_path = case_dir / "cron" / "jobs.json"
        store_path.parent.mkdir(parents=True)
        store_path.write_text(json.dumps(payload), encoding="utf-8")
        service = CronService(store_path)
        with pytest.raises(RuntimeError, match="corrupt.*restore jobs.json"):
            service.list_jobs(include_disabled=True)
        assert not store_path.exists(), label
        assert len(list(store_path.parent.glob("jobs.json.corrupt-*"))) == 1, label
