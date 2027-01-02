from __future__ import annotations

import asyncio
import json
from collections.abc import Iterator
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest
from agent.session_helpers import run_cron_job

from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.cron import CRON_UNDELIVERABLE_WARNING, CronTool
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.cron import service as cron_service
from nanobot.cron.service import CronJobSkippedError, CronService
from nanobot.cron.types import CronJob, CronJobState, CronPayload, CronSchedule


def _make_tool(tmp_path) -> CronTool:
    service = CronService(tmp_path / "cron" / "jobs.json")
    return CronTool(service)


def _make_tool_with_tz(tmp_path, tz: str) -> CronTool:
    service = CronService(tmp_path / "cron" / "jobs.json")
    return CronTool(service, default_timezone=tz)


def _bound_chat(chat_id: str = "chat-1") -> dict[str, str]:
    return {
        "session_key": f"websocket:{chat_id}",
        "origin_channel": "websocket",
        "origin_chat_id": chat_id,
    }


def test_format_timing_and_state(tmp_path) -> None:
    tool = _make_tool(tmp_path)
    utc_cron = CronSchedule(kind="cron", expr="0 9 * * *", tz="UTC")

    assert tool._format_timing(CronSchedule(kind="cron", expr="*/5 * * * *")) == "cron: */5 * * * *"
    assert tool._format_timing(CronSchedule(kind="every")) == "every"

    assert tool._format_state(CronJobState(), CronSchedule(kind="every")) == []

    lines = tool._format_state(CronJobState(last_run_at_ms=1773673200000, last_status="ok"), utc_cron)
    assert len(lines) == 1
    assert "Last run:" in lines[0]
    assert "ok" in lines[0]

    lines = tool._format_state(
        CronJobState(last_run_at_ms=1773673200000, last_status="error", last_error="timeout"),
        utc_cron,
    )
    assert len(lines) == 1
    assert "error" in lines[0]
    assert "timeout" in lines[0]

    lines = tool._format_state(CronJobState(next_run_at_ms=1773684000000), utc_cron)
    assert len(lines) == 1
    assert "Next run:" in lines[0]

    lines = tool._format_state(
        CronJobState(last_run_at_ms=1773673200000, last_status="ok", next_run_at_ms=1773684000000),
        utc_cron,
    )
    assert len(lines) == 2
    assert "Last run:" in lines[0]
    assert "Next run:" in lines[1]

    lines = tool._format_state(CronJobState(last_run_at_ms=1773673200000, last_status=None), utc_cron)
    assert "unknown" in lines[0]


def test_list_jobs_schedule_formats_and_filtering(tmp_path) -> None:
    empty_dir = tmp_path / "empty"
    empty_dir.mkdir()
    assert _make_tool(empty_dir)._list_jobs() == "No scheduled jobs."

    cron_dir = tmp_path / "cron_tz"
    cron_dir.mkdir()
    tool = _make_tool(cron_dir)
    tool._cron.add_job(
        name="Morning scan",
        schedule=CronSchedule(kind="cron", expr="0 9 * * 1-5", tz="America/Denver"),
        message="scan",
        **_bound_chat(),
    )
    assert "cron: 0 9 * * 1-5 (America/Denver)" in tool._list_jobs()

    interval_cases = [
        ("minutes", 1_800_000, "every 30m"),
        ("hours", 7_200_000, "every 2h"),
        ("seconds", 30_000, "every 30s"),
        ("non-minute-seconds", 90_000, "every 90s"),
        ("milliseconds", 200, "every 200ms"),
    ]
    for label, every_ms, expected in interval_cases:
        case_dir = tmp_path / f"every_{label}"
        case_dir.mkdir()
        tool = _make_tool(case_dir)
        tool._cron.add_job(
            name="Frequent check",
            schedule=CronSchedule(kind="every", every_ms=every_ms),
            message="check",
            **_bound_chat(),
        )
        assert expected in tool._list_jobs(), label

    at_dir = tmp_path / "at_tz"
    at_dir.mkdir()
    tool = _make_tool_with_tz(at_dir, "Asia/Shanghai")
    tool._cron.add_job(
        name="One-shot",
        schedule=CronSchedule(kind="at", at_ms=1773684000000),
        message="fire",
        **_bound_chat(),
    )
    result = tool._list_jobs()
    assert "at 2026-" in result
    assert "Asia/Shanghai" in result

    disabled_dir = tmp_path / "disabled"
    disabled_dir.mkdir()
    tool = _make_tool(disabled_dir)
    job = tool._cron.add_job(
        name="Paused job",
        schedule=CronSchedule(kind="cron", expr="0 9 * * *", tz="UTC"),
        message="test",
    )
    tool._cron.enable_job(job.id, enabled=False)
    result = tool._list_jobs()
    assert "Paused job" not in result
    assert result == "No scheduled jobs."


