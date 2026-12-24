from __future__ import annotations

import asyncio
import errno
import json
import threading
import time
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

import pytest
from agent.session_helpers import run_cron_job

from nanobot.cron.service import CronJobSkippedError, CronService
from nanobot.cron.session_delivery import origin_delivery_context
from nanobot.cron.types import CronJob, CronJobState, CronPayload, CronSchedule
from nanobot.runtime_context import RUNTIME_CONTEXT_INPUT_META


async def _wait_until(predicate, *, timeout: float = 1.0, interval: float = 0.01) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(interval)
    assert predicate()


def _bound_chat(chat_id: str = "chat-1") -> dict[str, str]:
    return {
        "session_key": f"websocket:{chat_id}",
        "origin_channel": "websocket",
        "origin_chat_id": chat_id,
    }


def _dream_job(every_ms: int) -> CronJob:
    return CronJob(
        id="dream",
        name="dream",
        schedule=CronSchedule(kind="every", every_ms=every_ms),
        payload=CronPayload(kind="system_event"),
    )


def _write_jobs_store(store_path: Path, jobs: list[dict]) -> None:
    store_path.parent.mkdir(parents=True, exist_ok=True)
    store_path.write_text(json.dumps({"version": 1, "jobs": jobs}), encoding="utf-8")


def test_load_jobs_deserialization_and_coercion(tmp_path) -> None:
    snake_store = tmp_path / "snake" / "cron" / "jobs.json"
    _write_jobs_store(
        snake_store,
        [{
            "id": "j1",
            "name": "t",
            "enabled": True,
            "schedule": {"kind": "every", "every_ms": 60_000},
            "payload": {
                "kind": "agent_turn",
                "message": "hi",
                "session_key": "websocket:chat-1",
            },
            "state": {
                "run_history": [
                    {"run_at_ms": 1000, "status": "ok", "duration_ms": 12},
                ],
            },
            "created_at_ms": 0,
            "updated_at_ms": 0,
        }],
    )
    jobs = CronService(snake_store)._load_jobs().jobs
    assert jobs[0].schedule.every_ms == 60_000
    assert jobs[0].payload.session_key == "websocket:chat-1"
    assert jobs[0].state.run_history[0].run_at_ms == 1000
    assert jobs[0].state.run_history[0].duration_ms == 12

    with pytest.raises(TypeError):
        CronJob.from_dict({
            "id": "j1",
            "name": "t",
            "state": {"run_history": [None]},
        })

    coerce_store = tmp_path / "coerce" / "cron" / "jobs.json"
    _write_jobs_store(
        coerce_store,
        [{
            "id": "j1",
            "name": "t",
            "enabled": True,
            "schedule": {"kind": "every", "everyMs": "60000"},
            "payload": {
                "kind": "agent_turn",
                "message": "hi",
                "sessionKey": "websocket:chat-1",
            },
            "state": {
                "nextRunAtMs": "100",
                "lastRunAtMs": "50",
            },
            "createdAtMs": 0,
            "updatedAtMs": 0,
        }],
    )
    coerced_jobs = CronService(coerce_store)._load_jobs().jobs
    assert coerced_jobs[0].schedule.every_ms == 60_000
    assert coerced_jobs[0].state.next_run_at_ms == 100
    assert coerced_jobs[0].state.last_run_at_ms == 50

    null_ms_store = tmp_path / "null_ms" / "cron" / "jobs.json"
    _write_jobs_store(
        null_ms_store,
        [{
            "id": "j1",
            "name": "t",
            "enabled": True,
            "schedule": {"kind": "every", "everyMs": 60_000},
            "payload": {
                "kind": "agent_turn",
                "message": "hi",
                "sessionKey": "websocket:chat-1",
            },
            "state": {
                "runHistory": [
                    {"runAtMs": None, "status": "ok", "durationMs": None},
                ],
            },
            "createdAtMs": None,
            "updatedAtMs": None,
        }],
    )
    null_ms_jobs = CronService(null_ms_store)._load_jobs().jobs
    assert null_ms_jobs[0].state.run_history[0].run_at_ms == 0
    assert null_ms_jobs[0].state.run_history[0].duration_ms == 0
    assert null_ms_jobs[0].state.run_history[0].status == "ok"
    assert null_ms_jobs[0].created_at_ms == 0
    assert null_ms_jobs[0].updated_at_ms == 0

    null_elem_store = tmp_path / "null_elem" / "cron" / "jobs.json"
    _write_jobs_store(
        null_elem_store,
        [{
            "id": "j1",
            "name": "t",
            "enabled": True,
            "schedule": {"kind": "every", "everyMs": 60_000},
            "payload": {
                "kind": "agent_turn",
                "message": "hi",
                "sessionKey": "websocket:chat-1",
            },
            "state": {
                "runHistory": [
                    None,
                    {"runAtMs": 1, "status": "ok", "durationMs": 2},
                ],
            },
        }],
    )
    null_elem_jobs = CronService(null_elem_store)._load_jobs().jobs
    assert len(null_elem_jobs[0].state.run_history) == 1
    assert null_elem_jobs[0].state.run_history[0].run_at_ms == 1
    assert null_elem_jobs[0].state.run_history[0].status == "ok"


@pytest.mark.asyncio
async def test_offline_add_and_edit_survive_gateway_restart(tmp_path) -> None:
    path = tmp_path / "cron/jobs.json"
    offline = CronService(path)
    schedule = CronSchedule(kind="every", every_ms=60_000)
    normal = offline.add_job("Reminder", schedule, "Stretch", **_bound_chat())
    check = offline.add_job("CI", schedule, "Check CI", **_bound_chat())
    offline.update_job(check.id, message="Check builds")

    gateway = CronService(path)
    await gateway.start()
    try:
        due = gateway.get_job(check.id).state.next_run_at_ms
    finally:
        await gateway.aclose()
    restarted = CronService(path)
    assert restarted.get_job(normal.id).payload.message == "Stretch"
    saved = restarted.get_job(check.id)
    assert saved.payload.message == "Check builds"
    assert saved.state.next_run_at_ms == due


