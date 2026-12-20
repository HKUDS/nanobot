from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
from collections.abc import Callable, Iterator
from contextlib import closing
from dataclasses import asdict

import pytest

from nanobot.config.schema import ModelPresetConfig
from nanobot.llm_usage.context import current_llm_usage_source, llm_usage_source
from nanobot.llm_usage.models import LLMCallRecord
from nanobot.llm_usage.service import record_llm_call
from nanobot.llm_usage.store import LLMUsageStore
from nanobot.providers.base import LLMProvider, LLMResponse, LLMUsage
from nanobot.providers.fallback_provider import FallbackProvider


class _SequenceProvider(LLMProvider):
    _CHAT_RETRY_DELAYS = (0,)

    def __init__(self, responses: Iterator[LLMResponse]) -> None:
        super().__init__(provider_name="test-provider")
        self._responses = responses
        self.calls = 0

    async def chat(self, **_kwargs: object) -> LLMResponse:
        self.calls += 1
        return next(self._responses)

    def get_default_model(self) -> str:
        return "test-model"


class _NoRetryProvider(_SequenceProvider):
    _CHAT_RETRY_DELAYS = ()


class _EstimatingProvider(_SequenceProvider):
    def __init__(
        self, responses: Iterator[LLMResponse], estimate: Callable[[], tuple[int, str]],
    ) -> None:
        super().__init__(responses)
        self.estimate = estimate

    def estimate_prompt_tokens(self, messages, tools=None, model=None) -> tuple[int, str]:
        return self.estimate()


class _BlockingProvider(LLMProvider):
    async def chat(self, **_kwargs: object) -> LLMResponse:
        await asyncio.Event().wait()
        raise AssertionError("unreachable")

    async def chat_stream(self, **_kwargs: object) -> LLMResponse:
        await asyncio.Event().wait()
        raise AssertionError("unreachable")

    def get_default_model(self) -> str:
        return "test-model"


class _StreamingProvider(LLMProvider):
    async def chat(self, **_kwargs: object) -> LLMResponse:
        raise AssertionError("streaming path expected")

    async def chat_stream(self, **kwargs: object) -> LLMResponse:
        on_thinking_delta = kwargs.get("on_thinking_delta")
        if callable(on_thinking_delta):
            await on_thinking_delta("thinking")
        on_content_delta = kwargs.get("on_content_delta")
        if callable(on_content_delta):
            await on_content_delta("ok")
        return LLMResponse(
            content="ok",
            usage=LLMUsage.reported(input_tokens=12, output_tokens=2),
        )

    def get_default_model(self) -> str:
        return "test-model"


