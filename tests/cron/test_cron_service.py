import asyncio
import json
import threading
import time
from pathlib import Path

import pytest
from agent.session_helpers import run_cron_job

from nanobot.cron.service import CronJobSkippedError, CronService
from nanobot.cron.types import CronJob, CronPayload, CronRunResult, CronSchedule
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
    # Snake-case schedule, payload, and run_history fields load cleanly.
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

    # CronJob.from_dict rejects malformed run_history entries.
    with pytest.raises(TypeError):
        CronJob.from_dict({
            "id": "j1",
            "name": "t",
            "state": {"run_history": [None]},
        })

    # String schedule and state millisecond values are coerced to ints.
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

    # Null millisecond timestamps in runHistory and job metadata default to 0.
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

    # Null elements inside persisted runHistory arrays are skipped.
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
    # Unknown timezone is rejected without persisting.
    tz_bad_service = CronService(tmp_path / "tz_bad" / "cron" / "jobs.json")
    with pytest.raises(ValueError, match="unknown timezone 'America/Vancovuer'"):
        tz_bad_service.add_job(
            name="tz typo",
            schedule=CronSchedule(kind="cron", expr="0 9 * * *", tz="America/Vancovuer"),
            message="hello",
        )
    assert tz_bad_service.list_jobs(include_disabled=True) == []

    # Valid timezone is accepted and computes next_run_at_ms.
    tz_ok_service = CronService(tmp_path / "tz_ok" / "cron" / "jobs.json")
    job = tz_ok_service.add_job(
        name="tz ok",
        schedule=CronSchedule(kind="cron", expr="0 9 * * *", tz="America/Vancouver"),
        message="hello",
        **_bound_chat(),
    )
    assert job.schedule.tz == "America/Vancouver"
    assert job.state.next_run_at_ms is not None

    # Missing or blank cron expressions are rejected before persisting.
    for idx, expr in enumerate([None, "", "   "]):
        case_service = CronService(tmp_path / f"missing_expr_{idx}" / "cron" / "jobs.json")
        with pytest.raises(ValueError, match="requires a non-empty 'expr'"):
            case_service.add_job(
                name="missing expression",
                schedule=CronSchedule(kind="cron", expr=expr),
                message="hello",
            )
        assert case_service.list_jobs(include_disabled=True) == [], f"expr={expr!r}"

    # Non-positive intervals are rejected before persisting.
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

    # Malformed cron expression is rejected before persisting.
    bad_expr_service = CronService(tmp_path / "bad_expr" / "cron" / "jobs.json")
    with pytest.raises(ValueError, match="invalid cron expression"):
        bad_expr_service.add_job(
            name="bad expression",
            schedule=CronSchedule(kind="cron", expr="not a cron expression"),
            message="hello",
        )
    assert bad_expr_service.list_jobs(include_disabled=True) == []

    # Run records are written into the sibling cron/runs directory with sanitized filename.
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
    # Unbound agent jobs are disabled on add and refuse forced runs.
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

    # Unbound agent jobs are disabled on load.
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

    # Malformed legacy delivery payloads (deliver=True without channel/to) are disabled on load.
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

    # add_job migrates legacy delivery fields to origin_* and preserves them across reload.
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

    # Loading a legacy store migrates delivery context and strips runtime context input metadata.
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

    # list_bound_cron_jobs_for_session includes both native bound and migrated legacy jobs.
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

    # Native origin delivery context is preserved in action.jsonl and across reload.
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
    # start() strips stale RUNTIME_CONTEXT_INPUT_META from pending external action.jsonl adds.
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

    # Running service persists normalized origin fields and empty legacy fields across store reload.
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
    # Successful run records history, persists camelCase runHistory, and reloads cleanly.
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

    # Error, skipped, and cancelled executions each record appropriate status and error details.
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

    # Run history is trimmed to _MAX_RUN_HISTORY entries.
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
    # Disabled job does not execute and does not flip _running to True.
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

    # Forced manual run preserves an already-running service state.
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

    # Manual run persists completion even when on_job reloads via list_jobs.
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
    # Overlapping manual runs on a stopped service keep it stopped and persist both outcomes.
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

    # Manual run does not restart a service that was stopped while the job was executing.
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
    # remove_job refuses to delete registered system jobs.
    protect_service = CronService(tmp_path / "protect" / "cron" / "jobs.json")
    protect_service.register_system_job(CronJob(
        id="dream",
        name="dream",
        schedule=CronSchedule(kind="cron", expr="0 */2 * * *", tz="UTC"),
        payload=CronPayload(kind="system_event"),
    ))
    assert protect_service.remove_job("dream") == "protected"
    assert protect_service.get_job("dream") is not None

    # remove_system_job retires a persisted system job without weakening protection for others.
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

    # remove_system_job without an existing store file returns False and does not create one.
    missing_store = tmp_path / "missing" / "cron" / "jobs.json"
    assert CronService(missing_store).remove_system_job("heartbeat") is False
    assert not missing_store.exists()