def test_add_job_schedule_validation_timezone_and_run_record(tmp_path) -> None:
    tz_bad_service = CronService(tmp_path / "tz_bad" / "cron" / "jobs.json")
    with pytest.raises(ValueError, match="unknown timezone 'America/Vancovuer'"):
        tz_bad_service.add_job(
            name="tz typo",
            schedule=CronSchedule(kind="cron", expr="0 9 * * *", tz="America/Vancovuer"),
            message="hello",
        )
    assert tz_bad_service.list_jobs(include_disabled=True) == []

    tz_ok_service = CronService(tmp_path / "tz_ok" / "cron" / "jobs.json")
    job = tz_ok_service.add_job(
        name="tz ok",
        schedule=CronSchedule(kind="cron", expr="0 9 * * *", tz="America/Vancouver"),
        message="hello",
        **_bound_chat(),
    )
    assert job.schedule.tz == "America/Vancouver"
    assert job.state.next_run_at_ms is not None

    for idx, expr in enumerate([None, "", "   "]):
        case_service = CronService(tmp_path / f"missing_expr_{idx}" / "cron" / "jobs.json")
        with pytest.raises(ValueError, match="requires a non-empty 'expr'"):
            case_service.add_job(
                name="missing expression",
                schedule=CronSchedule(kind="cron", expr=expr),
                message="hello",
            )
        assert case_service.list_jobs(include_disabled=True) == [], f"expr={expr!r}"

    for idx, every_ms in enumerate([None, 0, -60_000]):
        case_service = CronService(tmp_path / f"bad_every_{idx}" / "cron" / "jobs.json")
        with pytest.raises(ValueError, match="requires a positive 'every_ms'"):
            case_service.add_job(
                name="never runs",
                schedule=CronSchedule(kind="every", every_ms=every_ms),
                message="hello",
                **_bound_chat(),
            )
        assert case_service.list_jobs(include_disabled=True) == [], f"every_ms={every_ms!r}"

    bad_expr_service = CronService(tmp_path / "bad_expr" / "cron" / "jobs.json")
    with pytest.raises(ValueError, match="invalid cron expression"):
        bad_expr_service.add_job(
            name="bad expression",
            schedule=CronSchedule(kind="cron", expr="not a cron expression"),
            message="hello",
        )
    assert bad_expr_service.list_jobs(include_disabled=True) == []

    run_record_root = tmp_path / "run_record"
    run_record_service = CronService(run_record_root / "cron" / "jobs.json")
    run_record_service.write_run_record("job:1", {"status": "queued"})
    record_path = run_record_root / "cron" / "runs" / "job_1.json"
    record = json.loads(record_path.read_text(encoding="utf-8"))
    assert record["run_id"] == "job:1"
    assert record["status"] == "queued"
    assert record["updated_at_ms"] > 0


@pytest.mark.asyncio
async def test_unbound_and_malformed_agent_jobs_are_disabled(tmp_path) -> None:
    called: list[str] = []

    async def on_job(job):
        called.append(job.id)

    add_service = CronService(tmp_path / "add_unbound" / "cron" / "jobs.json", on_job=on_job)
    added = add_service.add_job(
        name="unbound",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
    )
    assert added.enabled is False
    assert added.state.next_run_at_ms is None
    assert added.state.last_status == "error"
    assert "missing bound session delivery context" in (added.state.last_error or "")
    assert await run_cron_job(add_service, added.id, force=True) is False
    assert called == []

    load_unbound_store = tmp_path / "load_unbound" / "cron" / "jobs.json"
    _write_jobs_store(
        load_unbound_store,
        [{
            "id": "unbound-1",
            "name": "Unbound reminder",
            "enabled": True,
            "schedule": {"kind": "every", "everyMs": 60_000},
            "payload": {
                "kind": "agent_turn",
                "message": "check status",
            },
            "state": {"nextRunAtMs": 1},
            "createdAtMs": 1,
            "updatedAtMs": 1,
        }],
    )
    loaded_unbound = CronService(load_unbound_store).get_job("unbound-1")
    assert loaded_unbound is not None
    assert loaded_unbound.enabled is False
    assert loaded_unbound.state.next_run_at_ms is None
    assert loaded_unbound.state.last_status == "error"
    assert "missing bound session delivery context" in (loaded_unbound.state.last_error or "")

    bad_legacy_store = tmp_path / "bad_legacy" / "cron" / "jobs.json"
    _write_jobs_store(
        bad_legacy_store,
        [{
            "id": "legacy-bad",
            "name": "Broken legacy",
            "enabled": True,
            "schedule": {"kind": "every", "everyMs": 60_000},
            "payload": {
                "kind": "agent_turn",
                "message": "check status",
                "deliver": True,
            },
            "state": {"nextRunAtMs": 123},
            "createdAtMs": 1,
            "updatedAtMs": 1,
        }],
    )
    loaded_bad = CronService(bad_legacy_store).get_job("legacy-bad")
    assert loaded_bad is not None
    assert loaded_bad.enabled is False
    assert loaded_bad.state.next_run_at_ms is None
    assert loaded_bad.state.last_status == "error"
    assert "missing channel/to" in (loaded_bad.state.last_error or "")
    assert loaded_bad.payload.deliver is False


def test_delivery_context_migration_and_session_binding(tmp_path) -> None:
    meta = {"slack": {"thread_ts": "1234567890.123456", "channel_type": "channel"}}

    add_service = CronService(tmp_path / "add_migrate" / "cron" / "jobs.json")
    migrated = add_service.add_job(
        name="thread test",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        deliver=True,
        channel="slack",
        to="C123",
        channel_meta=meta,
        session_key="slack:C123:1234567890.123456",
    )
    assert migrated.payload.deliver is False
    assert migrated.payload.channel is None
    assert migrated.payload.to is None
    assert migrated.payload.channel_meta == {}
    assert migrated.payload.session_key == "slack:C123:1234567890.123456"
    assert migrated.payload.origin_channel == "slack"
    assert migrated.payload.origin_chat_id == "C123"
    assert migrated.payload.origin_metadata == meta

    reloaded = add_service.get_job(migrated.id)
    assert reloaded is not None
    assert reloaded.payload.channel_meta == {}
    assert reloaded.payload.session_key == "slack:C123:1234567890.123456"
    assert reloaded.payload.origin_channel == "slack"
    assert reloaded.payload.origin_chat_id == "C123"
    assert reloaded.payload.origin_metadata == meta

    load_store = tmp_path / "load_migrate" / "cron" / "jobs.json"
    _write_jobs_store(
        load_store,
        [{
            "id": "legacy-1",
            "name": "Legacy reminder",
            "enabled": True,
            "schedule": {"kind": "every", "everyMs": 60_000},
            "payload": {
                "kind": "agent_turn",
                "message": "check status",
                "deliver": True,
                "channel": "telegram",
                "to": "user-1",
                "channelMeta": {
                    "message_thread_id": 42,
                    RUNTIME_CONTEXT_INPUT_META: [
                        {"source": "webui_quote", "content": "stale quote"}
                    ],
                },
                "sessionKey": "telegram:user-1:topic:42",
            },
            "state": {},
            "createdAtMs": 1,
            "updatedAtMs": 1,
        }],
    )
    loaded_legacy = CronService(load_store).get_job("legacy-1")
    assert loaded_legacy is not None
    assert loaded_legacy.payload.session_key == "telegram:user-1:topic:42"
    assert loaded_legacy.payload.origin_channel == "telegram"
    assert loaded_legacy.payload.origin_chat_id == "user-1"
    assert loaded_legacy.payload.origin_metadata == {"message_thread_id": 42}
    assert loaded_legacy.payload.deliver is False
    assert loaded_legacy.payload.channel is None
    assert loaded_legacy.payload.to is None
    assert loaded_legacy.payload.channel_meta == {}

    list_service = CronService(tmp_path / "list_bound" / "cron" / "jobs.json")
    schedule = CronSchedule(kind="every", every_ms=60_000)
    bound_job = list_service.add_job(
        name="Bound",
        schedule=schedule,
        message="new bound job",
        session_key="websocket:chat-1",
        origin_channel="websocket",
        origin_chat_id="chat-1",
    )
    migrated_job = list_service.add_job(
        name="Legacy same session",
        schedule=schedule,
        message="legacy job",
        deliver=True,
        channel="websocket",
        to="chat-1",
        session_key="websocket:chat-1",
    )
    assert list_service.list_bound_cron_jobs_for_session("websocket:chat-1") == [
        bound_job,
        migrated_job,
    ]

    origin_root = tmp_path / "origin_preserve"
    origin_service = CronService(origin_root / "cron" / "jobs.json")
    origin_job = origin_service.add_job(
        name="bound thread",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        session_key="slack:C123:1234567890.123456",
        origin_channel="slack",
        origin_chat_id="C123",
        origin_metadata=meta,
    )
    assert origin_job.payload.origin_channel == "slack"
    assert origin_job.payload.origin_chat_id == "C123"
    assert origin_job.payload.origin_metadata == meta

    raw_action = json.loads((origin_root / "cron" / "action.jsonl").read_text(encoding="utf-8"))
    action_payload = raw_action["params"]["payload"]
    assert action_payload["origin_channel"] == "slack"
    assert action_payload["origin_chat_id"] == "C123"
    assert action_payload["origin_metadata"] == meta

    reloaded_origin = origin_service.get_job(origin_job.id)
    assert reloaded_origin is not None
    assert reloaded_origin.payload.origin_channel == "slack"
    assert reloaded_origin.payload.origin_chat_id == "C123"
    assert reloaded_origin.payload.origin_metadata == meta