@pytest.mark.asyncio
async def test_list_jobs_run_state_and_errors(tmp_path) -> None:
    ok_dir = tmp_path / "last_ok"
    ok_dir.mkdir()
    tool = _make_tool(ok_dir)
    tool._cron._running = True
    job = tool._cron.add_job(
        name="Stateful job",
        schedule=CronSchedule(kind="cron", expr="0 9 * * *", tz="UTC"),
        message="test",
        **_bound_chat(),
    )
    job.state.last_run_at_ms = 1773673200000
    job.state.last_status = "ok"
    tool._cron._save_store()
    result = tool._list_jobs()
    assert "Last run:" in result
    assert "ok" in result
    assert "(UTC)" in result

    err_dir = tmp_path / "last_err"
    err_dir.mkdir()
    tool = _make_tool(err_dir)
    tool._cron._running = True
    job = tool._cron.add_job(
        name="Failed job",
        schedule=CronSchedule(kind="cron", expr="0 9 * * *", tz="UTC"),
        message="test",
        **_bound_chat(),
    )
    job.state.last_run_at_ms = 1773673200000
    job.state.last_status = "error"
    job.state.last_error = "timeout"
    tool._cron._save_store()
    result = tool._list_jobs()
    assert "error" in result
    assert "timeout" in result

    next_dir = tmp_path / "next_run"
    next_dir.mkdir()
    tool = _make_tool(next_dir)
    tool._cron.add_job(
        name="Upcoming job",
        schedule=CronSchedule(kind="cron", expr="0 9 * * *", tz="UTC"),
        message="test",
        **_bound_chat(),
    )
    result = tool._list_jobs()
    assert "Next run:" in result
    assert "(UTC)" in result


def test_protected_dream_system_job_list_and_remove(tmp_path) -> None:
    tool = _make_tool(tmp_path)
    tool._cron.register_system_job(CronJob(
        id="dream",
        name="dream",
        schedule=CronSchedule(kind="cron", expr="0 */2 * * *", tz="UTC"),
        payload=CronPayload(kind="system_event"),
    ))

    listed = tool._list_jobs()
    assert "- dream (id: dream, cron: 0 */2 * * * (UTC))" in listed
    assert "Dream memory consolidation for long-term memory." in listed
    assert "cannot be removed" in listed

    removed = tool._remove_job("dream")
    assert is_tool_error_result(removed)
    assert "Cannot remove job `dream`." in removed
    assert "Dream memory consolidation job for long-term memory" in removed
    assert "cannot be removed" in removed
    assert tool._cron.get_job("dream") is not None


async def test_add_job_timezone_and_at_datetime_validation(tmp_path, monkeypatch) -> None:
    ctx = RequestContext(channel="telegram", chat_id="chat-1", session_key="telegram:chat-1")

    service = CronService(tmp_path / "cron_default_tz" / "jobs.json")
    tools = _registry(service, default_timezone="Asia/Shanghai")
    with request_context(ctx):
        params = {"action": "add", "message": "Morning standup"}
        result = await tools.execute("cron", {**params, "cron_expr": "0 8 30 2 *"})
        assert is_tool_error_result(result)
        assert "next run" in result
        assert service.list_jobs(include_disabled=True) == []

        result = await tools.execute("cron", {**params, "cron_expr": "0 8 29 2 *"})
    assert result.startswith("Created job")
    job, = service.list_jobs()
    assert job.schedule.tz == "Asia/Shanghai"
    assert job.state.next_run_at_ms is not None
    next_run = datetime.fromtimestamp(job.state.next_run_at_ms / 1000, ZoneInfo(job.schedule.tz))
    assert (next_run.month, next_run.day, next_run.hour) == (2, 29, 8)

    naive_dir = tmp_path / "at_naive"
    naive_dir.mkdir()
    tool = _make_tool_with_tz(naive_dir, "Asia/Shanghai")
    naive = (datetime.now(timezone.utc) + timedelta(days=1)).replace(tzinfo=None)
    with request_context(ctx):
        result = tool._add_job(None, "Morning reminder", None, None, None, naive.isoformat())
    assert result.startswith("Created job")
    expected = int(naive.replace(tzinfo=ZoneInfo("Asia/Shanghai")).timestamp() * 1000)
    assert tool._cron.list_jobs()[0].schedule.at_ms == expected

    past_dir = tmp_path / "at_past"
    past_dir.mkdir()
    tool = _make_tool_with_tz(past_dir, "Asia/Shanghai")
    with request_context(ctx):
        result = tool._add_job(None, "Old reminder", None, None, None, "2020-01-01T09:00:00")
    assert "not in the future" in result
    assert "2020-01-01T09:00:00" in result
    assert tool._cron.list_jobs() == []

    now_dir = tmp_path / "at_now"
    now_dir.mkdir()
    tool = _make_tool(now_dir)
    fixed_now = 1_900_000_000.0
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.agent.tools.cron.time", SimpleNamespace(time=lambda: fixed_now))
        at = datetime.fromtimestamp(fixed_now, tz=timezone.utc).isoformat()
        with request_context(ctx):
            result = tool._add_job(None, "Deadline reminder", None, None, None, at)
    assert "not in the future" in result
    assert tool._cron.list_jobs() == []

    future_dir = tmp_path / "at_future"
    future_dir.mkdir()
    tool = _make_tool(future_dir)
    future = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    with request_context(ctx):
        result = tool._add_job(None, "Future reminder", None, None, None, future)
    assert result.startswith("Created job")
    job = tool._cron.list_jobs()[0]
    assert job.schedule.kind == "at"
    assert job.state.next_run_at_ms is not None


