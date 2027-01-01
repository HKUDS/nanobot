from __future__ import annotations

import asyncio
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest

from nanobot.llm_usage.context import llm_usage_source
from nanobot.llm_usage.models import LLMCallRecord
from nanobot.llm_usage.service import record_llm_call
from nanobot.llm_usage.store import (
    LLMUsageStore,
    _local_day_for_minute,
    _local_day_window,
    _zone,
)
from nanobot.providers.base import LLMProvider, LLMResponse, LLMUsage

_EPOCH_UTC = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _reference_local_day(started_at_ms: int, timezone_name: str) -> str:
    dt = _EPOCH_UTC + timedelta(milliseconds=started_at_ms)
    return dt.astimezone(_zone(timezone_name)).date().isoformat()


def _ms(iso_utc: str) -> int:
    return int(datetime.fromisoformat(iso_utc).timestamp() * 1000)


def test_local_day_exactness_across_dst_fractional_offsets_and_pre_epoch(tmp_path: Path) -> None:
    _zone.cache_clear()
    _local_day_for_minute.cache_clear()
    _local_day_window.cache_clear()

    anchors_by_tz: dict[str, list[int]] = {
        "UTC": [
            _ms("2024-02-29T00:00:00+00:00"),
            _ms("2026-06-03T00:00:00+00:00"),
        ],
        "America/New_York": [
            # Standard local midnight (UTC-5) and DST local midnight (UTC-4)
            _ms("2026-03-08T05:00:00+00:00"),
            # Spring-forward transition (02:00 EST -> 03:00 EDT)
            _ms("2026-03-08T07:00:00+00:00"),
            _ms("2026-03-09T04:00:00+00:00"),
            # Fall-back transition (02:00 EDT -> 01:00 EST)
            _ms("2026-11-01T04:00:00+00:00"),
            _ms("2026-11-01T06:00:00+00:00"),
            _ms("2026-11-02T05:00:00+00:00"),
        ],
        "Asia/Kathmandu": [
            # UTC+05:45: local midnight is at 18:15:00Z
            _ms("2026-06-02T18:15:00+00:00"),
            _ms("2026-12-31T18:15:00+00:00"),
        ],
        "Asia/Kolkata": [
            # UTC+05:30: local midnight is at 18:30:00Z
            _ms("2026-06-02T18:30:00+00:00"),
            _ms("2026-12-31T18:30:00+00:00"),
        ],
        "Asia/Shanghai": [
            # UTC+08:00: local midnight is at 16:00:00Z
            _ms("2026-06-02T16:00:00+00:00"),
        ],
        "Australia/Lord_Howe": [
            # 30-minute DST transitions
            _ms("2026-04-04T15:00:00+00:00"),
            _ms("2026-10-03T15:30:00+00:00"),
        ],
        "Invalid/Timezone": [
            _ms("2026-06-03T00:00:00+00:00"),
        ],
    }

    offsets_ms = (-60_001, -60_000, -1, 0, 1, 59_999, 60_000, 1_800_000, 3_600_000)
    for tz_name, anchors in anchors_by_tz.items():
        for anchor in anchors:
            for offset in offsets_ms:
                ts = anchor + offset
                assert LLMUsageStore._local_day(ts, tz_name) == _reference_local_day(ts, tz_name)
        for edge_ts in (-31_536_000_000, -86_400_000, -1_000, -1, 0, 1, 59_999, 60_000):
            assert LLMUsageStore._local_day(edge_ts, tz_name) == _reference_local_day(edge_ts, tz_name)

    assert LLMUsageStore._local_day(None, "UTC") is None
    assert LLMUsageStore._local_day("123", "UTC") is None
    assert LLMUsageStore._local_day(1_000, None) is None

    # Repeated timestamps on a DST transition day hit _local_day_for_minute,
    # and repeated timestamps on non-DST days hit _local_day_window.
    dst_ms = _ms("2026-03-08T07:00:00+00:00")
    before_min_hits = _local_day_for_minute.cache_info().hits
    for delta in (0, 5_000, 29_999, 59_999):
        assert LLMUsageStore._local_day(dst_ms + delta, "America/New_York") == "2026-03-08"
    assert _local_day_for_minute.cache_info().hits >= before_min_hits + 3

    base_ms = _ms("2026-06-03T12:34:00+00:00")
    before_win_hits = _local_day_window.cache_info().hits
    for delta in (0, 5_000, 29_999, 59_999):
        assert LLMUsageStore._local_day(base_ms + delta, "Asia/Shanghai") == "2026-06-03"
    assert _local_day_window.cache_info().hits >= before_win_hits + 3
    assert _zone.cache_info().hits > 0

    # End-to-end usage_payload exactness across fixed-offset, fractional-offset, and DST timezones.
    store = LLMUsageStore(tmp_path / "tz_usage.sqlite3")
    try:
        sample_timestamps = (
            _ms("2026-03-08T04:59:59+00:00"),
            _ms("2026-03-08T05:00:00+00:00"),
            _ms("2026-03-09T03:59:59+00:00"),
            _ms("2026-03-09T04:00:00+00:00"),
            _ms("2026-06-02T18:14:59+00:00"),
            _ms("2026-06-02T18:15:00+00:00"),
            _ms("2026-06-02T18:29:59+00:00"),
            _ms("2026-06-02T18:30:00+00:00"),
            _ms("2026-06-02T15:59:59+00:00"),
            _ms("2026-06-02T16:00:00+00:00"),
        )
        for ts in sample_timestamps:
            store.record(
                LLMCallRecord(
                    started_at_ms=ts,
                    duration_ms=50,
                    provider="openai",
                    model="gpt-5",
                    source="user",
                    stream=False,
                    finish_reason="stop",
                    usage=LLMUsage.reported(input_tokens=10, output_tokens=5),
                )
            )
        now = datetime(2026, 6, 3, 12, 0, tzinfo=timezone.utc)
        for tz_name in ("UTC", "Asia/Shanghai", "Asia/Kathmandu", "Asia/Kolkata", "America/New_York"):
            payload = store.usage_payload(days=371, view="history", timezone_name=tz_name, now=now)
            expected_counts: dict[str, int] = {}
            for ts in sample_timestamps:
                day = _reference_local_day(ts, tz_name)
                expected_counts[day] = expected_counts.get(day, 0) + 1
            actual_counts = {row["date"]: row["requests"] for row in payload["days"]}
            assert actual_counts == expected_counts, tz_name
    finally:
        store.close()