@pytest.mark.asyncio
async def test_start_heals_runtime_context_and_persists_origin_metadata(tmp_path) -> None:
    heal_root = tmp_path / "heal"
    heal_store = heal_root / "cron" / "jobs.json"
    external = CronService(heal_store)
    queued_job = external.add_job(
        name="quoted reminder",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="remember this",
        origin_metadata={"webui": True},
        **_bound_chat("quoted"),
    )
    action_path = heal_root / "cron" / "action.jsonl"
    action = json.loads(action_path.read_text(encoding="utf-8"))
    action["params"]["payload"]["origin_metadata"][RUNTIME_CONTEXT_INPUT_META] = [
        {"source": "webui_quote", "content": "quoted reply"}
    ]
    action_path.write_text(json.dumps(action), encoding="utf-8")

    owner = CronService(heal_store)
    await owner.start()
    try:
        loaded = owner.get_job(queued_job.id)
        assert loaded is not None
        assert loaded.payload.origin_metadata == {"webui": True}
        raw = json.loads(heal_store.read_text(encoding="utf-8"))
        assert raw["jobs"][0]["payload"]["originMetadata"] == {"webui": True}
    finally:
        owner.stop()

    reload_store = tmp_path / "reload" / "cron" / "jobs.json"
    service = CronService(reload_store)
    await service.start()
    meta = {"slack": {"thread_ts": "1234567890.123456", "channel_type": "channel"}}
    try:
        job = service.add_job(
            name="thread test",
            schedule=CronSchedule(kind="every", every_ms=60_000),
            message="hello",
            deliver=True,
            channel="slack",
            to="C123",
            channel_meta=meta,
            session_key="slack:C123:1234567890.123456",
            origin_channel="slack",
            origin_chat_id="C123",
            origin_metadata=meta,
        )
    finally:
        service.stop()

    raw_reload = json.loads(reload_store.read_text(encoding="utf-8"))
    payload = raw_reload["jobs"][0]["payload"]
    assert payload["deliver"] is False
    assert payload["channel"] is None
    assert payload["to"] is None
    assert payload["channelMeta"] == {}
    assert payload["sessionKey"] == "slack:C123:1234567890.123456"
    assert payload["originChannel"] == "slack"
    assert payload["originChatId"] == "C123"
    assert payload["originMetadata"] == meta

    reloaded = CronService(reload_store).get_job(job.id)
    assert reloaded is not None
    assert reloaded.payload.channel_meta == {}
    assert reloaded.payload.session_key == "slack:C123:1234567890.123456"
    assert reloaded.payload.origin_channel == "slack"
    assert reloaded.payload.origin_chat_id == "C123"
    assert reloaded.payload.origin_metadata == meta


@pytest.mark.asyncio
async def test_run_history_outcomes_trimming_and_persistence(tmp_path) -> None:
    ok_store = tmp_path / "ok" / "cron" / "jobs.json"
    ok_service = CronService(ok_store, on_job=lambda _: asyncio.sleep(0))
    ok_job = ok_service.add_job(
        name="hist",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        **_bound_chat(),
    )
    await run_cron_job(ok_service, ok_job.id)

    loaded_ok = ok_service.get_job(ok_job.id)
    assert loaded_ok is not None
    assert len(loaded_ok.state.run_history) == 1
    rec = loaded_ok.state.run_history[0]
    assert rec.status == "ok"
    assert rec.duration_ms >= 0
    assert rec.error is None

    raw = json.loads(ok_store.read_text())
    history = raw["jobs"][0]["state"]["runHistory"]
    assert len(history) == 1
    assert history[0]["status"] == "ok"
    assert "runAtMs" in history[0]
    assert "durationMs" in history[0]

    reloaded_ok = CronService(ok_store).get_job(ok_job.id)
    assert reloaded_ok is not None
    assert len(reloaded_ok.state.run_history) == 1
    assert reloaded_ok.state.run_history[0].status == "ok"

    async def fail(_):
        raise RuntimeError("boom")

    async def skip(_):
        raise CronJobSkippedError("missing session binding")

    async def cancel(_):
        raise asyncio.CancelledError("turn cancelled")

    outcome_cases = [
        ("fail", fail, "error", "boom", False),
        ("skip", skip, "skipped", "missing session binding", False),
        ("cancel", cancel, "error", "turn cancelled", True),
    ]
    for name, callback, expected_status, expected_error, check_next_run in outcome_cases:
        case_store = tmp_path / name / "cron" / "jobs.json"
        service = CronService(case_store, on_job=callback)
        job = service.add_job(
            name=name,
            schedule=CronSchedule(kind="every", every_ms=60_000),
            message="hello",
            **_bound_chat(),
        )
        assert await run_cron_job(service, job.id) is True, name
        loaded = service.get_job(job.id)
        assert loaded is not None, name
        assert loaded.state.last_status == expected_status, name
        assert loaded.state.last_error == expected_error, name
        assert len(loaded.state.run_history) == 1, name
        assert loaded.state.run_history[0].status == expected_status, name
        assert loaded.state.run_history[0].error == expected_error, name
        if check_next_run:
            assert loaded.state.next_run_at_ms is not None, name

    trim_service = CronService(tmp_path / "trim" / "cron" / "jobs.json", on_job=lambda _: asyncio.sleep(0))
    trim_job = trim_service.add_job(
        name="trim",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        **_bound_chat(),
    )
    for _ in range(25):
        await run_cron_job(trim_service, trim_job.id)
    loaded_trim = trim_service.get_job(trim_job.id)
    assert loaded_trim is not None
    assert len(loaded_trim.state.run_history) == CronService._MAX_RUN_HISTORY