@pytest.mark.asyncio
async def test_observer_retries_estimation_failure_isolation_cancellation_and_fallback() -> None:
    # Receives every retry attempt (non-stream & stream)
    for stream in (False, True):
        provider = _SequenceProvider(iter([
            LLMResponse(content="temporary failure", finish_reason="error", error_kind="timeout"),
            LLMResponse(
                content="ok",
                usage=LLMUsage.reported(input_tokens=100, output_tokens=20, cache_read_tokens=60),
            ),
        ]))
        events: list[LLMCallRecord] = []
        provider.set_llm_call_observer(events.append)
        call = provider.chat_stream_with_retry if stream else provider.chat_with_retry
        with llm_usage_source("api"):
            response = await call(messages=[{"role": "user", "content": "hello"}], model="selected-model")
        assert response.finish_reason == "stop" and response.content == "ok"
        assert provider.calls == 2 and len(events) == 2
        assert [ev.finish_reason for ev in events] == ["error", "stop"]
        assert all(ev.provider == "test-provider" and ev.model == "selected-model" and ev.source == "api" for ev in events)
        assert events[1].usage is not None and events[1].usage.cache_read_tokens == 60
        assert events[1].usage.source == "reported" and response.usage == events[1].usage

    # Estimates missing success usage without storing prompt or reply content
    prompt = "observer-prompt-canary-38a7cf"
    reply = "observer-response-canary-92b6de"
    est_provider = _SequenceProvider(iter([LLMResponse(content=reply)]))
    est_events: list[LLMCallRecord] = []
    est_provider.set_llm_call_observer(est_events.append)
    est_resp = await est_provider.chat_with_retry(messages=[{"role": "user", "content": prompt}])
    assert est_resp.content == reply and est_resp.finish_reason == "stop"
    assert est_provider.calls == 1 and len(est_events) == 1 and est_events[0].finish_reason == "stop"
    assert est_resp.usage is not None and est_resp.usage.source == "estimated"
    assert est_resp.usage.input_tokens > 0 and est_resp.usage.output_tokens > 0
    assert est_resp.usage.estimated_tokens == est_resp.usage.total_tokens > 0
    assert est_events[0].usage == est_resp.usage
    serialized = json.dumps(asdict(est_events[0]))
    assert prompt not in serialized and reply not in serialized

    # Observer failure never breaks provider call
    for stream in (False, True):
        fail_provider = _SequenceProvider(iter([LLMResponse(content="ok")]))

        def _fail(_event: LLMCallRecord) -> None:
            raise RuntimeError("disk unavailable")

        fail_provider.set_llm_call_observer(_fail)
        call = fail_provider.chat_stream_with_retry if stream else fail_provider.chat_with_retry
        resp = await call(messages=[{"role": "user", "content": "hello"}])
        assert resp.content == "ok"
        assert resp.usage is not None and resp.usage.source == "estimated"

    # Cancelled provider attempt recorded
    for stream in (False, True):
        blocking = _BlockingProvider(provider_name="blocking-provider")
        cancel_events: list[LLMCallRecord] = []
        blocking.set_llm_call_observer(cancel_events.append)
        call = blocking.chat_stream_with_retry if stream else blocking.chat_with_retry
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(call(messages=[{"role": "user", "content": "hello"}]), timeout=0.01)
        assert len(cancel_events) == 1
        assert cancel_events[0].finish_reason == "cancelled"
        assert cancel_events[0].error_kind == "cancelled"
        assert cancel_events[0].usage is None

    # Fallback provider propagates observer to every leaf
    primary = _NoRetryProvider(iter([
        LLMResponse(content="primary unavailable", finish_reason="error", error_kind="timeout"),
    ]))
    fallback = _SequenceProvider(iter([
        LLMResponse(content="fallback ok", usage=LLMUsage.reported(input_tokens=12, output_tokens=3)),
    ]))
    fb_provider = FallbackProvider(primary, [ModelPresetConfig(model="fallback-model")], lambda _p: fallback)
    fb_events: list[LLMCallRecord] = []
    fb_provider.set_llm_call_observer(fb_events.append)
    fb_resp = await fb_provider.chat_with_retry(messages=[{"role": "user", "content": "hello"}], model="primary-model")
    assert fb_resp.content == "fallback ok"
    assert [(ev.model, ev.finish_reason) for ev in fb_events] == [("primary-model", "error"), ("fallback-model", "stop")]