def test_one_time_delay_uses_gateway_clock(tmp_path, monkeypatch) -> None:
    tool = _make_tool(tmp_path)
    monkeypatch.setattr("nanobot.agent.tools.cron.time", SimpleNamespace(time=lambda: 1_900_000_000.125))
    with request_context(RequestContext("telegram", "room", session_key="telegram:room")):
        assert "exactly one" in tool._add_job(None, "Check", 60, None, None, None, 60)
        assert "positive" in tool._add_job(None, "Check", None, None, None, None, 0)
        assert "Created job" in tool._add_job(None, "Check", None, None, None, None, 60)
        job, = tool._cron.list_jobs()
        assert job.delete_after_run and job.schedule.kind == "at"
        assert job.schedule.at_ms == 1_900_000_060_125
        tool._update_job(job.id, None, None, None, None, None, None, 90)
        assert tool._cron.get_job(job.id).schedule.at_ms == 1_900_000_090_125


@pytest.mark.parametrize("channel", ["cli", "telegram"])
def test_add_job_warns_when_result_cannot_reach_the_terminal(tmp_path, channel) -> None:
    tool = _make_tool(tmp_path)
    with request_context(RequestContext(channel=channel, chat_id="1", session_key=f"{channel}:1")):
        result = tool._add_job(None, "Stretch break", None, None, None, None, 60)
    assert result.startswith("Created job")
    assert (CRON_UNDELIVERABLE_WARNING in result) == (channel == "cli")
    assert len(tool._cron.list_jobs()) == 1


def test_add_job_schedule_and_message_validation(tmp_path) -> None:
    ctx = RequestContext(channel="telegram", chat_id="chat-1", session_key="telegram:chat-1")

    multi_dir = tmp_path / "multi"
    multi_dir.mkdir()
    tool = _make_tool(multi_dir)
    with request_context(ctx):
        result = tool._add_job(None, "Morning standup", 60, "0 8 * * *", None, None)
    assert result == "Error: exactly one of after_seconds, every_seconds, cron_expr, or at is required"
    assert tool._cron.list_jobs() == []

    for every_seconds in (0, -60):
        case_dir = tmp_path / f"non_pos_{every_seconds}"
        case_dir.mkdir()
        tool = _make_tool(case_dir)
        with request_context(ctx):
            result = tool._add_job(None, "Morning standup", every_seconds, None, None, None)
        assert result == "Error: every_seconds must be a positive integer", every_seconds
        assert tool._cron.list_jobs(include_disabled=True) == [], every_seconds

    empty_msg_dir = tmp_path / "empty_msg"
    empty_msg_dir.mkdir()
    tool = _make_tool(empty_msg_dir)
    with request_context(ctx):
        result = tool._add_job(None, "", 60, None, None, None)
    assert "action='add' requires a non-empty 'message'" in result
    assert "Retry including message=" in result