@pytest.mark.asyncio
async def test_manual_run_service_state_and_callback_reload(tmp_path) -> None:
    disabled_service = CronService(
        tmp_path / "disabled" / "cron" / "jobs.json",
        on_job=lambda _: asyncio.sleep(0),
    )
    disabled_job = disabled_service.add_job(
        name="disabled",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        **_bound_chat(),
    )
    disabled_service.enable_job(disabled_job.id, enabled=False)
    assert await run_cron_job(disabled_service, disabled_job.id) is False
    assert disabled_service._running is False

    running_service = CronService(
        tmp_path / "running" / "cron" / "jobs.json",
        on_job=lambda _: asyncio.sleep(0),
    )
    running_service._running = True
    running_job = running_service.add_job(
        name="manual",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        **_bound_chat(),
    )
    try:
        assert await run_cron_job(running_service, running_job.id, force=True) is True
        assert running_service._running is True
    finally:
        running_service.stop()

    reload_store = tmp_path / "callback_reload" / "cron" / "jobs.json"

    async def on_job(_job) -> None:
        reload_service.list_jobs(include_disabled=True)
        await asyncio.sleep(0)

    reload_service = CronService(reload_store, on_job=on_job)
    reload_job = reload_service.add_job(
        name="manual",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        **_bound_chat(),
    )
    assert await run_cron_job(reload_service, reload_job.id) is True
    state = json.loads(reload_store.read_text())["jobs"][0]["state"]
    assert state["lastStatus"] == "ok"
    assert state["lastError"] is None
    assert len(state["runHistory"]) == 1
    assert state["runHistory"][0]["status"] == "ok"


@pytest.mark.asyncio
async def test_overlapping_manual_runs_and_stop_during_execution(tmp_path) -> None:
    overlap_store = tmp_path / "overlap" / "cron" / "jobs.json"
    entered = [asyncio.Event(), asyncio.Event()]
    release = [asyncio.Event(), asyncio.Event()]
    call_count = 0

    async def on_overlap(_job) -> None:
        nonlocal call_count
        call_index = call_count
        call_count += 1
        entered[call_index].set()
        await release[call_index].wait()

    overlap_service = CronService(overlap_store, on_job=on_overlap)
    jobs = [
        overlap_service.add_job(
            name=f"manual-{index}",
            schedule=CronSchedule(kind="every", every_ms=60_000),
            message="hello",
            **_bound_chat(str(index)),
        )
        for index in range(2)
    ]

    first = asyncio.create_task(run_cron_job(overlap_service, jobs[0].id))
    await entered[0].wait()
    second = asyncio.create_task(run_cron_job(overlap_service, jobs[1].id))
    try:
        await entered[1].wait()
        release[0].set()
        assert await first is True
        assert overlap_service._running is False

        release[1].set()
        assert await second is True
        assert overlap_service._running is False
        assert overlap_service._timer_task is None

        states = {
            item["name"]: item["state"]
            for item in json.loads(overlap_store.read_text())["jobs"]
        }
        assert states["manual-0"]["lastStatus"] == "ok"
        assert states["manual-1"]["lastStatus"] == "ok"
    finally:
        release[0].set()
        release[1].set()
        await asyncio.gather(first, second, return_exceptions=True)
        overlap_service.stop()

    stop_store = tmp_path / "stop_during" / "cron" / "jobs.json"
    stop_entered = asyncio.Event()
    stop_release = asyncio.Event()

    async def on_stop_job(_job) -> None:
        stop_entered.set()
        await stop_release.wait()

    stop_service = CronService(stop_store, on_job=on_stop_job)
    stop_job = stop_service.add_job(
        name="manual-stop",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        **_bound_chat(),
    )
    await stop_service.start()

    run = asyncio.create_task(run_cron_job(stop_service, stop_job.id))
    try:
        await stop_entered.wait()
        stop_service.stop()
        stop_release.set()

        assert await run is True
        assert stop_service._running is False
        assert stop_service._timer_task is None
    finally:
        stop_release.set()
        await asyncio.gather(run, return_exceptions=True)
        stop_service.stop()


def test_system_job_protection_and_retirement(tmp_path) -> None:
    protect_service = CronService(tmp_path / "protect" / "cron" / "jobs.json")
    protect_service.register_system_job(CronJob(
        id="dream",
        name="dream",
        schedule=CronSchedule(kind="cron", expr="0 */2 * * *", tz="UTC"),
        payload=CronPayload(kind="system_event"),
    ))
    assert protect_service.remove_job("dream") == "protected"
    assert protect_service.get_job("dream") is not None

    retire_store = tmp_path / "retire" / "cron" / "jobs.json"
    retire_service = CronService(retire_store)
    retire_service.register_system_job(CronJob(
        id="heartbeat",
        name="heartbeat",
        schedule=CronSchedule(kind="every", every_ms=1_800_000, tz="UTC"),
        payload=CronPayload(kind="system_event"),
    ))
    assert retire_service.get_job("heartbeat") is not None
    assert retire_service.remove_system_job("heartbeat") is True
    assert retire_service.get_job("heartbeat") is None
    assert CronService(retire_store).get_job("heartbeat") is None
    assert retire_service.remove_system_job("heartbeat") is False

    other = CronService(retire_store)
    other.register_system_job(CronJob(
        id="dream",
        name="dream",
        schedule=CronSchedule(kind="cron", expr="0 */2 * * *", tz="UTC"),
        payload=CronPayload(kind="system_event"),
    ))
    assert other.remove_job("dream") == "protected"

    missing_store = tmp_path / "missing" / "cron" / "jobs.json"
    assert CronService(missing_store).remove_system_job("heartbeat") is False
    assert not missing_store.exists()


@pytest.mark.asyncio
async def test_scheduler_subsecond_and_external_add_execution(tmp_path) -> None:
    empty_store = tmp_path / "empty_start" / "cron" / "jobs.json"
    empty_called: list[str] = []

    async def on_empty_job(job):
        empty_called.append(job.name)

    empty_service = CronService(empty_store, on_job=on_empty_job, max_sleep_ms=40)
    await empty_service.start()
    try:
        assert len(empty_service.list_jobs()) == 0
        CronService(empty_store).add_job(
            name="hist",
            schedule=CronSchedule(kind="every", every_ms=40),
            message="hello",
            **_bound_chat(),
        )
        assert len(empty_service.list_jobs()) == 1
        await _wait_until(lambda: bool(empty_called), timeout=3.0)
        assert len(empty_called) != 0
    finally:
        empty_service.stop()

    fast_store = tmp_path / "subsecond" / "cron" / "jobs.json"
    fast_called: list[str] = []

    async def on_fast_job(job):
        fast_called.append(job.name)

    fast_service = CronService(fast_store, on_job=on_fast_job, max_sleep_ms=5000)
    fast_service.add_job(
        name="fast",
        schedule=CronSchedule(kind="every", every_ms=40),
        message="hello",
        **_bound_chat(),
    )
    await fast_service.start()
    try:
        await _wait_until(lambda: bool(fast_called), timeout=3.0)
        assert fast_called
    finally:
        fast_service.stop()

    pickup_store = tmp_path / "pickup" / "cron" / "jobs.json"
    pickup_called: list[str] = []

    async def on_pickup_job(job):
        pickup_called.append(job.name)

    pickup_service = CronService(pickup_store, on_job=on_pickup_job, max_sleep_ms=40)
    pickup_service.add_job(
        name="heartbeat",
        schedule=CronSchedule(kind="every", every_ms=40),
        message="tick",
        **_bound_chat("heartbeat"),
    )
    await pickup_service.start()
    try:
        await asyncio.sleep(0.02)
        CronService(pickup_store).add_job(
            name="external",
            schedule=CronSchedule(kind="every", every_ms=40),
            message="ping",
            **_bound_chat("external"),
        )
        await _wait_until(lambda: "external" in pickup_called, timeout=3.0)
        assert "external" in pickup_called
    finally:
        pickup_service.stop()