@pytest.mark.asyncio
async def test_missing_usage_loop_responsiveness_cancellation_and_bounded_estimators(monkeypatch) -> None:
    loop = asyncio.get_running_loop()

    for stream in (False, True):
        for cancel in (False, True):
            with monkeypatch.context() as mp:
                entered = asyncio.Event()
                release = threading.Event()
                finished = threading.Event()
                sources: list[str | None] = []
                worker_threads: list[int] = []
                events: list[LLMCallRecord] = []
                observer_loops: list[asyncio.AbstractEventLoop] = []
                clock = [1_000_000_000]
                mp.setattr("nanobot.providers.base.time.monotonic_ns", lambda _c=clock: _c[0])

                def estimate(
                    _src=sources, _wt=worker_threads, _ent=entered, _rel=release, _fin=finished,
                ) -> tuple[int, str]:
                    _src.append(current_llm_usage_source())
                    _wt.append(threading.get_ident())
                    loop.call_soon_threadsafe(_ent.set)
                    assert _rel.wait(5), "estimator was not released"
                    _fin.set()
                    return 17, "provider-local"

                provider = _EstimatingProvider(iter([LLMResponse(content="hello")]), estimate)
                original_chat = provider.chat

                async def chat(_orig=original_chat, _c=clock, **kwargs):
                    response = await _orig(**kwargs)
                    _c[0] = 1_013_000_000
                    return response

                mp.setattr(provider, "chat", chat)

                def observe(event: LLMCallRecord, _ol=observer_loops, _ev=events) -> None:
                    _ol.append(asyncio.get_running_loop())
                    _ev.append(event)

                provider.set_llm_call_observer(observe)
                call = provider.chat_stream_with_retry if stream else provider.chat_with_retry
                kwargs: dict[str, object] = {"messages": [{"role": "user", "content": "hello"}]}
                if stream:
                    kwargs["on_content_delta"] = lambda _delta: asyncio.sleep(0)
                with llm_usage_source("api"):
                    task = asyncio.create_task(call(**kwargs))
                try:
                    await asyncio.wait_for(entered.wait(), timeout=5)
                    beats: list[int] = []

                    async def heartbeat() -> None:
                        for tick in range(3):
                            await asyncio.sleep(0)
                            beats.append(tick)

                    await asyncio.wait_for(heartbeat(), timeout=1)
                    assert beats == [0, 1, 2]
                    assert len(worker_threads) == 1 and worker_threads[0] != threading.get_ident()
                    assert sources == ["api"] and provider.calls == 1 and not events
                    clock[0] = 6_000_000_000
                    if cancel:
                        for _ in range(2):
                            task.cancel()
                            await asyncio.sleep(0)
                            assert not task.done()
                    release.set()
                    if cancel:
                        with pytest.raises(asyncio.CancelledError):
                            await asyncio.wait_for(task, timeout=5)
                    else:
                        response = await asyncio.wait_for(task, timeout=5)
                        assert response.content == "hello" and response.usage == events[0].usage
                    assert finished.is_set() and len(events) == 1
                    assert events[0].source == "api" and events[0].stream == stream
                    assert events[0].finish_reason == "stop" and events[0].duration_ms == 13
                    assert events[0].usage is not None and events[0].usage.source == "estimated"
                    assert events[0].usage.input_tokens == 17
                    if stream:
                        assert events[0].usage.ttft_ms == 13 and events[0].usage.generation_ms == 1
                    assert observer_loops == [loop] and provider.calls == 1
                finally:
                    release.set()
                    if not task.done():
                        task.cancel()
                    await asyncio.gather(task, return_exceptions=True)

    # Bounds concurrent estimators to 2 and drains cancelled queued call
    two_entered = asyncio.Event()
    release_pool = threading.Event()
    lock = threading.Lock()
    active = peak = completed = 0

    def bounded_estimate() -> tuple[int, str]:
        nonlocal active, peak, completed
        with lock:
            active += 1
            peak = max(peak, active)
            if active == 2:
                loop.call_soon_threadsafe(two_entered.set)
        assert release_pool.wait(5), "estimators were not released"
        with lock:
            active -= 1
            completed += 1
        return 17, "provider-local"

    pool_provider = _EstimatingProvider(
        iter([LLMResponse(content=str(i)) for i in range(3)]), bounded_estimate,
    )
    pool_events: list[LLMCallRecord] = []
    pool_provider.set_llm_call_observer(pool_events.append)
    tasks = [asyncio.create_task(pool_provider.chat_with_retry(messages=[])) for _ in range(3)]
    try:
        await asyncio.wait_for(two_entered.wait(), timeout=5)
        assert pool_provider.calls == 3
        tasks[2].cancel()
        await asyncio.sleep(0)
        assert not tasks[2].done()
        release_pool.set()
        results = await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=5)
        assert isinstance(results[2], asyncio.CancelledError)
        assert [r.content for r in results[:2]] == ["0", "1"]
        assert (peak, active, completed) == (2, 0, 3)
        assert len(pool_events) == 3 and all(ev.finish_reason == "stop" for ev in pool_events)
    finally:
        release_pool.set()
        for t in tasks:
            if not t.done():
                t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_usage_fast_paths_and_stream_attempt_timing(monkeypatch) -> None:
    # Fast paths skip local estimation
    for stream in (False, True):
        for kind in ("reported", "error", "unobserved"):
            estimates: list[bool] = []

            def estimate(_est=estimates) -> tuple[int, str]:
                _est.append(True)
                return 17, "provider-local"

            expected = LLMResponse(content="ok")
            if kind == "reported":
                expected.usage = LLMUsage.reported(input_tokens=12, output_tokens=2)
            elif kind == "error":
                expected.finish_reason = "error"
                expected.error_should_retry = False
            provider = _EstimatingProvider(iter([expected]), estimate)
            events: list[LLMCallRecord] = []
            if kind != "unobserved":
                provider.set_llm_call_observer(events.append)
            call = provider.chat_stream_with_retry if stream else provider.chat_with_retry
            response = await call(messages=[])
            assert response is expected and estimates == []
            assert len(events) == (0 if kind == "unobserved" else 1)
            if kind == "reported":
                assert response.usage is not None and response.usage.source == "reported"
            else:
                assert response.usage is None

    # Stream observer records physical attempt timing
    stream_provider = _StreamingProvider(provider_name="streaming-provider")
    timing_events: list[LLMCallRecord] = []
    stream_provider.set_llm_call_observer(timing_events.append)
    monotonic_values = iter([1_000_000_000, 1_005_000_000, 1_012_000_000, 1_013_000_000])
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.providers.base.time.monotonic_ns", lambda: next(monotonic_values))
        response = await stream_provider.chat_stream_with_retry(
            messages=[{"role": "user", "content": "hello"}],
            on_content_delta=lambda _delta: asyncio.sleep(0),
            on_thinking_delta=lambda _delta: asyncio.sleep(0),
        )
    assert len(timing_events) == 1
    usage = timing_events[0].usage
    assert usage is not None
    assert (usage.ttft_ms, usage.generation_ms, usage.timed_requests, usage.measured_output_tokens) == (5, 7, 1, 2)
    assert response.usage == usage


