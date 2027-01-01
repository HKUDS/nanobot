from __future__ import annotations

import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest

from nanobot.llm_usage.context import LLMUsageSource, source_from_request
from nanobot.llm_usage.models import LLMCallRecord
from nanobot.llm_usage.store import SCHEMA_VERSION, LLMUsageStore
from nanobot.providers.base import LLMUsage


def _timestamp(value: str) -> int:
    return int(datetime.fromisoformat(value).timestamp() * 1000)


def _call(
    started_at: str,
    *,
    provider: str = "openai",
    model: str = "gpt-5",
    source: LLMUsageSource = "user",
    usage: LLMUsage | None = None,
    finish_reason: str = "stop",
    error_kind: str | None = None,
) -> LLMCallRecord:
    return LLMCallRecord(
        started_at_ms=_timestamp(started_at),
        duration_ms=250,
        provider=provider,
        model=model,
        source=source,
        stream=True,
        finish_reason=finish_reason,
        usage=usage,
        error_status_code=429 if finish_reason == "error" else None,
        error_kind=error_kind or ("rate_limit" if finish_reason == "error" else None),
    )


def test_store_metadata_bounds_and_failure_sanitization(tmp_path: Path) -> None:
    meta_path = tmp_path / "meta" / "llm_usage.sqlite3"
    meta_path.parent.mkdir()
    store = LLMUsageStore(meta_path)
    store.record(
        _call(
            "2026-06-03T00:00:00+00:00",
            usage=LLMUsage.reported(input_tokens=100, output_tokens=20),
        )
    )
    with sqlite3.connect(meta_path) as connection:
        connection.row_factory = sqlite3.Row
        row = dict(connection.execute("SELECT * FROM llm_calls ORDER BY started_at_ms DESC, id DESC LIMIT 1").fetchone())
        version = connection.execute("PRAGMA user_version").fetchone()[0]
        mode = connection.execute("PRAGMA journal_mode").fetchone()[0]
    assert row["provider"] == "openai"
    assert row["model"] == "gpt-5"
    assert row["total_tokens"] == 120
    assert not {
        "messages",
        "prompt",
        "content",
        "response",
        "tool_calls",
        "error_type",
        "error_code",
    } & set(row)
    assert version == SCHEMA_VERSION
    assert str(mode).lower() == "wal"

    cancel_path = tmp_path / "cancelled" / "llm_usage.sqlite3"
    cancel_path.parent.mkdir()
    cancel_store = LLMUsageStore(cancel_path)
    cancel_store.record(
        _call(
            "2026-06-03T00:00:00+00:00",
            finish_reason="cancelled",
            error_kind="provider payload: secret text",
        )
    )
    payload = cancel_store.usage_payload(now=datetime(2026, 6, 3, 12, tzinfo=timezone.utc))
    assert payload["failed_requests_30d"] == 1
    with sqlite3.connect(cancel_path) as connection:
        assert connection.execute("SELECT error_kind FROM llm_calls LIMIT 1").fetchone()[0] == "other"


def test_failed_calls_do_not_evict_heatmap_history(tmp_path: Path) -> None:
    path = tmp_path / "llm_usage.sqlite3"
    store = LLMUsageStore(path)
    now = datetime.now(timezone.utc)
    yesterday = now - timedelta(days=1)
    store.record(_call(yesterday.isoformat(), usage=LLMUsage.reported(input_tokens=10, output_tokens=2)))
    store.close()
    with sqlite3.connect(path) as connection:
        connection.execute(
            """
            WITH RECURSIVE retries(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM retries WHERE n<99999)
            INSERT INTO llm_calls (started_at_ms, duration_ms, provider, model, source, stream, finish_reason)
            SELECT ?, 1, 'openai', 'gpt-5', 'dream', 1, 'error' FROM retries
            """,
            (int(now.timestamp() * 1000),),
        )
    store = LLMUsageStore(path)
    store.record(_call(now.isoformat(), finish_reason="error"))
    overview = store.usage_payload(view="overview", now=now)
    assert overview["days"][0]["date"] == yesterday.date().isoformat()
    assert overview["total_tokens_365d"] == 12
    assert overview["failed_requests_30d"] == 100_000
    assert store.count() == 100_001