def test_schema_and_param_validation(tmp_path) -> None:
    tool = _make_tool(tmp_path)

    assert tool.parameters["required"] == ["action"]
    for disallowed in ("oneOf", "anyOf", "allOf", "not"):
        assert disallowed not in tool.parameters, (
            f"Top-level '{disallowed}' is rejected by OpenAI Codex/Responses tool schemas"
        )
    message_desc = tool.parameters["properties"]["message"]["description"]
    assert "REQUIRED" in message_desc and "action='add'" in message_desc
    job_id_desc = tool.parameters["properties"]["job_id"]["description"]
    assert "REQUIRED" in job_id_desc and "action='remove'" in job_id_desc

    assert "message is required when action='add'" in tool.validate_params({"action": "add"})
    assert tool.validate_params({"action": "list"}) == []
    assert "job_id is required when action='remove'" in tool.validate_params({"action": "remove"})

    for every_seconds in (0, -60):
        errors = tool.validate_params(
            {"action": "add", "message": "Morning standup", "every_seconds": every_seconds}
        )
        assert any("every_seconds" in error for error in errors), every_seconds


def test_add_job_session_binding_and_origin_capture(tmp_path) -> None:
    bind_dir = tmp_path / "bind"
    bind_dir.mkdir()
    tool = _make_tool(bind_dir)
    with request_context(
        RequestContext(channel="telegram", chat_id="chat-1", session_key="telegram:chat-1")
    ):
        result = tool._add_job(None, "Morning standup", 60, None, None, None)
    assert result.startswith("Created job")
    job = tool._cron.list_jobs()[0]
    assert job.payload.session_key == "telegram:chat-1"
    assert job.payload.origin_channel == "telegram"
    assert job.payload.origin_chat_id == "chat-1"
    assert job.payload.origin_metadata == {}
    assert job.payload.channel is None
    assert job.payload.to is None

    no_key_dir = tmp_path / "no_key"
    no_key_dir.mkdir()
    tool = _make_tool(no_key_dir)
    with request_context(RequestContext(channel="telegram", chat_id="chat-1")):
        result = tool._add_job(None, "Background refresh", 60, None, None, None)
    assert result == "Error: scheduled cron jobs must be created from a chat session"
    assert tool._cron.list_jobs() == []

    meta_dir = tmp_path / "meta"
    meta_dir.mkdir()
    tool = _make_tool(meta_dir)
    meta = {"slack": {"thread_ts": "111.222", "channel_type": "channel"}}
    with request_context(
        RequestContext(
            channel="slack",
            chat_id="C99",
            metadata=meta,
            session_key="slack:C99:111.222",
        )
    ):
        result = tool._add_job("test", "say hi", 60, None, None, None)
    assert "Created job" in result
    jobs = tool._cron.list_jobs()
    assert len(jobs) == 1
    assert jobs[0].payload.session_key == "slack:C99:111.222"
    assert jobs[0].payload.origin_channel == "slack"
    assert jobs[0].payload.origin_chat_id == "C99"
    assert jobs[0].payload.origin_metadata == meta
    assert jobs[0].payload.channel is None
    assert jobs[0].payload.to is None
    assert jobs[0].payload.channel_meta == {}


@pytest.mark.asyncio
async def test_legacy_zero_interval_job_can_be_listed_repaired_and_removed(tmp_path) -> None:
    tool = _make_tool(tmp_path)
    store_path = tool._cron.store_path
    store_path.parent.mkdir(parents=True)
    store_path.write_text(json.dumps({
        "version": 1,
        "jobs": [{
            "id": "legacy-zero",
            "name": "Legacy reminder",
            "enabled": True,
            "schedule": {"kind": "every", "everyMs": 0},
            "payload": {"kind": "agent_turn", "message": "hello", **_bound_chat()},
        }],
    }), encoding="utf-8")

    assert "Legacy reminder" in await tool.execute(action="list")
    renamed = tool._cron.update_job("legacy-zero", name="Repair me")
    assert isinstance(renamed, CronJob)
    assert renamed.schedule.every_ms == 0
    repaired = tool._cron.update_job(
        "legacy-zero", schedule=CronSchedule(kind="every", every_ms=60_000),
    )
    assert isinstance(repaired, CronJob)
    assert repaired.state.next_run_at_ms is not None

    reloaded = _make_tool(tmp_path)
    assert "Repair me" in await reloaded.execute(action="list")
    with request_context(RequestContext(
        channel="websocket", chat_id="chat-1", session_key="websocket:chat-1",
    )):
        await reloaded.execute(action="remove", job_id="legacy-zero")
    assert _make_tool(tmp_path)._cron.list_jobs(include_disabled=True) == []