@pytest.mark.asyncio
async def test_gateway_usage_observer_records_missing_usage_and_retry(monkeypatch, tmp_path) -> None:
    prompt = "gateway-prompt-canary-f6d5a4"
    reply = "gateway-response-canary-27be91"
    error = "gateway-error-canary-64a8cd"
    for stream in (False, True):
        case_dir = tmp_path / f"stream_{stream}"
        case_dir.mkdir()
        store = LLMUsageStore(case_dir / "usage.sqlite3")
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.llm_usage.service.get_llm_usage_store", lambda _s=store: _s)
            provider = _SequenceProvider(iter([
                LLMResponse(content=error, finish_reason="error", error_kind="timeout"),
                LLMResponse(content=reply),
            ]))
            provider.set_llm_call_observer(record_llm_call)
            call = provider.chat_stream_with_retry if stream else provider.chat_with_retry
            try:
                with llm_usage_source("api"):
                    response = await call(messages=[{"role": "user", "content": prompt}])
                assert response.content == reply
                assert response.usage is not None and response.usage.source == "estimated"
                assert response.usage.input_tokens > 0 and response.usage.output_tokens > 0
                assert response.usage.estimated_tokens == response.usage.total_tokens > 0
                assert provider.calls == 2
                with closing(sqlite3.connect(store.path)) as connection:
                    connection.row_factory = sqlite3.Row
                    records = [dict(row) for row in connection.execute("SELECT * FROM llm_calls ORDER BY id")]
                assert len(records) == 2
                assert [r["finish_reason"] for r in records] == ["error", "stop"]
                assert records[0]["error_kind"] == "timeout"
                assert all(r["source"] == "api" and r["stream"] == int(stream) for r in records)
                assert records[0]["total_tokens"] is None
                assert records[1]["total_tokens"] == response.usage.total_tokens
                assert records[1]["estimated_tokens"] == response.usage.estimated_tokens
                serialized = json.dumps(records)
                for canary in (prompt, reply, error):
                    assert canary not in serialized
            finally:
                store.close()