class _FixedProvider(LLMProvider):
    _CHAT_RETRY_DELAYS = ()

    def __init__(self, response: LLMResponse) -> None:
        super().__init__(provider_name="perf-provider")
        self._response = response

    async def chat(self, **_kwargs: Any) -> LLMResponse:
        return self._response

    def get_default_model(self) -> str:
        return "perf-model"


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("kind", ["reported", "estimated", "error"])
async def test_record_llm_call_offloads_off_event_loop_and_completes_before_return(
    monkeypatch: pytest.MonkeyPatch,
    stream: bool,
    kind: str,
) -> None:
    loop = asyncio.get_running_loop()
    main_thread = threading.get_ident()
    entered = asyncio.Event()
    release = threading.Event()
    worker_threads: list[int] = []
    recorded: list[LLMCallRecord] = []

    class _SlowStore:
        def record(self, call: LLMCallRecord) -> None:
            worker_threads.append(threading.get_ident())
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(5), "blocking store write was not released"
            recorded.append(call)

    monkeypatch.setattr("nanobot.llm_usage.service.get_llm_usage_store", lambda: _SlowStore())

    if kind == "reported":
        response = LLMResponse(
            content="ok",
            usage=LLMUsage.reported(input_tokens=100, output_tokens=25),
        )
    elif kind == "error":
        response = LLMResponse(
            content="boom",
            finish_reason="error",
            error_kind="timeout",
            error_should_retry=False,
        )
    else:
        response = LLMResponse(content="estimated reply")

    provider = _FixedProvider(response)
    provider.set_llm_call_observer(record_llm_call)
    call = provider.chat_stream_with_retry if stream else provider.chat_with_retry

    with llm_usage_source("api"):
        task = asyncio.create_task(call(messages=[{"role": "user", "content": "hello"}]))
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        beats: list[int] = []
        for tick in range(3):
            await asyncio.sleep(0)
            beats.append(tick)
        assert beats == [0, 1, 2]
        assert worker_threads == [worker_threads[0]] and worker_threads[0] != main_thread
        assert not recorded
        release.set()
        result = await asyncio.wait_for(task, timeout=5)
        assert result is response
        assert len(recorded) == 1
        assert recorded[0].source == "api"
        assert recorded[0].stream is stream
        if kind == "reported":
            assert recorded[0].usage is not None and recorded[0].usage.total_tokens == 125
        elif kind == "estimated":
            assert recorded[0].usage is not None and recorded[0].usage.source == "estimated"
        else:
            assert recorded[0].finish_reason == "error" and recorded[0].usage is None
    finally:
        release.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_record_llm_call_drains_on_cancellation_and_custom_observer_stays_on_loop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    release = threading.Event()
    recorded: list[LLMCallRecord] = []

    class _SlowStore:
        def record(self, call: LLMCallRecord) -> None:
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(5), "blocking store write was not released"
            recorded.append(call)

    monkeypatch.setattr("nanobot.llm_usage.service.get_llm_usage_store", lambda: _SlowStore())

    provider = _FixedProvider(
        LLMResponse(content="ok", usage=LLMUsage.reported(input_tokens=10, output_tokens=5))
    )
    provider.set_llm_call_observer(record_llm_call)
    with llm_usage_source("cron"):
        task = asyncio.create_task(provider.chat_with_retry(messages=[{"role": "user", "content": "hi"}]))
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5)
        assert len(recorded) == 1 and recorded[0].source == "cron"
    finally:
        release.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    # Custom observers must still run on the event loop.
    custom_loops: list[asyncio.AbstractEventLoop] = []
    custom_provider = _FixedProvider(
        LLMResponse(content="ok", usage=LLMUsage.reported(input_tokens=10, output_tokens=5))
    )
    custom_provider.set_llm_call_observer(lambda _event: custom_loops.append(asyncio.get_running_loop()))
    await custom_provider.chat_with_retry(messages=[{"role": "user", "content": "hi"}])
    assert custom_loops == [loop]