@pytest.mark.asyncio
async def test_scheduler_subsecond_and_external_add_execution(tmp_path) -> None:
    # Service started with no jobs picks up and executes an externally added job.
    empty_store = tmp_path / "empty_start" / "cron" / "jobs.json"
    empty_called: list[str] = []

    async def on_empty_job(job):
        empty_called.append(job.name)

    empty_service = CronService(empty_store, on_job=on_empty_job, max_sleep_ms=100)
    await empty_service.start()
    try:
        assert len(empty_service.list_jobs()) == 0
        CronService(empty_store).add_job(
            name="hist",
            schedule=CronSchedule(kind="every", every_ms=100),
            message="hello",
            **_bound_chat(),
        )
        assert len(empty_service.list_jobs()) == 1
        await _wait_until(lambda: bool(empty_called), timeout=0.8)
        assert len(empty_called) != 0
    finally:
        empty_service.stop()

    # Subsecond job runs promptly even when max_sleep_ms is large.
    fast_store = tmp_path / "subsecond" / "cron" / "jobs.json"
    fast_called: list[str] = []

    async def on_fast_job(job):
        fast_called.append(job.name)

    fast_service = CronService(fast_store, on_job=on_fast_job, max_sleep_ms=5000)
    fast_service.add_job(
        name="fast",
        schedule=CronSchedule(kind="every", every_ms=100),
        message="hello",
        **_bound_chat(),
    )
    await fast_service.start()
    try:
        await asyncio.sleep(0.35)
        assert fast_called
    finally:
        fast_service.stop()

    # Running service with an existing job picks up and runs an externally added job.
    pickup_store = tmp_path / "pickup" / "cron" / "jobs.json"
    pickup_called: list[str] = []

    async def on_pickup_job(job):
        pickup_called.append(job.name)

    pickup_service = CronService(pickup_store, on_job=on_pickup_job, max_sleep_ms=100)
    pickup_service.add_job(
        name="heartbeat",
        schedule=CronSchedule(kind="every", every_ms=100),
        message="tick",
        **_bound_chat("heartbeat"),
    )
    await pickup_service.start()
    try:
        await asyncio.sleep(0.05)
        CronService(pickup_store).add_job(
            name="external",
            schedule=CronSchedule(kind="every", every_ms=100),
            message="ping",
            **_bound_chat("external"),
        )
        await _wait_until(lambda: "external" in pickup_called, timeout=0.8)
        assert "external" in pickup_called
    finally:
        pickup_service.stop()


@pytest.mark.asyncio
async def test_running_service_external_disable_and_add_during_exec(tmp_path) -> None:
    # Running service honors an external disable before the timer fires.
    disable_store = tmp_path / "ext_disable" / "cron" / "jobs.json"
    disable_called: list[str] = []

    async def on_disable_job(job) -> None:
        disable_called.append(job.id)

    disable_service = CronService(disable_store, on_job=on_disable_job)
    disable_job = disable_service.add_job(
        name="external-disable",
        schedule=CronSchedule(kind="every", every_ms=200),
        message="hello",
        **_bound_chat(),
    )
    await disable_service.start()
    try:
        # Disable before yielding back to the event loop so slower CI cannot overrun 200ms.
        updated = CronService(disable_store).enable_job(disable_job.id, enabled=False)
        assert updated is not None
        assert updated.enabled is False
        await asyncio.sleep(0.35)
        assert disable_called == []
    finally:
        disable_service.stop()

    # External job added while another job is executing is merged into the running store.
    exec_store = tmp_path / "add_during_exec" / "cron" / "jobs.json"
    run_once = True

    async def on_exec_job(job):
        nonlocal run_once
        if run_once:
            service2 = CronService(exec_store, on_job=lambda x: asyncio.sleep(0))
            service2.add_job(
                name="test",
                schedule=CronSchedule(kind="every", every_ms=150),
                message="tick",
                **_bound_chat("test"),
            )
            run_once = False

    exec_service = CronService(exec_store, on_job=on_exec_job, max_sleep_ms=100)
    exec_service.add_job(
        name="heartbeat",
        schedule=CronSchedule(kind="every", every_ms=100),
        message="tick",
        **_bound_chat("heartbeat"),
    )
    assert len(exec_service.list_jobs()) == 1
    await exec_service.start()
    try:
        await _wait_until(lambda: len(exec_service.list_jobs()) == 2, timeout=0.8)
        jobs = exec_service.list_jobs()
        assert len(jobs) == 2
        assert "test" in [j.name for j in jobs]
    finally:
        exec_service.stop()