@pytest.mark.asyncio
async def test_running_service_external_disable_and_add_during_exec(tmp_path) -> None:
    disable_store = tmp_path / "ext_disable" / "cron" / "jobs.json"
    disable_called: list[str] = []

    async def on_disable_job(job) -> None:
        disable_called.append(job.id)

    disable_service = CronService(disable_store, on_job=on_disable_job)
    disable_job = disable_service.add_job(
        name="external-disable",
        schedule=CronSchedule(kind="every", every_ms=60),
        message="hello",
        **_bound_chat(),
    )
    await disable_service.start()
    try:
        updated = CronService(disable_store).enable_job(disable_job.id, enabled=False)
        assert updated is not None
        assert updated.enabled is False
        await asyncio.sleep(0.15)
        assert disable_called == []
    finally:
        disable_service.stop()

    exec_store = tmp_path / "add_during_exec" / "cron" / "jobs.json"
    run_once = True

    async def on_exec_job(job):
        nonlocal run_once
        if run_once:
            service2 = CronService(exec_store, on_job=lambda x: asyncio.sleep(0))
            service2.add_job(
                name="test",
                schedule=CronSchedule(kind="every", every_ms=60),
                message="tick",
                **_bound_chat("test"),
            )
            run_once = False

    exec_service = CronService(exec_store, on_job=on_exec_job, max_sleep_ms=40)
    exec_service.add_job(
        name="heartbeat",
        schedule=CronSchedule(kind="every", every_ms=40),
        message="tick",
        **_bound_chat("heartbeat"),
    )
    assert len(exec_service.list_jobs()) == 1
    await exec_service.start()
    try:
        await _wait_until(lambda: len(exec_service.list_jobs()) == 2, timeout=3.0)
        jobs = exec_service.list_jobs()
        assert len(jobs) == 2
        assert "test" in [j.name for j in jobs]
    finally:
        exec_service.stop()


@pytest.mark.asyncio
async def test_external_mutations_preserve_history_and_concurrent_adds(tmp_path) -> None:
    hist_store = tmp_path / "ext_hist" / "cron" / "jobs.json"
    hist_service = CronService(hist_store, on_job=lambda _: asyncio.sleep(0))
    hist_job = hist_service.add_job(
        name="history",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        **_bound_chat(),
    )
    await run_cron_job(hist_service, hist_job.id, force=True)

    updated = CronService(hist_store).enable_job(hist_job.id, enabled=False)
    assert updated is not None

    fresh = CronService(hist_store)
    loaded = fresh.get_job(hist_job.id)
    assert loaded is not None
    assert loaded.state.run_history
    assert loaded.state.run_history[0].status == "ok"
    fresh._running = True
    fresh._save_store()

    stale_store = tmp_path / "stale_remove" / "cron" / "jobs.json"
    schedule = CronSchedule(kind="every", every_ms=60_000)
    service_a = CronService(stale_store)
    service_b = CronService(stale_store)

    first = service_a.add_job(
        name="first",
        schedule=schedule,
        message="first",
        **_bound_chat("first"),
    )
    assert [job.name for job in service_b.list_jobs(include_disabled=True)] == ["first"]

    service_a.add_job(
        name="second",
        schedule=schedule,
        message="second",
        **_bound_chat("second"),
    )
    assert service_b.remove_job(first.id) == "removed"
    assert [job.name for job in CronService(stale_store).list_jobs(include_disabled=True)] == ["second"]


@pytest.mark.asyncio
async def test_save_store_failure_retries_without_replaying_job(tmp_path, monkeypatch):
    store_path = tmp_path / "cron" / "jobs.json"
    calls: list[str] = []
    arm_calls: list[str] = []

    async def on_job(job):
        calls.append(job.id)

    service = CronService(store_path, on_job=on_job)
    service._running = True
    service._load_store()

    def arm_spy() -> None:
        arm_calls.append("arm")

    monkeypatch.setattr(service, "_arm_timer", arm_spy)

    job = service.add_job(
        name="persist-failure",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        **_bound_chat(),
    )
    job.state.next_run_at_ms = max(1, int(time.time() * 1000) - 1_000)
    service._save_store()
    arm_calls.clear()

    real_atomic_write = service._atomic_write
    save_attempts = 0
    writes_fail = True

    def flaky_atomic_write(path: Path, content: str) -> None:
        nonlocal save_attempts, writes_fail
        save_attempts += 1
        if writes_fail:
            raise OSError("disk full")
        real_atomic_write(path, content)

    monkeypatch.setattr(service, "_atomic_write", flaky_atomic_write)
    await service._on_timer()
    assert arm_calls == ["arm"], "scheduler must re-arm without waiting for the child"
    with pytest.raises(OSError, match="disk full"):
        await service._checks[job.id]
    assert arm_calls == ["arm", "arm"], "scheduler must re-arm after a failed save"
    assert service._active_executions == 0
    assert calls == [job.id]
    assert service._store_dirty is True
    loaded = service.get_job(job.id)
    assert loaded is not None
    assert loaded.state.last_run_at_ms is not None

    with pytest.raises(OSError, match="disk full"):
        await run_cron_job(service, job.id, force=True)
    assert calls == [job.id]

    writes_fail = False
    await service._on_timer()

    assert calls == [job.id]
    assert arm_calls == ["arm"] * 4
    assert save_attempts == 3
    assert service._store_dirty is False

    persisted = CronService(store_path).get_job(job.id)
    assert persisted is not None
    assert persisted.state.last_run_at_ms is not None
    assert persisted.state.next_run_at_ms is not None
    assert persisted.state.next_run_at_ms > persisted.state.last_run_at_ms


@pytest.mark.asyncio
async def test_timer_execution_resists_stale_list_jobs_reload(tmp_path) -> None:
    tick_store = tmp_path / "direct_tick" / "cron" / "jobs.json"
    calls: list[str] = []

    async def on_tick_job(job):
        calls.append(job.id)
        tick_service.list_jobs(include_disabled=True)
        await asyncio.sleep(0)

    tick_service = CronService(tick_store, on_job=on_tick_job)
    tick_service._running = True
    tick_service._load_store()
    tick_service._arm_timer = lambda: None

    tick_job = tick_service.add_job(
        name="race",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        **_bound_chat(),
    )
    tick_job.state.next_run_at_ms = max(1, int(time.time() * 1000) - 1_000)
    tick_service._save_store()

    await tick_service._on_timer()
    await asyncio.gather(*tick_service._checks.values())
    await tick_service._on_timer()
    assert not tick_service._checks

    assert calls == [tick_job.id]
    loaded = tick_service.get_job(tick_job.id)
    assert loaded is not None
    assert loaded.state.last_run_at_ms is not None
    assert loaded.state.next_run_at_ms is not None
    assert loaded.state.next_run_at_ms > loaded.state.last_run_at_ms

    loop_store = tmp_path / "loop_tick" / "cron" / "jobs.json"
    execution_count = 0

    async def on_job_that_lists(job):
        nonlocal execution_count
        execution_count += 1
        loop_service.list_jobs()

    loop_service = CronService(loop_store, on_job=on_job_that_lists, max_sleep_ms=30)
    await loop_service.start()
    try:
        now_ms = int(time.time() * 1000)
        for name in ("job-a", "job-b"):
            loop_service.add_job(
                name=name,
                schedule=CronSchedule(kind="every", every_ms=3_600_000),
                message="test",
                **_bound_chat(name),
            )
        for job in loop_service._store.jobs:
            job.state.next_run_at_ms = now_ms - 1000
        loop_service._save_store()
        loop_service._arm_timer()

        await _wait_until(
            lambda: execution_count == 2 and not loop_service._checks,
            timeout=3.0,
        )
        await asyncio.sleep(0.05)
    finally:
        loop_service.stop()

    assert execution_count == 2
    raw = json.loads(loop_store.read_text())
    for item in raw["jobs"]:
        next_run = item["state"]["nextRunAtMs"]
        assert next_run is not None
        assert next_run > now_ms, f"Job '{item['name']}' next_run should be in the future"


