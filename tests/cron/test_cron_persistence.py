"""Persistence tests for ``nanobot.cron.service.CronService``.

These tests target the specific failure mode where a corrupt or partially
written ``jobs.json`` would silently turn into an empty job list on the next
start, deleting every scheduled job.  See ``fix(cron): atomic write for
jobs.json + don't silently overwrite corrupt store``.
"""

from __future__ import annotations

import errno
import json
from pathlib import Path
from typing import Callable

import pytest
from agent.session_helpers import run_cron_job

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
    real_write_text = Path.write_text

    def fail_cleanup(path: Path, *args, **kwargs):
        if path == action_path:
            raise OSError("simulated action log cleanup failure")
        return real_write_text(path, *args, **kwargs)

    gateway = CronService(store_path)
    gateway._running = True
    with monkeypatch.context() as patch:
        patch.setattr(Path, "write_text", fail_cleanup)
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
        await run_cron_job(service, "missing")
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
        await run_cron_job(service, "missing")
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


def test_busy_snapshot_is_not_quarantined_as_corrupt(tmp_path: Path, monkeypatch) -> None:
    service, path = _seeded_store(tmp_path)
    expected = path.read_bytes()

    def busy(path: Path) -> bytes:
        raise PermissionError(errno.EACCES, "sharing violation", path)

    with monkeypatch.context() as patch:
        patch.setattr("nanobot.cron.service.read_atomic_bytes", busy)
        assert service.list_jobs(include_disabled=True)[0].name == "Daily Loving Message"
        with pytest.raises(RuntimeError, match="Could not read cron store"):
            CronService(path).list_jobs()

    assert path.read_bytes() == expected
    assert not list(path.parent.glob("jobs.json.corrupt-*"))
    assert CronService(path).list_jobs(include_disabled=True)[0].name == "Daily Loving Message"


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