@pytest.mark.asyncio
async def test_external_mutations_preserve_history_and_concurrent_adds(tmp_path) -> None:
    # External enable/disable preserves existing run_history records.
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

    # Stale instance removing an earlier job preserves a concurrently added external job.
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
    assert arm_calls == ["arm"] * 4  # tick, child completion, manual retry, timer retry
    assert save_attempts == 3
    assert service._store_dirty is False

    persisted = CronService(store_path).get_job(job.id)
    assert persisted is not None
    assert persisted.state.last_run_at_ms is not None
    assert persisted.state.next_run_at_ms is not None
    assert persisted.state.next_run_at_ms > persisted.state.last_run_at_ms


@pytest.mark.asyncio
async def test_timer_execution_resists_stale_list_jobs_reload(tmp_path) -> None:
    # Direct _on_timer ticks do not roll back next_run_at_ms when on_job calls list_jobs.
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

    # Running scheduler loop executes multiple due jobs once even when on_job calls list_jobs().
    loop_store = tmp_path / "loop_tick" / "cron" / "jobs.json"
    execution_count = 0

    async def on_job_that_lists(job):
        nonlocal execution_count
        execution_count += 1
        loop_service.list_jobs()

    loop_service = CronService(loop_store, on_job=on_job_that_lists, max_sleep_ms=100)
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

        await asyncio.sleep(0.3)
    finally:
        loop_service.stop()

    assert execution_count == 2
    raw = json.loads(loop_store.read_text())
    for item in raw["jobs"]:
        next_run = item["state"]["nextRunAtMs"]
        assert next_run is not None
        assert next_run > now_ms, f"Job '{item['name']}' next_run should be in the future"