def test_update_job_fields_validation_and_protection(tmp_path) -> None:
    fields_service = CronService(tmp_path / "fields" / "cron" / "jobs.json")
    job = fields_service.add_job(
        name="old name",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="old message",
        **_bound_chat(),
    )
    old_next = job.state.next_run_at_ms

    renamed = fields_service.update_job(job.id, name="new name")
    assert isinstance(renamed, CronJob)
    assert renamed.name == "new name"
    assert renamed.payload.message == "old message"

    rescheduled = fields_service.update_job(job.id, schedule=CronSchedule(kind="every", every_ms=120_000))
    assert isinstance(rescheduled, CronJob)
    assert rescheduled.schedule.every_ms == 120_000
    assert rescheduled.state.next_run_at_ms != old_next

    reworded = fields_service.update_job(job.id, message="new message")
    assert isinstance(reworded, CronJob)
    assert reworded.payload.message == "new message"

    cron_job = fields_service.add_job(
        name="cron-job",
        schedule=CronSchedule(kind="cron", expr="0 9 * * *", tz="UTC"),
        message="hello",
        **_bound_chat("cron"),
    )
    updated_cron = fields_service.update_job(
        cron_job.id,
        schedule=CronSchedule(kind="cron", expr="0 18 * * *", tz="UTC"),
    )
    assert isinstance(updated_cron, CronJob)
    assert updated_cron.schedule.expr == "0 18 * * *"
    assert updated_cron.state.next_run_at_ms is not None

    assert fields_service.update_job("nonexistent", name="x") == "not_found"
    fields_service.register_system_job(CronJob(
        id="dream",
        name="dream",
        schedule=CronSchedule(kind="cron", expr="0 */2 * * *", tz="UTC"),
        payload=CronPayload(kind="system_event"),
    ))
    assert fields_service.update_job("dream", name="hacked") == "protected"
    assert fields_service.get_job("dream").name == "dream"

    invalid_schedules = [
        (CronSchedule(kind="cron", expr="0 9 * * *", tz="Bad/Zone"), "unknown timezone"),
        (CronSchedule(kind="every", every_ms=0), "positive 'every_ms'"),
    ]
    for idx, (schedule, error) in enumerate(invalid_schedules):
        val_service = CronService(tmp_path / f"val_{idx}" / "cron" / "jobs.json")
        val_job = val_service.add_job(
            name="validate",
            schedule=CronSchedule(kind="every", every_ms=60_000),
            message="hello",
            **_bound_chat(),
        )
        action_path = val_service.store_path.with_name("action.jsonl")
        before = action_path.read_bytes()
        with pytest.raises(ValueError, match=error):
            val_service.update_job(val_job.id, schedule=schedule)
        assert action_path.read_bytes() == before
        assert val_service.get_job(val_job.id).schedule.every_ms == 60_000

    offline_root = tmp_path / "offline"
    offline_service = CronService(offline_root / "cron" / "jobs.json")
    offline_job = offline_service.add_job(
        name="offline",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        **_bound_chat(),
    )
    offline_service.update_job(offline_job.id, name="updated-offline")
    offline_action = offline_root / "cron" / "action.jsonl"
    assert offline_action.exists()
    lines = [line for line in offline_action.read_text().strip().split("\n") if line]
    last = json.loads(lines[-1])
    assert last["action"] == "update"
    assert last["params"]["name"] == "updated-offline"

    migrate_service = CronService(tmp_path / "update_migrate" / "cron" / "jobs.json")
    unbound_job = migrate_service.add_job(
        name="sentinel",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
    )
    migrated = migrate_service.update_job(unbound_job.id, channel="telegram", to="user123")
    assert isinstance(migrated, CronJob)
    assert migrated.payload.session_key == "telegram:user123"
    assert migrated.payload.origin_channel == "telegram"
    assert migrated.payload.origin_chat_id == "user123"
    assert migrated.payload.channel is None
    assert migrated.payload.to is None
    assert migrated.payload.channel_meta == {}


@pytest.mark.asyncio
async def test_update_job_preserves_run_history(tmp_path) -> None:
    store_path = tmp_path / "cron" / "jobs.json"
    service = CronService(store_path, on_job=lambda _: asyncio.sleep(0))
    job = service.add_job(
        name="hist",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="hello",
        **_bound_chat(),
    )
    await run_cron_job(service, job.id)

    result = service.update_job(job.id, name="renamed")
    assert isinstance(result, CronJob)
    assert len(result.state.run_history) == 1
    assert result.state.run_history[0].status == "ok"