class _SvcStub:
    def list_jobs(self, include_disabled=False):
        return []

    def get_job(self, _job_id):
        return None

    def remove_job(self, _job_id):
        return "not-found"

    def add_job(self, **kwargs):
        class _J:
            pass

        j = _J()
        j.id = "id1"
        j.name = kwargs.get("name", "x")
        return j


@pytest.fixture
def registry() -> Iterator[ToolRegistry]:
    tool = CronTool(_SvcStub(), default_timezone="UTC")
    reg = ToolRegistry()
    reg.register(tool)
    with request_context(
        RequestContext(channel="channel", chat_id="chat-id", session_key="channel:chat-id")
    ):
        yield reg


class TestSchemaContract:
    def test_list_accepted_without_message(self, registry: ToolRegistry) -> None:
        _, _, err = registry.prepare_call("cron", {"action": "list"})
        assert err is None

    def test_remove_accepted_without_message(self, registry: ToolRegistry) -> None:
        _, _, err = registry.prepare_call("cron", {"action": "remove", "job_id": "abc"})
        assert err is None

    def test_add_with_message_accepted(self, registry: ToolRegistry) -> None:
        _, _, err = registry.prepare_call(
            "cron", {"action": "add", "message": "ping", "at": "2030-01-01T00:00:00"}
        )
        assert err is None

    def test_add_without_message_surfaces_actionable_runtime_error(
        self, registry: ToolRegistry
    ) -> None:
        tool = registry._tools["cron"]  # type: ignore[attr-defined]
        out = asyncio.run(tool.execute(action="add", at="2030-01-01T00:00:00"))
        assert "message" in out
        assert "add" in out
        assert "Retry" in out or "retry" in out


async def test_invalid_action_returns_tool_error_and_allows_correction(registry):
    arguments = {"action": ["list"]}
    result = await registry.execute("cron", arguments)

    assert is_tool_error_result(result)
    assert "action:" in result and "string" in result
    assert arguments == {"action": ["list"]}
    assert await registry.execute("cron", {"action": "list"}) == "No scheduled jobs."


def _registry(service: CronService, *, default_timezone: str | None = None) -> ToolRegistry:
    tools = ToolRegistry()
    tools.register(
        CronTool(service, default_timezone=default_timezone)
        if default_timezone is not None
        else CronTool(service)
    )
    return tools


def _history_job(service: CronService):
    return service.add_job(
        name="Daily report",
        schedule=CronSchedule(kind="cron", expr="0 9 * * *", tz="America/Denver"),
        message="Check open pull requests",
        session_key="websocket:chat-1", origin_channel="websocket", origin_chat_id="chat-1",
    )


@pytest.mark.parametrize("limit", [2, 2.0])
async def test_history_reads_recent_runs_without_changing_job(tmp_path: Path, monkeypatch, limit) -> None:
    now = 1773673200000
    monkeypatch.setattr(cron_service, "_now_ms", lambda: now)
    outcomes = iter(["ok"] * 5 + ["error", "skipped"])

    async def run(_job):
        nonlocal now
        now += 125
        outcome = next(outcomes)
        if outcome == "error":
            raise RuntimeError("Report failed")
        if outcome == "skipped":
            raise CronJobSkippedError("Chat busy")
        return "Report ready"

    path = tmp_path / "jobs.json"
    service = CronService(path, on_job=run)
    job = _history_job(service)
    for _ in range(7):
        await run_cron_job(service, job.id, force=True)
        now += 60_000
    service.enable_job(job.id, enabled=False)
    reloaded = CronService(path)
    saved_job = reloaded.get_job(job.id)
    assert saved_job is not None
    before = path.read_bytes()
    tools = _registry(reloaded)

    default = await tools.execute("cron", {"action": "history", "job_id": job.id})
    assert len([line for line in default.splitlines() if line.startswith("- ")]) == 5
    limited = await tools.execute("cron", {"action": "history", "job_id": job.id, "limit": limit})
    assert "Report failed" in limited and "Chat busy" in limited
    assert "125ms" in limited and "America/Denver" in limited
    assert "ok" not in limited
    assert limited.index("skipped") < limited.index("error")
    latest = saved_job.state.run_history[-1]
    timestamp = datetime.fromtimestamp(latest.run_at_ms / 1000, ZoneInfo("America/Denver")).isoformat()
    assert timestamp in limited
    assert path.read_bytes() == before


