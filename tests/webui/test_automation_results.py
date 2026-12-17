from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import run_cron_job

from nanobot.agent.subagent import ScheduledTaskResult
from nanobot.cron.bound_runner import run_bound_cron_job
from nanobot.cron.service import CronService
from nanobot.cron.types import CronJob, CronPayload, CronRunRecord, CronRunResult, CronSchedule
from nanobot.triggers.local_types import LocalTrigger, TriggerRunRecord
from nanobot.utils.run_records import (
    delete_run_records,
    prune_job_run_records,
    write_run_record,
)
from nanobot.webui.automation_results import cron_run_response, trigger_run_response


def job_with_run(run: CronRunRecord) -> CronJob:
    job = CronJob(id="job-1", name="Reminder", schedule=CronSchedule(kind="every", every_ms=60000),
                  payload=CronPayload(message="private prompt", session_key="websocket:one"))
    job.state.run_history = [run]
    return job


def write_result(path: Path, run_id: str, **changes: object) -> None:
    write_run_record(path, run_id, {
        "job_id": "job-1", "session_key": "websocket:one", "status": "ok",
        "response": "The selected response", "rendered_prompt": "private prompt", **changes,
    })


def test_reads_explicit_identity_not_the_latest_run(tmp_path: Path) -> None:
    run = CronRunRecord(run_at_ms=1000, status="ok", duration_ms=100, run_id="job-1:1001:one")
    job = job_with_run(run)
    write_result(tmp_path, run.run_id)
    write_result(tmp_path, "job-1:2001:two", response="The latest response")
    assert cron_run_response(tmp_path, job, run) == "The selected response"


@pytest.mark.parametrize("changes", [
    {"job_id": "other"}, {"session_key": "websocket:other"}, {"status": "error"},
    {"response": {"secret": "not text"}},
])
def test_validates_result_identity_and_response(tmp_path: Path, changes: dict[str, object]) -> None:
    run = CronRunRecord(1000, "ok", 100, run_id="job-1:1001:one")
    write_result(tmp_path, "job-1:1001:one", **changes)
    assert cron_run_response(tmp_path, job_with_run(run), run) is None


def test_legacy_lookup_is_unique_and_confined_to_the_execution_interval(tmp_path: Path) -> None:
    run = CronRunRecord(1000, "ok", 100)
    job = job_with_run(run)
    write_result(tmp_path, "job-1:900:old", response="old")
    write_result(tmp_path, "job-1:1002:one")
    write_result(tmp_path, "job-1:1200:later", response="later")
    assert cron_run_response(tmp_path, job, run) == "The selected response"
    write_result(tmp_path, "job-1:1003:ambiguous", response="different")
    assert cron_run_response(tmp_path, job, run) is None


def test_overlapping_history_does_not_borrow_another_runs_output(tmp_path: Path) -> None:
    run = CronRunRecord(1000, "ok", 100)
    job = job_with_run(run)
    job.state.run_history.append(CronRunRecord(1001, "ok", 99))
    write_result(tmp_path, "job-1:1002:other")
    assert cron_run_response(tmp_path, job, run) is None


def test_missing_record_is_distinct_from_empty_response(tmp_path: Path) -> None:
    run = CronRunRecord(1000, "ok", 100, run_id="job-1:1001:one")
    job = job_with_run(run)
    assert cron_run_response(tmp_path, job, run) is None
    write_result(tmp_path, "job-1:1001:one", response="")
    assert cron_run_response(tmp_path, job, run) == ""


def test_result_path_cannot_escape_the_runs_directory(tmp_path: Path) -> None:
    run = CronRunRecord(1000, "ok", 100, run_id="../private")
    runs = tmp_path / "runs"
    runs.mkdir()
    write_result(tmp_path, "private", response="outside")
    assert cron_run_response(runs, job_with_run(run), run) is None
    (runs / "broken.json").write_text("{", encoding="utf-8")
    run.run_id = "broken"
    assert cron_run_response(runs, job_with_run(run), run) is None


def test_local_trigger_uses_exact_delivery_time_and_session(tmp_path: Path) -> None:
    trigger = LocalTrigger("trg_one", "Reminder", True, "websocket", "one", "websocket:one")
    run = TriggerRunRecord(1000, "ok")
    for run_id, created, response in [("delivery-one", 1000, "first"), ("delivery-two", 2000, "latest")]:
        write_run_record(tmp_path, run_id, {
            "trigger_id": trigger.id, "session_key": trigger.session_key,
            "created_at_ms": created, "status": "ok", "response": response,
        })
    assert trigger_run_response(tmp_path, trigger, run) == "first"
    trigger.session_key = "websocket:other"
    assert trigger_run_response(tmp_path, trigger, run) is None


async def test_new_cron_run_identity_survives_reload(tmp_path: Path) -> None:
    agent = MagicMock()
    agent.subagents.run_scheduled_task = AsyncMock(return_value=ScheduledTaskResult("child", "reply"))

    async def execute(job: CronJob) -> CronRunResult:
        return await run_bound_cron_job(job, agent=agent, cron=service)

    service = CronService(tmp_path / "jobs.json", on_job=execute)
    job = service.add_job(name="Reminder", schedule=CronSchedule(kind="every", every_ms=60000),
                          message="hi", session_key="websocket:one", origin_channel="websocket",
                          origin_chat_id="one")
    assert await run_cron_job(service, job.id, force=True)
    reloaded = CronService(tmp_path / "jobs.json").get_job(job.id)
    assert reloaded is not None
    record = reloaded.state.run_history[-1]
    assert record.run_id is not None
    assert cron_run_response(tmp_path / "runs", reloaded, record) == "reply"
    assert CronRunRecord.from_store_dict({"runAtMs": 1000, "status": "ok", "runId": 42}).run_id is None


def test_prune_job_run_records_caps_finished_runs_and_preserves_active_and_other_jobs(tmp_path: Path) -> None:
    runs = tmp_path / "runs"
    for i in range(25):
        write_run_record(runs, f"job:{1000 + i}:r{i:02d}", {
            "job_id": "job", "session_key": "websocket:one", "status": "ok", "response": f"r-{i}",
        })
    write_run_record(runs, "job:999:queued01", {
        "job_id": "job", "session_key": "websocket:one", "status": "queued",
    })
    # Prefix-overlapping sibling job ID must never be pruned or steal retention slots.
    for i in range(3):
        write_run_record(runs, f"job_2:{2000 + i}:s{i:02d}", {
            "job_id": "job_2", "session_key": "websocket:two", "status": "ok", "response": f"s-{i}",
        })

    keep = [f"job:{1000 + i}:r{i:02d}" for i in range(20, 25)]
    removed = prune_job_run_records(runs, "job", keep_run_ids=keep, max_keep=10)
    assert removed == 15

    remaining = {p.name for p in runs.glob("*.json")}
    assert "job_999_queued01.json" in remaining
    for i in range(3):
        assert f"job_2_{2000 + i}_s{i:02d}.json" in remaining
    for i in range(15, 25):
        assert f"job_{1000 + i}_r{i:02d}.json" in remaining
    for i in range(15):
        assert f"job_{1000 + i}_r{i:02d}.json" not in remaining

    assert delete_run_records(runs, ["job:1015:r15", "../escape"]) == 1
    assert not (runs / "job_1015_r15.json").exists()