@pytest.mark.asyncio
async def test_restart_and_reregister_keep_pending_every_job_run(tmp_path, monkeypatch) -> None:
    t0 = 1_800_000_000_000
    hour = 3_600_000

    for idx, (restart_hours, expected_hours) in enumerate([(23, 24), (25, 49)]):
        store_path = tmp_path / f"restart_{idx}" / "cron" / "jobs.json"
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.cron.service._now_ms", lambda: t0)
            service = CronService(store_path)
            await service.start()
            job = service.add_job(
                name="daily",
                schedule=CronSchedule(kind="every", every_ms=24 * hour),
                message="hello",
                **_bound_chat(),
            )
            service.stop()
            assert job.state.next_run_at_ms == t0 + 24 * hour

            for elapsed in (restart_hours * hour, restart_hours * hour + hour // 4):
                mp.setattr("nanobot.cron.service._now_ms", lambda elapsed=elapsed: t0 + elapsed)
                restarted = CronService(store_path)
                await restarted.start()
                try:
                    reloaded = restarted.get_job(job.id)
                    assert reloaded is not None
                    assert reloaded.state.next_run_at_ms == t0 + expected_hours * hour, (
                        f"restart_hours={restart_hours}, elapsed={elapsed}"
                    )
                finally:
                    restarted.stop()

    system_store = tmp_path / "reregister" / "cron" / "jobs.json"
    minute = 60_000

    async def boot(now: int, every_ms: int) -> int | None:
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.cron.service._now_ms", lambda: now)
            service = CronService(system_store)
            service.register_system_job(_dream_job(every_ms))
            await service.start()
            try:
                job = service.get_job("dream")
                assert job is not None
                return job.state.next_run_at_ms
            finally:
                service.stop()

    assert await boot(t0, 120 * minute) == t0 + 120 * minute
    assert await boot(t0 + 90 * minute, 120 * minute) == t0 + 120 * minute
    assert await boot(t0 + 100 * minute, 60 * minute) == t0 + 160 * minute
    assert await boot(t0 + 110 * minute, 60 * minute) == t0 + 160 * minute
    assert await boot(t0 + 170 * minute, 60 * minute) == t0 + 230 * minute


@pytest.mark.asyncio
async def test_burst_checks_bounded_concurrency_and_coalesced_async_save(tmp_path) -> None:
    store_path = tmp_path / "cron" / "jobs.json"
    loop_thread = threading.get_ident()
    active = 0
    peak = 0
    write_threads: list[int] = []

    async def on_job(_job: CronJob) -> None:
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.005)
        active -= 1

    service = CronService(store_path, on_job=on_job, max_concurrent_checks=6)
    real_atomic_write = service._atomic_write

    def tracked_write(path: Path, content: str) -> None:
        write_threads.append(threading.get_ident())
        real_atomic_write(path, content)

    service._atomic_write = tracked_write  # type: ignore[method-assign]
    await service.start()
    try:
        assert service._store is not None
        service._store.jobs = [
            CronJob(
                id=f"burst-{idx}",
                name=f"burst-{idx}",
                enabled=True,
                schedule=CronSchedule(kind="every", every_ms=3_600_000),
                payload=CronPayload(
                    kind="agent_turn",
                    message=f"Check {idx}",
                    **_bound_chat(f"chat-{idx}"),
                ),
                state=CronJobState(next_run_at_ms=1),
                created_at_ms=1,
                updated_at_ms=1,
            )
            for idx in range(40)
        ]
        service._save_store()
        write_threads.clear()

        await service._on_timer()
        assert len(service._checks) == 40
        await asyncio.gather(*service._checks.values())

        assert peak <= 6
        assert peak >= 2
        assert write_threads, "expected durable async store write"
        assert all(tid != loop_thread for tid in write_threads), "jobs.json fsync must run off the event loop"
        assert len(write_threads) <= 6, f"expected coalesced writes, got {len(write_threads)}"

        reloaded = CronService(store_path).list_jobs(include_disabled=True)
        assert len(reloaded) == 40
        assert all(job.state.last_status == "ok" and len(job.state.run_history) == 1 for job in reloaded)
    finally:
        await service.aclose()


@pytest.mark.asyncio
async def test_async_save_does_not_overwrite_newer_sync_save(tmp_path) -> None:
    store_path = tmp_path / "cron" / "jobs.json"
    service = CronService(store_path)
    await service.start()
    try:
        service.add_job(
            name="initial",
            schedule=CronSchedule(kind="every", every_ms=3_600_000),
            message="initial",
            **_bound_chat("init"),
        )
        worker_entered = threading.Event()
        allow_worker = threading.Event()
        real_write_serialized = service._write_serialized
        first_async_blocked = True

        def gated_write_serialized(content: str, *, generation: int | None = None) -> bool:
            nonlocal first_async_blocked
            if first_async_blocked and threading.get_ident() != loop_thread:
                first_async_blocked = False
                worker_entered.set()
                assert allow_worker.wait(timeout=5.0)
            return real_write_serialized(content, generation=generation)

        loop_thread = threading.get_ident()
        service._write_serialized = gated_write_serialized  # type: ignore[method-assign]

        async_save = asyncio.create_task(service._save_store_async(coalesce=False))
        assert await asyncio.to_thread(worker_entered.wait, 5.0)

        newer = service.add_job(
            name="sync-newer",
            schedule=CronSchedule(kind="every", every_ms=3_600_000),
            message="newer",
            **_bound_chat("newer"),
        )
        assert service._store_dirty is False

        allow_worker.set()
        await asyncio.wait_for(async_save, timeout=3.0)

        reloaded = CronService(store_path).list_jobs(include_disabled=True)
        assert {job.name for job in reloaded} == {"initial", "sync-newer"}
        assert CronService(store_path).get_job(newer.id) is not None
    finally:
        await service.aclose()


@pytest.mark.asyncio
async def test_async_save_settles_waiters_on_serialize_error_cancellation_and_sync_flush(
    tmp_path, monkeypatch,
) -> None:
    store_path = tmp_path / "cron" / "jobs.json"
    service = CronService(store_path)
    await service.start()
    try:
        service.add_job(
            name="job-1",
            schedule=CronSchedule(kind="every", every_ms=3_600_000),
            message="hello",
            **_bound_chat(),
        )

        with monkeypatch.context() as mp:
            mp.setattr(
                service,
                "_serialize_store",
                lambda _store: (_ for _ in ()).throw(TypeError("unserializable")),
            )
            with pytest.raises(TypeError, match="unserializable"):
                await asyncio.wait_for(service._save_store_async(coalesce=False), timeout=1.0)
        assert service._store_dirty is True

        await asyncio.wait_for(service._save_store_async(coalesce=False), timeout=1.0)
        assert service._store_dirty is False

        service._checks_executing.add("other-running-job")
        waiter_task = asyncio.create_task(service._save_store_async())
        await asyncio.sleep(0)
        assert service._store_dirty
        waiter_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(waiter_task, timeout=1.0)
        assert service._store_dirty

        service._SAVE_COALESCE_SECONDS = 5.0  # type: ignore[misc]
        t0 = time.monotonic()
        coalesced = asyncio.create_task(service._save_store_async(coalesce=True))
        await asyncio.sleep(0)
        service._save_store()
        await asyncio.wait_for(coalesced, timeout=1.0)
        assert time.monotonic() - t0 < 0.5
    finally:
        service._checks_executing.clear()
        await service.aclose()


def test_origin_delivery_context_uses_explicit_origin_fields() -> None:
    metadata = {
        "context_chat_id": "456",
        "parent_channel_id": "456",
        "thread_id": "777",
    }
    job = CronJob(
        id="thread-check",
        name="Thread check",
        payload=CronPayload(
            message="check",
            session_key="discord:456:thread:777",
            origin_channel="discord",
            origin_chat_id="777",
            origin_metadata=metadata,
        ),
    )

    channel, chat_id, returned_metadata = origin_delivery_context(job)

    assert channel == "discord"
    assert chat_id == "777"
    assert returned_metadata == metadata
    assert returned_metadata is not metadata


def test_origin_delivery_context_rejects_missing_origin_fields() -> None:
    job = CronJob(
        id="old-bound",
        name="Old bound job",
        payload=CronPayload(
            message="check",
            session_key="websocket:chat-1",
        ),
    )

    with pytest.raises(ValueError, match="missing origin delivery context"):
        origin_delivery_context(job)