def test_usage_windows_do_not_delete_older_calls(tmp_path: Path) -> None:
    store = LLMUsageStore(tmp_path / "llm_usage.sqlite3")
    old = datetime(2020, 1, 1, tzinfo=timezone.utc)
    store.record(_call(old.isoformat(), usage=LLMUsage.reported(input_tokens=100, output_tokens=20)))
    store.record(_call("2026-06-03T00:00:00+00:00", usage=LLMUsage.reported(input_tokens=10, output_tokens=2)))
    assert store.usage_payload(now=datetime(2026, 6, 3, tzinfo=timezone.utc))["total_tokens"] == 12
    assert store.usage_payload(now=old)["total_tokens_365d"] == 120


def test_usage_payload_aggregation_and_cache_partitioning(tmp_path: Path) -> None:
    agg_dir = tmp_path / "agg"
    agg_dir.mkdir()
    store = LLMUsageStore(agg_dir / "llm_usage.sqlite3")
    for call in (
        _call(
            "2026-06-02T23:30:00+00:00",
            usage=LLMUsage.reported(
                input_tokens=100,
                output_tokens=20,
                cache_read_tokens=40,
                cache_write_tokens=10,
            ),
        ),
        _call(
            "2026-06-03T01:00:00+00:00",
            source="api",
            usage=LLMUsage.reported(input_tokens=50, output_tokens=5).with_timing(
                generation_ms=2500,
                ttft_ms=200,
            ),
        ),
        _call(
            "2026-06-03T02:00:00+00:00",
            provider="anthropic",
            model="claude-sonnet-4",
            source="dream",
            usage=LLMUsage.estimated(input_tokens=30, output_tokens=10),
        ),
        _call(
            "2026-06-03T03:00:00+00:00",
            provider="anthropic",
            model="claude-sonnet-4",
            source="system",
            finish_reason="error",
        ),
    ):
        store.record(call)
    payload = store.usage_payload(
        timezone_name="Asia/Shanghai",
        now=datetime(2026, 6, 3, 8, tzinfo=timezone.utc),
    )
    assert payload["total_tokens_30d"] == 215
    assert payload["reported_tokens_30d"] == 175
    assert payload["estimated_tokens_30d"] == 40
    assert payload["requests_30d"] == 4
    assert payload["failed_requests_30d"] == 1
    assert payload["cache_read_tokens_30d"] == 40
    assert payload["cache_read_observed_input_tokens_30d"] == 100
    assert payload["cache_read_rate_30d"] == 0.4
    assert payload["model_days_30d"] == [
        {
            "date": "2026-06-03",
            "provider": "anthropic",
            "model": "claude-sonnet-4",
            "total_tokens": 40,
            "measured_output_tokens": 0,
            "generation_ms": 0,
            "ttft_ms": 0,
            "timed_requests": 0,
            "cache_read_tokens": 0,
            "cache_read_observed_input_tokens": 0,
        },
        {
            "date": "2026-06-03",
            "provider": "openai",
            "model": "gpt-5",
            "total_tokens": 175,
            "measured_output_tokens": 5,
            "generation_ms": 2500,
            "ttft_ms": 200,
            "timed_requests": 1,
            "cache_read_tokens": 40,
            "cache_read_observed_input_tokens": 100,
        },
    ]
    day = payload["days"][0]
    assert day["date"] == "2026-06-03"
    assert day["requests"] == 4
    assert day["reported_requests"] == 2
    assert day["estimated_requests"] == 1
    assert day["cache_miss_tokens"] == 50
    assert day["cache_unknown_tokens"] == 80
    assert day["sources"]["api"]["cache_read_observed_input_tokens"] == 0
    assert day["sources"]["user"]["cache_read_observed_input_tokens"] == 100
    assert {(row["provider"], row["model"]) for row in payload["providers_30d"]} == {
        ("openai", "gpt-5"),
        ("anthropic", "claude-sonnet-4"),
    }

    for with_read_call in (False, True):
        part_dir = tmp_path / f"partition_{with_read_call}"
        part_dir.mkdir()
        part_store = LLMUsageStore(part_dir / "llm_usage.sqlite3")
        part_store.record(_call(
            "2026-06-03T00:00:00+00:00",
            usage=LLMUsage.reported(input_tokens=100, output_tokens=20, cache_write_tokens=100),
        ))
        if with_read_call:
            part_store.record(_call(
                "2026-06-03T00:01:00+00:00",
                usage=LLMUsage.reported(
                    input_tokens=100, output_tokens=20,
                    cache_read_tokens=100, cache_write_tokens=0,
                ),
            ))
        part_payload = part_store.usage_payload(now=datetime(2026, 6, 3, 12, tzinfo=timezone.utc))
        part_day = part_payload["days"][0]
        assert part_day["cache_write_tokens"] == 100
        assert part_day["cache_read_tokens"] == (100 if with_read_call else 0)
        assert part_day["cache_miss_tokens"] == 0
        assert part_day["cache_unknown_tokens"] == 0
        assert sum(part_day[key] for key in (
            "cache_read_tokens", "cache_write_tokens", "cache_miss_tokens",
            "cache_unknown_tokens", "output_tokens",
        )) == part_day["total_tokens"]

    zero_dir = tmp_path / "zero_cache"
    zero_dir.mkdir()
    zero_store = LLMUsageStore(zero_dir / "llm_usage.sqlite3")
    zero_store.record(
        _call(
            "2026-06-03T00:00:00+00:00",
            usage=LLMUsage.reported(input_tokens=80, output_tokens=5, cache_read_tokens=0),
        )
    )
    zero_payload = zero_store.usage_payload(now=datetime(2026, 6, 3, 12, tzinfo=timezone.utc))
    assert zero_payload["cache_read_tokens_30d"] == 0
    assert zero_payload["cache_read_observed_input_tokens_30d"] == 80
    assert zero_payload["cache_read_rate_30d"] == 0.0