async def test_history_reports_no_runs_for_existing_job(tmp_path: Path) -> None:
    service = CronService(tmp_path / "jobs.json")
    job = _history_job(service)
    result = await _registry(service).execute("cron", {"action": "history", "job_id": job.id})
    assert "No recorded runs" in result
    assert job.id in result


async def test_history_requires_job_id(tmp_path: Path) -> None:
    result = await _registry(CronService(tmp_path / "jobs.json")).execute("cron", {"action": "history"})
    assert "job_id is required" in result


async def test_history_reports_unknown_job(tmp_path: Path) -> None:
    result = await _registry(CronService(tmp_path / "jobs.json")).execute(
        "cron", {"action": "history", "job_id": "missing"},
    )
    assert "job missing not found" in result


@pytest.mark.parametrize("limit, reason", [
    (0, "is less than the minimum of 1"),
    (21, "is greater than the maximum of 20"),
])
async def test_history_validates_limit(tmp_path: Path, limit: int, reason: str) -> None:
    result = await _registry(CronService(tmp_path / "jobs.json")).execute(
        "cron", {"action": "history", "job_id": "test", "limit": limit},
    )
    assert f"limit: {limit} {reason}" in result


async def test_pause_resume_preserves_job_and_history(tmp_path: Path) -> None:
    store_path = tmp_path / "jobs.json"

    async def complete(_job: CronJob) -> str:
        return "Report completed"

    service = CronService(store_path, on_job=complete)
    job = service.add_job(
        name="Morning report",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="Summarize open pull requests",
        session_key="websocket:chat-1",
        origin_channel="websocket",
        origin_chat_id="chat-1",
    )
    await run_cron_job(service, job.id, force=True)
    job = service.get_job(job.id)
    assert job is not None and job.state.run_history
    original = (job.id, asdict(job.schedule), asdict(job.payload), list(job.state.run_history))
    tools = _registry(service)

    await tools.execute("cron", {"action": "disable", "job_id": job.id})
    paused = CronService(store_path).get_job(job.id)
    assert paused is not None and not paused.enabled
    assert paused.state.next_run_at_ms is None
    assert job.name not in await tools.execute("cron", {"action": "list"})
    listing = await tools.execute("cron", {"action": "list", "include_disabled": True})
    assert job.name in listing and "disabled" in listing

    await tools.execute("cron", {"action": "enable", "job_id": job.id})
    resumed = CronService(store_path).get_job(job.id)
    assert resumed is not None and resumed.enabled
    assert resumed.state.next_run_at_ms is not None
    assert (resumed.id, asdict(resumed.schedule), asdict(resumed.payload), resumed.state.run_history) == original


async def test_pause_during_run_keeps_next_run_empty(tmp_path: Path) -> None:
    entered = asyncio.Event()
    release = asyncio.Event()

    async def run_report(_job: CronJob) -> None:
        entered.set()
        await release.wait()

    service = CronService(tmp_path / "jobs.json", on_job=run_report)
    await service.start()
    try:
        job = service.add_job(
            name="Report", schedule=CronSchedule(kind="every", every_ms=60_000),
            message="Check open pull requests", **_bound_chat(),
        )
        tools = _registry(service)
        assert service.run_now(job.id)
        await asyncio.wait_for(entered.wait(), 3)
        check = service._checks[job.id]
        await tools.execute("cron", {"action": "disable", "job_id": job.id})
        paused = service.get_job(job.id)
        assert paused is not None and not paused.enabled and paused.state.next_run_at_ms is None
        release.set()
        await asyncio.wait_for(check, 3)

        listing = await tools.execute("cron", {"action": "list", "include_disabled": True})
        assert job.name in listing and "Status: disabled" in listing
        assert "Next run:" not in listing
        saved = CronService(service.store_path).get_job(job.id)
        assert saved is not None and not saved.enabled
        assert len(saved.state.run_history) == 1
        assert saved.state.next_run_at_ms is None
    finally:
        release.set()
        await service.aclose()