def _seeded_store(tmp_path: Path) -> tuple[CronService, Path]:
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
    atomic_dir = tmp_path / "atomic"
    atomic_dir.mkdir()
    service, store_path = _seeded_store(atomic_dir)
    service._save_store()
    data = json.loads(store_path.read_text(encoding="utf-8"))
    assert len(data["jobs"]) == 1
    tmp_files = list(store_path.parent.glob("*.tmp"))
    assert tmp_files == [], f"unexpected temp files left behind: {tmp_files}"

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

    fsync_dir = tmp_path / "fsync"
    fsync_dir.mkdir()
    fsync_store = fsync_dir / "cron" / "jobs.json"
    dir_fd = 987654

    def fake_open(path: str, flags: int) -> int:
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

    stopped_dir = tmp_path / "run_stopped"
    stopped_dir.mkdir()
    store_path = _corrupt_store(stopped_dir)
    service = CronService(store_path)
    with pytest.raises(RuntimeError, match="corrupt.*restore jobs.json"):
        await run_cron_job(service, "missing")
    assert service._running is False
    _assert_single_corrupt_backup(store_path)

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

    snapshot_dir = tmp_path / "snapshot"
    snapshot_dir.mkdir()
    service, store_path = _seeded_store(snapshot_dir)
    service._load_store()
    assert service._store is not None
    store_path.write_text("{not valid json", encoding="utf-8")

    jobs = service.list_jobs(include_disabled=True)
    assert len(jobs) == 1
    assert jobs[0].name == "Daily Loving Message"


@pytest.mark.parametrize("kind", ["every", "cron", "at"])
@pytest.mark.parametrize("resend_schedule", [False, True])
async def test_metadata_edit_preserves_due_occurrence(tmp_path, monkeypatch, kind, resend_schedule):
    now = 1_900_000_000_000
    monkeypatch.setattr("nanobot.cron.service._now_ms", lambda: now)
    schedules = {
        "every": CronSchedule(kind="every", every_ms=60_000),
        "cron": CronSchedule(kind="cron", expr="* * * * *", tz="UTC"),
        "at": CronSchedule(kind="at", at_ms=now + 60_000),
    }
    store_path = tmp_path / "cron" / "jobs.json"
    service = CronService(store_path)
    job = service.add_job(
        name="Daily report",
        schedule=schedules[kind],
        message="Summarize yesterday",
        session_key="websocket:report",
        origin_channel="websocket",
        origin_chat_id="report",
        delete_after_run=kind == "at",
    )
    due_at = job.state.next_run_at_ms
    assert due_at is not None
    now = due_at + 1_000

    updated = service.update_job(
        job.id,
        name="Updated report",
        message="Include the latest figures",
        schedule=replace(job.schedule) if resend_schedule else None,
    )
    assert isinstance(updated, CronJob)
    assert updated.state.next_run_at_ms == due_at

    calls = []

    async def execute(job):
        calls.append((job.id, job.name, job.payload.message))

    reader = CronService(store_path, on_job=execute)
    loaded = reader.get_job(job.id)
    assert loaded is not None
    assert loaded.state.next_run_at_ms == due_at
    await reader._on_timer()
    await asyncio.gather(*reader._checks.values())
    await reader._on_timer()
    assert not reader._checks
    assert calls == [(job.id, "Updated report", "Include the latest figures")]

    finished = reader.get_job(job.id)
    if kind == "at":
        assert finished is None
    else:
        assert finished is not None
        assert finished.state.next_run_at_ms > now
        assert len(finished.state.run_history) == 1
        assert finished.state.last_status == "ok"


@pytest.mark.parametrize("original_kind,delete_after_run", [("at", False), ("at", True), ("every", False)])
@pytest.mark.parametrize("replacement_kind", ["at", "every"])
@pytest.mark.parametrize("roundtrip", [False, True])
async def test_reschedule_during_execution_preserves_new_occurrence(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    original_kind: str,
    delete_after_run: bool,
    replacement_kind: str,
    roundtrip: bool,
) -> None:
    now = 1_900_000_000_000
    monkeypatch.setattr("nanobot.cron.service._now_ms", lambda: now)
    entered = asyncio.Event()
    release = asyncio.Event()
    calls: list[str] = []

    async def execute(job: CronJob) -> None:
        calls.append(job.id)
        entered.set()
        await release.wait()

    service = CronService(tmp_path / "cron" / "jobs.json", on_job=execute)
    original = (
        CronSchedule(kind="at", at_ms=now + 60_000)
        if original_kind == "at"
        else CronSchedule(kind="every", every_ms=60_000)
    )
    job = service.add_job(
        name="Report",
        schedule=original,
        message="Summarize the latest figures",
        session_key="websocket:report",
        origin_channel="websocket",
        origin_chat_id="report",
        delete_after_run=delete_after_run,
    )
    pending = asyncio.create_task(run_cron_job(service, job.id))
    entry = asyncio.create_task(entered.wait())
    try:
        done, _ = await asyncio.wait((pending, entry), timeout=2, return_when=asyncio.FIRST_COMPLETED)
        if pending in done:
            pending.result()
        assert entry in done, "job did not enter its callback"
        assert not pending.done(), "job completed before its callback was released"

        replacement = (
            CronSchedule(kind="at", at_ms=now + 120_000)
            if replacement_kind == "at"
            else CronSchedule(kind="every", every_ms=120_000)
        )
        updated = service.update_job(job.id, schedule=replacement)
        assert isinstance(updated, CronJob)
        if roundtrip:
            now += 5_000
            replacement = original
            updated = service.update_job(job.id, schedule=original)
            assert isinstance(updated, CronJob)
        next_run = updated.state.next_run_at_ms
        assert next_run is not None
        now += 10_000
        release.set()
        done, _ = await asyncio.wait((pending,), timeout=2)
        assert pending in done, "job did not finish after its callback was released"
        assert pending.result()
    finally:
        release.set()
        entry.cancel()
        pending.cancel()
        await asyncio.gather(entry, pending, return_exceptions=True)

    restored = CronService(service.store_path, on_job=execute)
    saved = restored.get_job(job.id)
    assert saved is not None
    assert saved.enabled
    assert saved.schedule == replacement
    assert saved.state.next_run_at_ms == next_run
    assert saved.state.last_status == "ok"
    assert len(saved.state.run_history) == 1

    now = next_run
    await restored._on_timer()
    await asyncio.gather(*restored._checks.values())
    assert calls == [job.id, job.id]


async def test_system_job_keeps_run_state_across_restarts(tmp_path) -> None:
    store_path = tmp_path / "cron" / "jobs.json"

    async def no_op(_job: CronJob) -> None:
        return None

    def restart(job: CronJob) -> tuple[CronService, CronJob]:
        service = CronService(store_path, on_job=no_op)
        service.register_system_job(job)
        return service, service.get_job(job.id)

    service, _ = restart(_system_job())
    await run_cron_job(service, "dream")
    before = replace(service.get_job("dream"))
    assert len(before.state.run_history) == 1

    _, after = restart(_system_job())
    assert after.state.run_history == before.state.run_history
    assert (after.state.last_run_at_ms, after.state.last_status) == (before.state.last_run_at_ms, "ok")
    assert after.created_at_ms == before.created_at_ms

    # A new schedule moves the next run but keeps what already happened.
    moved = _system_job()
    moved.schedule = CronSchedule(kind="cron", expr="30 */3 * * *", tz="UTC")
    service, after = restart(moved)
    assert after.state.run_history == before.state.run_history
    assert after.state.next_run_at_ms != before.state.next_run_at_ms

    # Disabling Dream still removes the job and its history.
    assert service.remove_system_job("dream")
    _, after = restart(_system_job())
    assert after.state.run_history == []