def test_usage_payload_caching_invalidation_and_concurrency(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    iso_dir = tmp_path / "cache_iso"
    iso_dir.mkdir()
    iso_store = LLMUsageStore(iso_dir / "llm_usage.sqlite3")
    first_call = _call(
        "2026-06-03T00:00:00+00:00",
        usage=LLMUsage.reported(input_tokens=10, output_tokens=2),
    )
    iso_store.record(first_call)
    kwargs = {"now": datetime(2026, 6, 3, 12, tzinfo=timezone.utc)}
    first = iso_store.usage_payload(**kwargs)
    first["days"].clear()
    cached = iso_store.usage_payload(**kwargs)
    assert cached["total_tokens"] == 12
    assert cached["days"]
    iso_store.record(first_call)
    assert iso_store.usage_payload(**kwargs)["total_tokens"] == 24

    pid_dir = tmp_path / "cache_pid"
    pid_dir.mkdir()
    pid_path = pid_dir / "llm_usage.sqlite3"
    pid_store = LLMUsageStore(pid_path)
    other_store = LLMUsageStore(pid_path)
    pid_store.record(_call("2026-06-03T00:00:00+00:00", usage=LLMUsage.reported(input_tokens=1, output_tokens=0)))
    assert pid_store.usage_payload(**kwargs)["total_tokens"] == 1
    other_store.record(_call("2026-06-03T00:01:00+00:00", usage=LLMUsage.reported(input_tokens=2, output_tokens=0)))
    pid_store._connection_pid = -1
    assert pid_store.usage_payload(**kwargs)["total_tokens"] == 3
    other_store.close()

    lock_dir = tmp_path / "writer_lock"
    lock_dir.mkdir()
    lock_store = LLMUsageStore(lock_dir / "llm_usage.sqlite3")
    lock_store.record(first_call)
    query_started = threading.Event()
    release_query = threading.Event()
    record_finished = threading.Event()
    original_daily_rows = lock_store._daily_rows

    def slow_daily_rows(**row_kwargs: Any):
        query_started.set()
        assert release_query.wait(timeout=2)
        return original_daily_rows(**row_kwargs)

    def record_call() -> None:
        lock_store.record(first_call)
        record_finished.set()

    with monkeypatch.context() as mp:
        mp.setattr(lock_store, "_daily_rows", slow_daily_rows)
        query_thread = threading.Thread(target=lambda: lock_store.usage_payload(**kwargs))
        record_thread = threading.Thread(target=record_call)
        query_thread.start()
        assert query_started.wait(timeout=2)
        record_thread.start()
        try:
            assert record_finished.wait(timeout=0.5)
        finally:
            release_query.set()
            query_thread.join(timeout=2)
            record_thread.join(timeout=2)
    assert not query_thread.is_alive()
    assert not record_thread.is_alive()

    dash_dir = tmp_path / "dashboard"
    dash_dir.mkdir()
    dash_path = dash_dir / "llm_usage.sqlite3"
    dash_store = LLMUsageStore(dash_path)
    for call in (
        _call("2026-05-04T12:00:00+00:00", usage=LLMUsage.reported(input_tokens=100, output_tokens=0)),
        _call("2026-06-03T12:00:00+00:00", usage=LLMUsage.reported(input_tokens=10, output_tokens=2)),
    ):
        dash_store.record(call)
    queries = []
    daily_rows = dash_store._daily_rows

    def count_daily_rows(**row_kwargs):
        queries.append((row_kwargs["start_ms"], row_kwargs["end_ms"]))
        return daily_rows(**row_kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(dash_store, "_daily_rows", count_daily_rows)
        dash_kwargs = {"now": datetime(2026, 6, 3, 23, tzinfo=timezone.utc), "timezone_name": "UTC"}
        overview = dash_store.usage_payload(view="overview", **dash_kwargs)
        models = dash_store.usage_payload(view="models", **dash_kwargs)
        assert overview["range_start"] == "2025-05-29"
        assert overview["range_end"] == "2026-06-03"
        assert overview["total_tokens"] == 112
        assert overview["total_tokens_30d"] == 12
        assert overview["total_tokens_365d"] == 112
        assert overview["peak_day_tokens"] == 100
        assert "providers_30d" not in overview
        assert "revision" in overview
        assert models["days"] == overview["days"]
        assert models["providers_30d"][0]["total_tokens"] == 12
        assert models["model_days_30d"][0]["total_tokens"] == 12
        assert models["revision"] != overview["revision"]
        assert dash_store.usage_payload(view="overview", **dash_kwargs) == overview
        assert dash_store.usage_payload(view="models", **dash_kwargs) == models
        end_ms = _timestamp("2026-06-04T00:00:00+00:00")
        assert queries == [
            (_timestamp("2025-04-30T00:00:00+00:00"), end_ms),
            (_timestamp("2026-06-03T00:00:00+00:00"), end_ms),
        ]

        other = LLMUsageStore(dash_path)
        other.record(_call("2026-06-02T13:00:00+00:00", usage=LLMUsage.reported(input_tokens=5, output_tokens=0)))
        other.close()
        refreshed = dash_store.usage_payload(view="overview", **dash_kwargs)
        assert refreshed["total_tokens_30d"] == 17
        assert refreshed["total_tokens"] == 117
        assert refreshed["revision"] != overview["revision"]
        assert dash_store.usage_payload(view="models", **dash_kwargs)["providers_30d"][0]["total_tokens"] == 17

        next_day = dash_store.usage_payload(
            view="overview", timezone_name="UTC",
            now=datetime(2026, 6, 4, 1, tzinfo=timezone.utc),
        )
        assert next_day["days"] == refreshed["days"]
        assert next_day["range_end"] == "2026-06-04"
        assert next_day["revision"] != refreshed["revision"]


def test_history_refresh_after_midnight_and_late_calls(tmp_path: Path) -> None:
    store = LLMUsageStore(tmp_path / "llm_usage.sqlite3")
    now = datetime(2026, 11, 2, 6, tzinfo=timezone.utc)
    zone = "America/New_York"
    usage = LLMUsage.reported(input_tokens=1, output_tokens=0)
    # The clocks went back on November 1. Both calls are on the same 25-hour local day.
    store.record(_call("2026-11-01T04:00:00+00:00", usage=usage))
    store.record(_call("2026-11-02T04:59:59+00:00", usage=usage))
    assert store.usage_payload(now=now, timezone_name=zone)["days"][0]["total_tokens"] == 2
    store.record(_call("2026-11-02T05:00:00+00:00", usage=usage))
    current = store.usage_payload(now=now, timezone_name=zone)
    assert [row["total_tokens"] for row in current["days"]] == [2, 1]
    store.record(_call("2026-11-02T04:59:59+00:00", usage=usage))
    late = store.usage_payload(now=now, timezone_name=zone)
    assert [row["total_tokens"] for row in late["days"]] == [3, 1]
    assert [row["total_tokens"] for row in late["model_days_30d"]] == [3, 1]
    assert [row["total_tokens"] for row in store.usage_payload(now=now)["days"]] == [1, 3]


def test_scheduled_child_and_parent_report_count_as_cron() -> None:
    assert source_from_request("websocket:child", channel="system", metadata={"_background_check": True}) == "cron"
    report = {"injected_event": "subagent_result", "_delivery_run_id": "run"}
    assert source_from_request("websocket:parent", channel="system", metadata=report) == "cron"


def test_api_and_system_channels_have_explicit_sources() -> None:
    assert source_from_request("shared-session", channel="api", metadata={}) == "api"
    assert source_from_request("shared-session", channel="system", metadata={}) == "system"