async def test_legacy_delivery_job_can_pause_and_resume_after_reload(tmp_path: Path) -> None:
    path = tmp_path / "jobs.json"
    path.write_text(json.dumps({"version": 1, "jobs": [{
        "id": "legacy-1", "name": "Legacy reminder", "enabled": True,
        "schedule": {"kind": "every", "everyMs": 60_000},
        "payload": {"kind": "agent_turn", "message": "check status", "deliver": True,
                    "channel": "telegram", "to": "user-1", "channelMeta": {"message_thread_id": 42},
                    "sessionKey": "telegram:user-1:topic:42"},
        "state": {}, "createdAtMs": 1, "updatedAtMs": 1,
    }]}), encoding="utf-8")
    for action, enabled in (("disable", False), ("enable", True)):
        tools = _registry(CronService(path))
        schema = json.dumps(tools.get_definitions(), sort_keys=True)
        result = await tools.execute("cron", {"action": action, "job_id": "legacy-1"})
        assert result.startswith("Enabled" if enabled else "Disabled")
        assert json.dumps(tools.get_definitions(), sort_keys=True) == schema
        listing = await tools.execute("cron", {"action": "list", "include_disabled": True})
        assert "legacy-1" in listing
        saved = CronService(path).get_job("legacy-1")
        assert saved is not None and saved.enabled is enabled
        assert saved.payload.session_key == "telegram:user-1:topic:42"
        assert saved.payload.origin_channel == "telegram"
        assert saved.payload.origin_chat_id == "user-1"
        assert saved.payload.origin_metadata == {"message_thread_id": 42}


@pytest.mark.parametrize("action", ["enable", "disable"])
async def test_tool_cannot_toggle_system_job(tmp_path: Path, action: str) -> None:
    service = CronService(tmp_path / "jobs.json")
    job = service.register_system_job(CronJob(
        id="dream",
        name="dream",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        payload=CronPayload(kind="system_event", message="dream"),
    ))
    result = await _registry(service).execute("cron", {"action": action, "job_id": job.id})
    assert "protected" in result
    assert job.enabled


async def test_tool_cannot_enable_job_without_linked_chat(tmp_path: Path) -> None:
    service = CronService(tmp_path / "jobs.json")
    job = service.add_job(
        name="Legacy job", schedule=CronSchedule(kind="every", every_ms=60_000), message="report",
    )
    result = await _registry(service).execute("cron", {"action": "enable", "job_id": job.id})
    assert "linked chat" in result
    assert not job.enabled


@pytest.mark.parametrize("action", ["enable", "disable"])
async def test_toggle_requires_job_id(tmp_path: Path, action: str) -> None:
    tools = _registry(CronService(tmp_path / "jobs.json"))
    result = await tools.execute("cron", {"action": action})
    assert "job_id" in result and "required" in result


@pytest.mark.parametrize("action", ["enable", "disable"])
async def test_toggle_reports_missing_job(tmp_path: Path, action: str) -> None:
    tools = _registry(CronService(tmp_path / "jobs.json"))
    result = await tools.execute("cron", {"action": action, "job_id": "missing"})
    assert "not found" in result


def _update_job(service, *, delete_after_run=False):
    schedule = CronSchedule(kind="cron", expr="0 9 * * *", tz="America/Denver")
    if delete_after_run:
        schedule = CronSchedule(kind="at", at_ms=int(datetime(2099, 1, 2, tzinfo=timezone.utc).timestamp() * 1000))
    return service.add_job(
        name="Daily report", message="Check open issues",
        schedule=schedule,
        session_key="websocket:reports", origin_channel="websocket", origin_chat_id="reports",
        delete_after_run=delete_after_run,
    )


async def test_update_text_keeps_schedule_routing_and_history(tmp_path: Path):
    async def run(_job):
        return "Report ready"

    path = tmp_path / "jobs.json"
    service = CronService(path, on_job=run)
    job = _update_job(service)
    await run_cron_job(service, job.id, force=True)
    before = service.get_job(job.id)
    identity = (before.id, asdict(before.schedule), before.state.next_run_at_ms, list(before.state.run_history))
    route = (before.payload.session_key, before.payload.origin_channel, before.payload.origin_chat_id)
    result = await _registry(service, default_timezone="UTC").execute("cron", {
        "action": "update", "job_id": job.id, "name": "Issue report", "message": "Check only assigned issues",
    })
    assert "Updated" in result
    saved = CronService(path).get_job(job.id)
    assert saved.name == "Issue report" and saved.payload.message == "Check only assigned issues"
    assert (saved.id, asdict(saved.schedule), saved.state.next_run_at_ms, saved.state.run_history) == identity
    assert (saved.payload.session_key, saved.payload.origin_channel, saved.payload.origin_chat_id) == route


