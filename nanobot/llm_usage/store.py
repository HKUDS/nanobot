from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import threading
from collections.abc import Iterable, Iterator
from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal, NamedTuple
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from nanobot.llm_usage.models import LLMCallRecord

SCHEMA_VERSION = 1
_SUMMARY_DAYS = 400

_ERROR_KINDS = frozenset({
    "authentication",
    "cancelled",
    "configuration",
    "connection",
    "content_filter",
    "context_length",
    "empty",
    "http",
    "invalid_request",
    "overloaded",
    "permission",
    "rate_limit",
    "refusal",
    "server_error",
    "timeout",
})
_FINISH_REASONS = frozenset({
    "cancelled",
    "content_filter",
    "error",
    "function_call",
    "length",
    "refusal",
    "stop",
    "tool_calls",
})


def _sum_sql(expression: str) -> str:
    return f"COALESCE(SUM({expression}), 0)"


_AGGREGATES = {
    **{name: _sum_sql(name) for name in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")},
    "cache_read_observed_input_tokens": _sum_sql("CASE WHEN cache_read_tokens IS NOT NULL THEN input_tokens ELSE 0 END"),
    "cache_write_observed_input_tokens": _sum_sql("CASE WHEN cache_write_tokens IS NOT NULL THEN input_tokens ELSE 0 END"),
    "cache_miss_tokens": _sum_sql(
        "CASE WHEN cache_read_tokens IS NOT NULL "
        "THEN input_tokens - cache_read_tokens - COALESCE(cache_write_tokens, 0) ELSE 0 END"
    ),
    "cache_unknown_tokens": _sum_sql(
        "CASE WHEN cache_read_tokens IS NULL THEN input_tokens - COALESCE(cache_write_tokens, 0) ELSE 0 END"
    ),
    **{name: _sum_sql(name) for name in (
        "total_tokens", "reported_tokens", "estimated_tokens", "generation_ms",
        "measured_output_tokens", "ttft_ms", "timed_requests",
    )},
    "requests": "COUNT(*)",
    "successful_requests": _sum_sql("CASE WHEN finish_reason IN ('error', 'cancelled') THEN 0 ELSE 1 END"),
    "failed_requests": _sum_sql("CASE WHEN finish_reason IN ('error', 'cancelled') THEN 1 ELSE 0 END"),
    "reported_requests": _sum_sql(
        "CASE WHEN total_tokens IS NOT NULL AND NOT (estimated_tokens > 0 AND reported_tokens = 0) THEN 1 ELSE 0 END"
    ),
    "estimated_requests": _sum_sql("CASE WHEN estimated_tokens > 0 AND reported_tokens = 0 THEN 1 ELSE 0 END"),
    "duration_ms": _sum_sql("duration_ms"),
}
_AGGREGATE_SQL = ", ".join(f"{expr} AS {name}" for name, expr in _AGGREGATES.items())


def _zone(timezone_name: str | None) -> timezone | ZoneInfo:
    if not timezone_name:
        return timezone.utc
    try:
        return ZoneInfo(timezone_name)
    except ZoneInfoNotFoundError:
        return timezone.utc


def _clean_error_kind(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip().lower()
    if not cleaned:
        return None
    return cleaned if cleaned in _ERROR_KINDS else "other"


def _clean_finish_reason(value: str) -> str:
    cleaned = value.strip().lower()
    return cleaned if cleaned in _FINISH_REASONS else "other"


def _clean_status_code(value: int | None) -> int | None:
    if value is None:
        return None
    try:
        status = int(value)
    except (TypeError, ValueError):
        return None
    return status if 100 <= status <= 599 else None


def _as_int_row(row: sqlite3.Row) -> dict[str, int]:
    return {key: max(0, int(row[key] or 0)) for key in _AGGREGATES}


def _empty_totals() -> dict[str, int]:
    return dict.fromkeys(_AGGREGATES, 0)


def _sum_rows(rows: Iterable[dict[str, Any]]) -> dict[str, int]:
    totals = _empty_totals()
    for row in rows:
        for key in totals:
            totals[key] += row[key]
    return totals


class _PastDays(NamedTuple):
    zone: str
    until_ms: int
    data_version: int
    rows: list[dict[str, Any]]


class LLMUsageStore:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.RLock()
        self._connection: sqlite3.Connection | None = None
        self._connection_pid: int | None = None
        self._write_version = 0
        self._past_days: _PastDays | None = None
        self._cached_payloads: dict[
            str, tuple[tuple[str, str, int, int], dict[str, Any]]
        ] = {}

    def _connect(self) -> sqlite3.Connection:
        pid = os.getpid()
        if self._connection is not None and self._connection_pid == pid:
            return self._connection
        if self._connection is not None:
            self._connection.close()
            self._cached_payloads.clear()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(
            self.path,
            timeout=0.25,
            isolation_level=None,
            check_same_thread=False,
        )
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout = 250")
        connection.execute("PRAGMA journal_mode = WAL")
        connection.execute("PRAGMA synchronous = NORMAL")
        connection.execute("PRAGMA temp_store = MEMORY")
        connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS llm_calls (
                id INTEGER PRIMARY KEY,
                started_at_ms INTEGER NOT NULL,
                duration_ms INTEGER NOT NULL,
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                source TEXT NOT NULL,
                stream INTEGER NOT NULL,
                finish_reason TEXT NOT NULL,
                input_tokens INTEGER,
                output_tokens INTEGER,
                total_tokens INTEGER,
                cache_read_tokens INTEGER,
                cache_write_tokens INTEGER,
                reported_tokens INTEGER,
                estimated_tokens INTEGER,
                generation_ms INTEGER,
                measured_output_tokens INTEGER,
                ttft_ms INTEGER,
                timed_requests INTEGER,
                error_status_code INTEGER,
                error_kind TEXT
            );
            CREATE INDEX IF NOT EXISTS llm_calls_started_at_idx
                ON llm_calls(started_at_ms);
            CREATE INDEX IF NOT EXISTS llm_calls_provider_model_time_idx
                ON llm_calls(provider, model, started_at_ms);
            """
        )
        connection.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
        self._past_days = None
        self._connection = connection
        self._connection_pid = pid
        return connection

    def _read_connection(self) -> sqlite3.Connection:
        connection = sqlite3.connect(
            self.path,
            timeout=0.25,
            isolation_level=None,
        )
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout = 250")
        connection.execute("PRAGMA query_only = ON")
        connection.execute("PRAGMA temp_store = MEMORY")
        return connection

    def close(self) -> None:
        with self._lock:
            if self._connection is not None:
                self._connection.close()
            self._connection = None
            self._connection_pid = None
            self._past_days = None
            self._cached_payloads.clear()

    def record(self, call: LLMCallRecord) -> None:
        usage = call.usage
        usage_data = usage.to_dict() if usage is not None else {}
        values: tuple[object, ...] = (
            call.started_at_ms,
            call.duration_ms,
            call.provider[:120],
            call.model[:240],
            call.source,
            int(call.stream),
            _clean_finish_reason(call.finish_reason),
            *(
                usage_data.get(key)
                for key in (
                    "input_tokens",
                    "output_tokens",
                    "total_tokens",
                    "cache_read_tokens",
                    "cache_write_tokens",
                    "reported_tokens",
                    "estimated_tokens",
                    "generation_ms",
                    "measured_output_tokens",
                    "ttft_ms",
                    "timed_requests",
                )
            ),
            _clean_status_code(call.error_status_code),
            _clean_error_kind(call.error_kind),
        )
        with self._lock:
            connection = self._connect()
            connection.execute(
                """
                INSERT INTO llm_calls (
                    started_at_ms, duration_ms, provider, model, source, stream,
                    finish_reason, input_tokens, output_tokens, total_tokens,
                    cache_read_tokens, cache_write_tokens, reported_tokens,
                    estimated_tokens, generation_ms, measured_output_tokens,
                    ttft_ms, timed_requests, error_status_code, error_kind
                ) VALUES (
                    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                )
                """,
                values,
            )
            self._write_version += 1
            self._cached_payloads.clear()
            # A request finishing after midnight still belongs to the day it started.
            if self._past_days and call.started_at_ms < self._past_days.until_ms:
                self._past_days = None

    def _data_version(self) -> int:
        return int(self._connect().execute("PRAGMA data_version").fetchone()[0])

    def count(self) -> int:
        with self._lock:
            row = self._connect().execute("SELECT COUNT(*) AS count FROM llm_calls").fetchone()
        return int(row["count"] if row is not None else 0)

    def _aggregate(
        self,
        *,
        connection: sqlite3.Connection,
        start_ms: int,
        end_ms: int,
    ) -> list[sqlite3.Row]:
        query = (
            f"SELECT provider, model, {_AGGREGATE_SQL} FROM llm_calls INDEXED BY llm_calls_started_at_idx "
            "WHERE started_at_ms >= ? AND started_at_ms < ? "
            "GROUP BY provider, model ORDER BY total_tokens DESC LIMIT ?"
        )
        return list(connection.execute(query, (start_ms, end_ms, 50)).fetchall())

    def _day_ranges(
        self, connection: sqlite3.Connection, start_ms: int, end_ms: int, zone: timezone | ZoneInfo,
    ) -> Iterator[tuple[str, int, int]]:
        # Convert local midnights, not every request or fixed 24h spans.
        first = connection.execute(
            "SELECT MIN(started_at_ms) FROM llm_calls WHERE started_at_ms >= ? AND started_at_ms < ?",
            (start_ms, end_ms),
        ).fetchone()[0]
        if first is None:
            return
        day = datetime.fromtimestamp(first / 1000, zone).date()
        while start_ms < end_ms:
            tomorrow = day + timedelta(days=1)
            stop_ms = self._midnight_ms(tomorrow, zone)
            yield day.isoformat(), start_ms, stop_ms
            start_ms, day = stop_ms, tomorrow

    def _daily_rows(
        self,
        *,
        connection: sqlite3.Connection,
        start_ms: int,
        end_ms: int,
        zone: timezone | ZoneInfo,
    ) -> list[dict[str, Any]]:
        query = f"""
            SELECT source, {_AGGREGATE_SQL} FROM llm_calls
            WHERE started_at_ms >= ? AND started_at_ms < ?
            GROUP BY source ORDER BY source
        """
        daily: list[dict[str, Any]] = []
        for day, start, stop in self._day_ranges(connection, start_ms, end_ms, zone):
            sources = {str(row["source"]): _as_int_row(row) for row in connection.execute(query, (start, stop))}
            if sources:
                daily.append({"date": day, **_sum_rows(sources.values()), "sources": sources})
        return daily

    @staticmethod
    def _midnight_ms(value: date, zone: timezone | ZoneInfo) -> int:
        return int(datetime.combine(value, datetime.min.time(), tzinfo=zone).timestamp() * 1000)

    def usage_payload(
        self,
        *,
        view: Literal["history", "overview", "models"] = "history",
        timezone_name: str | None = None,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        zone = _zone(timezone_name)
        current = now or datetime.now(timezone.utc)
        if current.tzinfo is None:
            current = current.replace(tzinfo=timezone.utc)
        today = current.astimezone(zone).date()
        today_iso = today.isoformat()
        include_models = view in {"history", "models"}
        zone_name = getattr(zone, "key", "UTC")

        with self._lock:
            data_version = self._data_version()
            write_version = self._write_version
            cache_key = (
                zone_name,
                today_iso,
                write_version,
                data_version,
            )
            cached = self._cached_payloads.get(view)
            if cached is not None and cached[0] == cache_key:
                return deepcopy(cached[1])
            past = self._past_days

        connection = self._read_connection()
        try:
            connection.execute("BEGIN")
            latest = connection.execute("SELECT MAX(started_at_ms) FROM llm_calls").fetchone()[0]
            today_ms = self._midnight_ms(today, zone)
            end_ms = self._midnight_ms(today + timedelta(days=1), zone)
            start_ms = self._midnight_ms(today - timedelta(days=_SUMMARY_DAYS - 1), zone)
            past_rows: list[dict[str, Any]] = []
            if past and past.zone == zone_name and past.until_ms == today_ms:
                # Pin the read snapshot above before checking for writes from another connection.
                with self._lock:
                    if self._past_days is past and past.data_version == self._data_version():
                        start_ms, past_rows = today_ms, past.rows
            daily = past_rows + self._daily_rows(
                connection=connection,
                start_ms=start_ms,
                end_ms=end_ms,
                zone=zone,
            )

            requested_start = today - timedelta(days=370)
            visible_days = [row for row in daily if row["date"] >= requested_start.isoformat()]
            last_30_start_ms = self._midnight_ms(today - timedelta(days=29), zone)

            last_30_date = (today - timedelta(days=29)).isoformat()
            provider_rows = self._aggregate(
                connection=connection,
                start_ms=last_30_start_ms,
                end_ms=end_ms,
            ) if include_models else []
            providers_30d = [
                {
                    "provider": str(row["provider"]),
                    "model": str(row["model"]),
                    **_as_int_row(row),
                }
                for row in provider_rows
            ]
            model_days_30d = [
                {
                    "date": day,
                    "provider": str(row["provider"]),
                    "model": str(row["model"]),
                    "total_tokens": int(row["total_tokens"]),
                    "measured_output_tokens": int(row["measured_output_tokens"]),
                    "generation_ms": int(row["generation_ms"]),
                    "ttft_ms": int(row["ttft_ms"]),
                    "timed_requests": int(row["timed_requests"]),
                    "cache_read_tokens": int(row["cache_read_tokens"]),
                    "cache_read_observed_input_tokens": int(
                        row["cache_read_observed_input_tokens"]
                    ),
                }
                for day, start, stop in self._day_ranges(connection, last_30_start_ms, end_ms, zone)
                for row in connection.execute(
                    f"""
                    SELECT provider, model, {_AGGREGATE_SQL} FROM llm_calls INDEXED BY llm_calls_started_at_idx
                    WHERE started_at_ms >= ? AND started_at_ms < ?
                    GROUP BY provider, model
                    HAVING SUM(total_tokens) > 0
                    ORDER BY provider, model
                    """,
                    (start, stop),
                )
            ] if include_models else []

            totals_30 = _sum_rows(row for row in daily if row["date"] >= last_30_date)
            last_365_date = (today - timedelta(days=364)).isoformat()
            totals_365 = _sum_rows(row for row in daily if row["date"] >= last_365_date)
            active_dates = {
                date.fromisoformat(row["date"]) for row in daily if row["total_tokens"] > 0
            }
            current_streak = 0
            cursor = today
            while cursor in active_dates:
                current_streak += 1
                cursor -= timedelta(days=1)
            longest_streak = 0
            running_streak = 0
            previous: date | None = None
            for cursor in sorted(active_dates):
                running_streak = running_streak + 1 if previous == cursor - timedelta(days=1) else 1
                longest_streak = max(longest_streak, running_streak)
                previous = cursor
            updated_at_ms = int(latest or 0)
            denominator = totals_30["cache_read_observed_input_tokens"]
            payload = {
                "days": visible_days,
                "range_start": requested_start.isoformat(),
                "range_end": today_iso,
                "total_tokens": _sum_rows(daily)["total_tokens"],
                "total_tokens_30d": totals_30["total_tokens"],
                "total_tokens_365d": totals_365["total_tokens"],
                "reported_tokens_30d": totals_30["reported_tokens"],
                "estimated_tokens_30d": totals_30["estimated_tokens"],
                "cache_read_tokens_30d": totals_30["cache_read_tokens"],
                "cache_read_observed_input_tokens_30d": denominator,
                "cache_read_rate_30d": (
                    totals_30["cache_read_tokens"] / denominator if denominator else None
                ),
                "peak_day_tokens": max((int(row["total_tokens"]) for row in daily), default=0),
                "current_streak_days": current_streak,
                "longest_streak_days": longest_streak,
                "active_days_30d": sum(
                    1 for row in daily if row["date"] >= last_30_date and row["total_tokens"] > 0
                ),
                "requests_30d": totals_30["requests"],
                "failed_requests_30d": totals_30["failed_requests"],
                "updated_at": (
                    datetime.fromtimestamp(updated_at_ms / 1000, timezone.utc)
                    .isoformat().replace("+00:00", "Z") if updated_at_ms else None
                ),
            }
            if include_models:
                payload["providers_30d"] = providers_30d
                payload["model_days_30d"] = model_days_30d
            if view != "history":
                payload["revision"] = hashlib.sha256(
                    json.dumps(payload, sort_keys=True).encode("utf-8")
                ).hexdigest()
        finally:
            connection.close()

        with self._lock:
            if self._write_version == write_version and self._data_version() == data_version:
                self._past_days = _PastDays(
                    zone_name, today_ms, data_version, [row for row in daily if row["date"] < today_iso],
                )
                self._cached_payloads[view] = (cache_key, payload)
        return deepcopy(payload)