def test_update_job_fields_validation_and_protection(tmp_path) -> None:
    # Updating name, interval schedule, message, and cron expression.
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

    # Not-found and system-job protection.
    assert fields_service.update_job("nonexistent", name="x") == "not_found"
    fields_service.register_system_job(CronJob(
        id="dream",
        name="dream",
        schedule=CronSchedule(kind="cron", expr="0 */2 * * *", tz="UTC"),
        payload=CronPayload(kind="system_event"),
    ))
    assert fields_service.update_job("dream", name="hacked") == "protected"
    assert fields_service.get_job("dream").name == "dream"

    # Invalid schedule updates raise without modifying action.jsonl or stored job.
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

    # Offline update appends an update entry to action.jsonl.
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

    # Updating legacy channel/to migrates delivery context to origin fields.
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

    # Restarting before and after a missed 24h boundary preserves/advances next_run_at_ms cleanly.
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

    # Re-registering a system job preserves pending runs unless its interval changes or passes.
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
        for idx in range(40):
            service.add_job(
                name=f"burst-{idx}",
                schedule=CronSchedule(kind="every", every_ms=3_600_000),
                message=f"Check {idx}",
                **_bound_chat(f"chat-{idx}"),
            )
        assert service._store is not None
        for job in service._store.jobs:
            job.state.next_run_at_ms = 1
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
async def test_cron_run_records_pruned_beyond_history_limit(tmp_path) -> None:
    store_path = tmp_path / "cron" / "jobs.json"
    runs_dir = store_path.parent / "runs"
    counter = 0

    async def on_job(job: CronJob) -> CronRunResult:
        nonlocal counter
        counter += 1
        run_id = f"{job.id}:{1_700_000_000_000 + counter * 1000}:r{counter:03d}"
        service.write_run_record(run_id, {
            "job_id": job.id,
            "session_key": job.payload.session_key,
            "status": "ok",
            "response": f"resp-{counter}",
        })
        return CronRunResult(run_id=run_id, response=f"resp-{counter}")

    service = CronService(store_path, on_job=on_job)
    await service.start()
    try:
        job = service.add_job(
            name="repeat",
            schedule=CronSchedule(kind="every", every_ms=3_600_000),
            message="check",
            **_bound_chat(),
        )
        # Seed a legacy excess file for this job, an active queued run, and another job's file.
        service.write_run_record(f"{job.id}:1699999999000:legacy01", {
            "job_id": job.id, "session_key": job.payload.session_key, "status": "ok", "response": "old",
        })
        service.write_run_record(f"{job.id}:1699999999500:active01", {
            "job_id": job.id, "session_key": job.payload.session_key, "status": "queued",
        })
        service.write_run_record(f"{job.id}_other:1699999999000:sib01", {
            "job_id": f"{job.id}_other", "session_key": "websocket:other", "status": "ok", "response": "keep",
        })

        for _ in range(CronService._MAX_RUN_HISTORY + 5):
            assert await run_cron_job(service, job.id, force=True)

        reloaded = CronService(store_path).get_job(job.id)
        assert reloaded is not None
        retained_ids = {rec.run_id for rec in reloaded.state.run_history if rec.run_id}
        assert len(retained_ids) == CronService._MAX_RUN_HISTORY

        files = {p.name for p in runs_dir.glob("*.json")}
        assert f"{job.id}_1699999999000_legacy01.json" not in files
        assert f"{job.id}_1699999999500_active01.json" in files
        assert f"{job.id}_other_1699999999000_sib01.json" in files
        for rid in retained_ids:
            assert f"{rid.replace(':', '_')}.json" in files
        # Exactly 20 retained finished runs + 1 queued + 1 sibling job.
        assert len(files) == CronService._MAX_RUN_HISTORY + 2
    finally:
        await service.aclose()


@pytest.mark.asyncio
async def test_async_save_does_not_overwrite_newer_sync_save(tmp_path) -> None:
    """A stale queued async jobs.json write must never overwrite a newer sync _save_store()."""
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

        # While the stale async worker is paused before _io_lock, a sync mutation commits a newer snapshot.
        newer = service.add_job(
            name="sync-newer",
            schedule=CronSchedule(kind="every", every_ms=3_600_000),
            message="newer",
            **_bound_chat("newer"),
        )
        assert service._store_dirty is False

        # Releasing the stale async worker must skip overwriting jobs.json with the older generation.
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

        # 1. Serialization failure must reject waiters immediately instead of hanging.
        with monkeypatch.context() as mp:
            mp.setattr(
                service,
                "_serialize_store",
                lambda _store: (_ for _ in ()).throw(TypeError("unserializable")),
            )
            with pytest.raises(TypeError, match="unserializable"):
                await asyncio.wait_for(service._save_store_async(coalesce=False), timeout=1.0)
        assert service._store_dirty is True
        assert service._save_waiters == []

        # Subsequent valid save recovers cleanly.
        await asyncio.wait_for(service._save_store_async(coalesce=False), timeout=1.0)
        assert service._store_dirty is False

        # 2. Cancelling _save_task while waiting in coalesce window must cancel waiters, not hang.
        service._checks_executing.add("other-running-job")
        waiter_task = asyncio.create_task(service._save_store_async(coalesce=True))
        await asyncio.sleep(0.02)
        assert service._save_task is not None and not service._save_task.done()
        service._save_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(waiter_task, timeout=1.0)
        assert service._save_waiters == []

        # 3. Sync _save_store() during initial yield wakes waiters immediately without sleeping 5s.
        service._SAVE_COALESCE_SECONDS = 5.0  # type: ignore[misc]
        t0 = time.monotonic()
        coalesced = asyncio.create_task(service._save_store_async(coalesce=True))
        await asyncio.sleep(0)  # Let coalesced enter _save_store_async and spawn _drain_store_saves.
        service._save_store()
        await asyncio.wait_for(coalesced, timeout=1.0)
        assert time.monotonic() - t0 < 0.5
    finally:
        service._checks_executing.clear()
        await service.aclose()