@pytest.mark.parametrize("tz, supplied_tz, expected", [
    ("America/Denver", None, "America/Denver"),
    (None, None, None),
    ("America/Denver", "UTC", "UTC"),
])
async def test_update_cron_uses_supplied_or_existing_timezone(tmp_path: Path, tz, supplied_tz, expected):
    service = CronService(tmp_path / "jobs.json")
    job = _update_job(service)
    service.update_job(job.id, schedule=CronSchedule(kind="cron", expr="0 9 * * *", tz=tz))
    before = service.get_job(job.id)
    next_run = before.state.next_run_at_ms
    params = {"action": "update", "job_id": job.id, "cron_expr": "0 10 * * *"}
    if supplied_tz is not None:
        params["tz"] = supplied_tz
    result = await _registry(service, default_timezone="UTC").execute("cron", params)
    assert "Updated" in result
    saved = service.get_job(job.id)
    assert saved.schedule.expr == "0 10 * * *"
    assert saved.schedule.tz == expected
    assert saved.state.next_run_at_ms != next_run
    assert saved.payload.message == "Check open issues"


async def test_update_keeps_disabled_task_disabled(tmp_path: Path):
    service = CronService(tmp_path / "jobs.json")
    job = _update_job(service)
    service.enable_job(job.id, False)
    result = await _registry(service, default_timezone="UTC").execute("cron", {
        "action": "update", "job_id": job.id, "every_seconds": 120,
    })
    assert "Updated" in result
    saved = service.get_job(job.id)
    assert saved.schedule.kind == "every" and saved.schedule.every_ms == 120_000
    assert not saved.enabled and saved.state.next_run_at_ms is None


@pytest.mark.parametrize("delete_after_run", [False, True])
async def test_update_preserves_existing_one_time_deletion_policy(tmp_path: Path, delete_after_run):
    service = CronService(tmp_path / "jobs.json")
    job = _update_job(service, delete_after_run=delete_after_run)
    result = await _registry(service, default_timezone="UTC").execute("cron", {
        "action": "update", "job_id": job.id, "at": "2099-01-01T09:00:00+00:00",
    })
    assert "Updated" in result
    assert service.get_job(job.id).delete_after_run == delete_after_run
    await run_cron_job(service, job.id, force=True)
    saved = service.get_job(job.id)
    if delete_after_run:
        assert saved is None
    else:
        assert saved is not None and not saved.enabled
        assert len(saved.state.run_history) == 1


@pytest.mark.parametrize("changes, error", [
    ({}, "at least one"),
    ({"name": " "}, "name must not be empty"),
    ({"message": " "}, "message must not be empty"),
    ({"every_seconds": 30, "cron_expr": "0 10 * * *"}, "exactly one"),
    ({"name": "Renamed", "message": "New instruction", "cron_expr": "not a cron"}, "invalid cron expression"),
    ({"name": "Renamed", "message": "New instruction", "cron_expr": "0 9 31 4 *"}, "next run"),
    ({"cron_expr": "0 10 * * *", "tz": "Bad/Zone"}, "unknown timezone"),
    ({"tz": "UTC"}, "tz can only"),
    ({"at": "2000-01-01T00:00:00+00:00"}, "not in the future"),
])
async def test_invalid_update_keeps_task_unchanged(tmp_path: Path, changes, error):
    service = CronService(tmp_path / "jobs.json")
    job = _update_job(service)
    before = asdict(service.get_job(job.id))
    result = await _registry(service, default_timezone="UTC").execute("cron", {"action": "update", "job_id": job.id, **changes})
    assert is_tool_error_result(result)
    assert error in result
    assert asdict(service.get_job(job.id)) == before


async def test_update_requires_job_id(tmp_path: Path):
    result = await _registry(CronService(tmp_path / "jobs.json"), default_timezone="UTC").execute(
        "cron", {"action": "update", "name": "Renamed"},
    )
    assert "job_id is required" in result


async def test_update_reports_missing_task(tmp_path: Path):
    result = await _registry(CronService(tmp_path / "jobs.json"), default_timezone="UTC").execute(
        "cron", {"action": "update", "job_id": "missing", "name": "Renamed"},
    )
    assert "job missing not found" in result


async def test_update_protects_system_task(tmp_path: Path):
    service = CronService(tmp_path / "jobs.json")
    job = service.register_system_job(CronJob(
        id="dream", name="dream", schedule=CronSchedule(kind="every", every_ms=60_000),
        payload=CronPayload(kind="system_event"),
    ))
    result = await _registry(service, default_timezone="UTC").execute(
        "cron", {"action": "update", "job_id": job.id, "name": "Renamed"},
    )
    assert "protected" in result
    assert service.get_job(job.id).name == "dream"
