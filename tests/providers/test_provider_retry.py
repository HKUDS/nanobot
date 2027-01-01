import asyncio
import copy
import random
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from nanobot.events import RetryStatusEvent
from nanobot.providers.anthropic_provider import AnthropicProvider
from nanobot.providers.azure_openai_provider import AzureOpenAIProvider
from nanobot.providers.base import (
    RETRY_AFTER_BUFFER,
    GenerationSettings,
    LLMProvider,
    LLMResponse,
    ProviderCallContext,
    ProviderConversationState,
)
from nanobot.providers.bedrock_provider import BedrockProvider
from nanobot.providers.openai_compat_provider import OpenAICompatProvider


def assert_local_backoff(delays: list[float], ceilings: tuple[float, ...]) -> None:
    assert len(delays) == len(ceilings)
    assert all(ceiling / 2 <= delay <= ceiling for delay, ceiling in zip(delays, ceilings))


class ScriptedProvider(LLMProvider):
    def __init__(self, responses):
        super().__init__(provider_name="scripted")
        self._responses = list(responses)
        self.calls = 0
        self.last_kwargs: dict = {}

    async def chat(self, *args, **kwargs) -> LLMResponse:
        self.calls += 1
        self.last_kwargs = kwargs
        response = self._responses.pop(0)
        if isinstance(response, BaseException):
            raise response
        return response

    async def chat_stream(self, *args, **kwargs) -> LLMResponse:
        self.calls += 1
        self.last_kwargs = kwargs
        response = self._responses.pop(0)
        if isinstance(response, BaseException):
            raise response
        delta = getattr(response, "_test_stream_delta", None)
        if delta and kwargs.get("on_content_delta"):
            await kwargs["on_content_delta"](delta)
        return response

    def get_default_model(self) -> str:
        return "test-model"


_IMAGE_MSG = [
    {"role": "user", "content": [
        {"type": "text", "text": "describe this"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}, "_meta": {"path": "/media/test.png"}},
    ]},
]


def test_public_authentication_diagnosis_requires_credential_evidence() -> None:
    cases = [
        (LLMResponse(content=None, finish_reason="error", error_kind="oauth_auth_required"), "authentication"),
        (LLMResponse(content=None, finish_reason="error", error_status_code=401), "authentication"),
        (LLMResponse(content=None, finish_reason="error", error_status_code=403), "unknown"),
        (
            LLMResponse(
                content=None, finish_reason="error", error_status_code=403, error_code="content_filter",
            ),
            "unknown",
        ),
    ]
    for response, expected in cases:
        assert LLMProvider.public_error_kind(response) == expected, f"response={response}"


def test_public_context_overflow_requires_an_input_limit_error() -> None:
    for fields, expected in [
        ({"error_kind": "context_window_exceeded"}, "context_window_exceeded"),
        ({"error_code": "context_length_exceeded", "error_status_code": 400}, "context_window_exceeded"),
        ({"error_type": "context_length_exceeded"}, "context_window_exceeded"),
        ({"content": "This model's maximum context length is 8192 tokens", "error_status_code": 400}, "context_window_exceeded"),
        ({"content": "context_length_exceeded"}, "context_window_exceeded"),
        ({"content": "max_tokens exceeds the allowed output limit", "error_status_code": 400}, "unknown"),
        ({"content": "Prompt is too long", "error_status_code": 429}, "rate_limit"),
    ]:
        response = LLMResponse(finish_reason="error", **{"content": None, **fields})
        assert LLMProvider.public_error_kind(response) == expected, fields


def test_extract_retry_after_body_and_headers() -> None:
    assert LLMProvider._extract_retry_after('{"error":{"retry_after":20}}') == 20.0
    assert LLMProvider._extract_retry_after("Rate limit reached, please try again in 20s") == 20.0
    assert LLMProvider._extract_retry_after("retry-after: 20") == 20.0

    compound_cases = [
        ("Rate limit reached for gpt-x. Please try again in 1m30s.", 90.0),
        ("Please try again in 2m0.5s", 120.5),
        ("Please try again in 1h2m3s", 3723.0),
        ("Please try again in 6m0s. Visit https://example.com", 360.0),
        ("Please try again in 1.5s", 1.5),
        ("Please try again in 20ms", 0.1),
        ("Please try again in 30 seconds", 30.0),
        ("Please try again in 2 minutes", 120.0),
    ]
    for message, expected in compound_cases:
        assert LLMProvider._extract_retry_after(message) == pytest.approx(expected), message

    assert LLMProvider._extract_retry_after("retry after 5s; otherwise try again in 1m30s") == 5.0

    assert LLMProvider._extract_retry_after_from_headers({"Retry-After": "20"}) == 20.0
    assert LLMProvider._extract_retry_after_from_headers({"retry-after": "20"}) == 20.0
    assert LLMProvider._extract_retry_after_from_headers(
        {"Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT"},
    ) == 0.1
    assert LLMProvider._extract_retry_after_from_headers({"retry-after-ms": "250"}) == 0.25
    assert LLMProvider._extract_retry_after_from_headers({"Retry-After-Ms": "1000"}) == 1.0
    assert LLMProvider._extract_retry_after_from_headers(
        {"retry-after-ms": "500", "retry-after": "10"},
    ) == 0.5


@pytest.mark.asyncio
async def test_chat_with_retry_classification_and_backoff(monkeypatch) -> None:
    retry_cases = [
        (
            "transient-429-text",
            LLMResponse(content="429 rate limit", finish_reason="error"),
            None,
        ),
        (
            "structured-409",
            LLMResponse(content="request failed", finish_reason="error", error_status_code=409),
            None,
        ),
        (
            "structured-timeout",
            LLMResponse(content="request failed", finish_reason="error", error_kind="timeout"),
            None,
        ),
        (
            "zhipu-1302-text",
            LLMResponse(
                content="Error: {'code': '1302', 'message': '您的账户已达到速率限制，请您控制请求频率'}",
                finish_reason="error",
            ),
            None,
        ),
        (
            "zhipu-1302-429-status",
            LLMResponse(
                content="Error: {'code': '1302', 'message': '您的账户已达到速率限制，请您控制请求频率'}",
                finish_reason="error",
                error_status_code=429,
                error_code="1302",
            ),
            None,
        ),
        (
            "429-transient-rate-limit-with-retry-after",
            LLMResponse(
                content='{"error":{"type":"rate_limit_exceeded","code":"rate_limit_exceeded"}}',
                finish_reason="error",
                error_status_code=429,
                error_type="rate_limit_exceeded",
                error_code="rate_limit_exceeded",
                error_retry_after_s=0.2,
            ),
            [0.2 + RETRY_AFTER_BUFFER],
        ),
    ]
    for label, error, expected_delays in retry_cases:
        with monkeypatch.context() as mp:
            provider = ScriptedProvider([error, LLMResponse(content="ok")])
            delays: list[float] = []

            async def _fake_sleep(delay: float, _delays=delays) -> None:
                _delays.append(delay)

            mp.setattr("nanobot.providers.base.asyncio.sleep", _fake_sleep)
            response = await provider.chat_with_retry(messages=[{"role": "user", "content": "hello"}])

            assert response.finish_reason == "stop", label
            assert response.content == "ok", label
            assert provider.calls == 2, label
            if expected_delays is None:
                assert_local_backoff(delays, (1,))
            else:
                assert delays == expected_delays, label

    no_retry_cases = [
        (
            "non-transient-401",
            [LLMResponse(content="401 unauthorized", finish_reason="error")],
            "401 unauthorized",
        ),
        (
            "429-quota-exhausted",
            [
                LLMResponse(
                    content='{"error":{"type":"insufficient_quota","code":"insufficient_quota"}}',
                    finish_reason="error",
                    error_status_code=429,
                    error_type="insufficient_quota",
                    error_code="insufficient_quota",
                ),
                LLMResponse(content="ok"),
            ],
            None,
        ),
        (
            "structured-should-retry-false",
            [
                LLMResponse(
                    content="429 rate limit",
                    finish_reason="error",
                    error_should_retry=False,
                ),
            ],
            None,
        ),
    ]
    for label, scripted, expected_content in no_retry_cases:
        with monkeypatch.context() as mp:
            provider = ScriptedProvider(scripted)
            delays: list[float] = []

            async def _fake_sleep(delay: float, _delays=delays) -> None:
                _delays.append(delay)

            mp.setattr("nanobot.providers.base.asyncio.sleep", _fake_sleep)
            response = await provider.chat_with_retry(messages=[{"role": "user", "content": "hello"}])

            assert response.finish_reason == "error", label
            if expected_content is not None:
                assert response.content == expected_content, label
            assert provider.calls == 1, label
            assert delays == [], label


@pytest.mark.asyncio
async def test_chat_with_retry_status_lifecycle_and_exhaustion(monkeypatch) -> None:
    async def _noop_sleep(_delay: float) -> None:
        return None

    with monkeypatch.context() as mp:
        provider = ScriptedProvider([
            LLMResponse(content="network connection failed", finish_reason="error", error_kind="connection"),
            LLMResponse(content="ok"),
        ])
        statuses: list[RetryStatusEvent] = []

        async def _status(status: RetryStatusEvent) -> None:
            statuses.append(status)

        mp.setattr("nanobot.providers.base.asyncio.sleep", _noop_sleep)
        response = await provider.chat_with_retry(
            messages=[{"role": "user", "content": "hello"}],
            on_retry_status=_status,
        )
        assert response.content == "ok"
        assert [status.state for status in statuses] == ["waiting", "recovered"]
        assert statuses[0].attempt == 1
        assert statuses[0].max_attempts == 4
        assert statuses[0].error_kind == "connection"
        assert statuses[0].next_retry_at is not None
        assert statuses[1].attempt == 2

    with monkeypatch.context() as mp:
        provider = ScriptedProvider([
            LLMResponse(content="network connection failed", finish_reason="error", error_kind="connection"),
            LLMResponse(
                content="401 unauthorized",
                finish_reason="error",
                error_status_code=401,
                error_should_retry=False,
            ),
        ])
        statuses = []

        async def _status(status: RetryStatusEvent) -> None:
            statuses.append(status)

        mp.setattr("nanobot.providers.base.asyncio.sleep", _noop_sleep)
        response = await provider.chat_with_retry(
            messages=[{"role": "user", "content": "hello"}],
            on_retry_status=_status,
        )
        assert response.content == "401 unauthorized"
        assert [status.state for status in statuses] == ["waiting", "cleared"]
        assert statuses[-1].attempt == 2
        assert statuses[-1].error_kind == "authentication"

    for fraction in (0.0, 1.0):
        with monkeypatch.context() as mp:
            provider = ScriptedProvider([
                LLMResponse(content="429 rate limit a", finish_reason="error"),
                LLMResponse(content="429 rate limit b", finish_reason="error"),
                LLMResponse(content="429 rate limit c", finish_reason="error"),
                LLMResponse(content="503 final server error", finish_reason="error"),
            ])
            delays: list[float] = []
            statuses = []
            mp.setattr(random, "uniform", lambda low, high, _f=fraction: low + (high - low) * _f)
            mp.setattr("nanobot.providers.base.time.time", lambda: 1000.0)

            async def _fake_sleep(delay: float, _delays=delays) -> None:
                _delays.append(delay)

            async def _status(event: RetryStatusEvent, _statuses=statuses) -> None:
                _statuses.append(event)

            mp.setattr("nanobot.providers.base.asyncio.sleep", _fake_sleep)
            response = await provider.chat_with_retry(
                messages=[{"role": "user", "content": "hello"}],
                on_retry_status=_status,
            )
            assert response.content == "503 final server error", f"fraction={fraction}"
            assert provider.calls == 4, f"fraction={fraction}"
            assert delays == [base * (0.5 + fraction / 2) for base in (1, 2, 4)], f"fraction={fraction}"
            assert [event.next_retry_at for event in statuses if event.state == "waiting"] == [
                1000.0 + delay for delay in delays
            ], f"fraction={fraction}"
            assert statuses[-1].state == "exhausted", f"fraction={fraction}"

    with monkeypatch.context() as mp:
        provider = ScriptedProvider([
            LLMResponse(content="429 rate limit a", finish_reason="error"),
            LLMResponse(content="429 rate limit b", finish_reason="error"),
            LLMResponse(content="429 rate limit c", finish_reason="error"),
            LLMResponse(content="503 final server error", finish_reason="error", error_status_code=503),
        ])
        progress: list[str] = []
        statuses = []

        async def _progress(msg: str) -> None:
            progress.append(msg)

        async def _status(status: RetryStatusEvent) -> None:
            statuses.append(status)

        mp.setattr("nanobot.providers.base.asyncio.sleep", _noop_sleep)
        response = await provider.chat_with_retry(
            messages=[{"role": "user", "content": "hello"}],
            on_retry_wait=_progress,
            on_retry_status=_status,
        )
        assert response.content == "503 final server error"
        assert progress[-1] == "Model request failed after 4 attempts, giving up."
        assert statuses[-1] == RetryStatusEvent(
            state="exhausted", attempt=4, max_attempts=4, error_kind="server",
        )

    with monkeypatch.context() as mp:
        provider = ScriptedProvider([
            LLMResponse(content="429 rate limit a", finish_reason="error"),
            LLMResponse(content="429 rate limit b", finish_reason="error"),
            LLMResponse(content="429 rate limit c", finish_reason="error"),
            LLMResponse(content="503 final server error", finish_reason="error"),
        ])
        retry_progress: list[str] = []
        terminal_progress: list[str] = []

        async def _retry_progress(msg: str) -> None:
            retry_progress.append(msg)

        async def _terminal_progress(msg: str) -> None:
            terminal_progress.append(msg)

        mp.setattr("nanobot.providers.base.asyncio.sleep", _noop_sleep)
        response = await provider.chat_with_retry(
            messages=[{"role": "user", "content": "hello"}],
            on_retry_wait=_retry_progress,
            on_retry_exhausted=_terminal_progress,
        )
        assert response.content == "503 final server error"
        assert not any("giving up" in message for message in retry_progress)
        assert terminal_progress == ["Model request failed after 4 attempts, giving up."]


@pytest.mark.asyncio
async def test_chat_with_retry_retry_after_delay_and_precedence(monkeypatch) -> None:
    for retry_mode in ("standard", "persistent"):
        with monkeypatch.context() as mp:
            provider = ScriptedProvider([
                LLMResponse(content="429 rate limit, retry after 7s", finish_reason="error"),
                LLMResponse(content="ok"),
            ])
            delays: list[float] = []
            progress: list[str] = []

            def unexpected_draw(*args):
                pytest.fail("A provider-directed Retry-After must not be jittered")

            async def _fake_sleep(delay: float, _delays=delays) -> None:
                _delays.append(delay)

            async def _progress(msg: str, _progress=progress) -> None:
                _progress.append(msg)

            mp.setattr(random, "uniform", unexpected_draw)
            mp.setattr("nanobot.providers.base.asyncio.sleep", _fake_sleep)

            response = await provider.chat_with_retry(
                messages=[{"role": "user", "content": "hello"}],
                on_retry_wait=_progress,
                retry_mode=retry_mode,
            )
            assert response.content == "ok", retry_mode
            assert delays == [7.0 + RETRY_AFTER_BUFFER], retry_mode
            assert progress and f"{int(7 + RETRY_AFTER_BUFFER)}s" in progress[0], retry_mode

    structured_cases = [
        (
            "structured-retry-after",
            LLMResponse(content="429 rate limit", finish_reason="error", retry_after=9.0),
            9.0 + RETRY_AFTER_BUFFER,
        ),
        (
            "structured-error-retry-after-beats-text",
            LLMResponse(
                content="429 rate limit, retry after 99s",
                finish_reason="error",
                error_retry_after_s=0.2,
            ),
            0.2 + RETRY_AFTER_BUFFER,
        ),
    ]
    for label, error, expected_delay in structured_cases:
        with monkeypatch.context() as mp:
            provider = ScriptedProvider([error, LLMResponse(content="ok")])
            delays: list[float] = []

            async def _fake_sleep(delay: float, _delays=delays) -> None:
                _delays.append(delay)

            mp.setattr("nanobot.providers.base.asyncio.sleep", _fake_sleep)
            response = await provider.chat_with_retry(messages=[{"role": "user", "content": "hello"}])
            assert response.content == "ok", label
            assert delays == [expected_delay], label


@pytest.mark.asyncio
async def test_persistent_retry_aborts_after_ten_identical_errors(monkeypatch) -> None:
    provider = ScriptedProvider([
        *[LLMResponse(content="429 rate limit", finish_reason="error") for _ in range(10)],
        LLMResponse(content="ok"),
    ])
    delays: list[float] = []
    progress: list[str] = []

    async def _fake_sleep(delay: float) -> None:
        delays.append(delay)

    async def _progress(msg: str) -> None:
        progress.append(msg)

    monkeypatch.setattr("nanobot.providers.base.asyncio.sleep", _fake_sleep)

    response = await provider.chat_with_retry(
        messages=[{"role": "user", "content": "hello"}],
        retry_mode="persistent",
        on_retry_wait=_progress,
    )

    assert response.finish_reason == "error"
    assert response.content == "429 rate limit"
    assert provider.calls == 10
    assert_local_backoff(delays, (1, 2, 4, 4, 4, 4, 4, 4, 4))
    assert progress[-1] == "Persistent retry stopped after 10 identical errors."


@pytest.mark.asyncio
async def test_chat_stream_with_retry_partial_content_and_timeout_recovery(monkeypatch) -> None:
    with monkeypatch.context() as mp:
        first = LLMResponse(content="stream stalled", finish_reason="error")
        first._test_stream_delta = "partial"  # type: ignore[attr-defined]
        provider = ScriptedProvider([first, LLMResponse(content="ok")])
        deltas: list[str] = []
        delays: list[float] = []

        async def _fake_sleep(delay: float) -> None:
            delays.append(delay)

        async def _on_delta(delta: str) -> None:
            deltas.append(delta)

        mp.setattr("nanobot.providers.base.asyncio.sleep", _fake_sleep)
        response = await provider.chat_stream_with_retry(
            messages=[{"role": "user", "content": "hello"}],
            on_content_delta=_on_delta,
        )
        assert response.content == "stream stalled"
        assert provider.calls == 1
        assert deltas == ["partial"]
        assert delays == []

    with monkeypatch.context() as mp:
        first = LLMResponse(
            content="Error calling LLM: stream stalled for more than 30 seconds",
            finish_reason="error",
            error_kind="timeout",
        )
        first._test_stream_delta = "partial"  # type: ignore[attr-defined]
        provider = ScriptedProvider([first, LLMResponse(content="full retry response")])
        deltas = []
        delays = []

        async def _fake_sleep(delay: float) -> None:
            delays.append(delay)

        async def _on_delta(delta: str) -> None:
            deltas.append(delta)

        mp.setattr("nanobot.providers.base.asyncio.sleep", _fake_sleep)
        response = await provider.chat_stream_with_retry(
            messages=[{"role": "user", "content": "hello"}],
            on_content_delta=_on_delta,
        )
        assert response.content == "full retry response"
        assert response.finish_reason == "stop"
        assert provider.calls == 2
        assert deltas == ["partial"]
        assert_local_backoff(delays, (1,))
        assert provider.last_kwargs.get("on_content_delta") is None

    with monkeypatch.context() as mp:
        first = LLMResponse(
            content="Error calling LLM: stream stalled for more than 30 seconds",
            finish_reason="error",
            error_kind="timeout",
        )
        first._test_stream_delta = "partial"  # type: ignore[attr-defined]
        second = LLMResponse(content="full retry response")
        second._test_stream_delta = "full retry response"  # type: ignore[attr-defined]
        provider = ScriptedProvider([first, second])
        deltas = []
        recoveries: list[str] = []
        delays = []

        async def _fake_sleep(delay: float) -> None:
            delays.append(delay)

        async def _on_delta(delta: str) -> None:
            deltas.append(delta)

        async def _on_stream_recover() -> None:
            recoveries.append("recover")

        mp.setattr("nanobot.providers.base.asyncio.sleep", _fake_sleep)
        response = await provider.chat_stream_with_retry(
            messages=[{"role": "user", "content": "hello"}],
            on_content_delta=_on_delta,
            on_stream_recover=_on_stream_recover,
        )
        assert response.content == "full retry response"
        assert response.finish_reason == "stop"
        assert provider.calls == 2
        assert deltas == ["partial", "full retry response"]
        assert recoveries == ["recover"]
        assert_local_backoff(delays, (1,))
        assert provider.last_kwargs.get("on_content_delta") is not None


@pytest.mark.asyncio
async def test_generation_settings_defaults_overrides_and_none_normalization() -> None:
    provider = ScriptedProvider([LLMResponse(content="ok")])
    provider.generation = GenerationSettings(temperature=0.2, max_tokens=321, reasoning_effort="high")
    await provider.chat_with_retry(messages=[{"role": "user", "content": "hello"}])
    assert provider.last_kwargs["temperature"] == 0.2
    assert provider.last_kwargs["max_tokens"] == 321
    assert provider.last_kwargs["reasoning_effort"] == "high"

    provider = ScriptedProvider([LLMResponse(content="ok")])
    provider.generation = GenerationSettings(temperature=0.2, max_tokens=321, reasoning_effort="high")
    await provider.chat_with_retry(
        messages=[{"role": "user", "content": "hello"}],
        temperature=0.9,
        max_tokens=9999,
        reasoning_effort="low",
    )
    assert provider.last_kwargs["temperature"] == 0.9
    assert provider.last_kwargs["max_tokens"] == 9999
    assert provider.last_kwargs["reasoning_effort"] == "low"

    for streaming in (False, True):
        provider = ScriptedProvider([LLMResponse(content="ok")])
        call = provider.chat_stream_with_retry if streaming else provider.chat_with_retry
        response = await call(
            messages=[{"role": "user", "content": "hi"}],
            max_tokens=None,
            temperature=None,
        )
        assert response.content == "ok", f"streaming={streaming}"
        assert provider.last_kwargs["max_tokens"] == 4096, f"streaming={streaming}"
        assert provider.last_kwargs["temperature"] == 0.7, f"streaming={streaming}"


@pytest.mark.asyncio
async def test_image_requests_error_handling_and_input_preservation(monkeypatch) -> None:
    account_errors = [
        LLMResponse(content="unauthorized", finish_reason="error", error_status_code=401),
        LLMResponse(content="login expired", finish_reason="error", error_kind="authentication"),
        LLMResponse(
            content="Sign in again.",
            finish_reason="error",
            error_kind="oauth_auth_required",
            error_should_retry=False,
        ),
        LLMResponse(content="billing", finish_reason="error", error_status_code=402),
    ]
    for error in account_errors:
        provider = ScriptedProvider([error])
        messages = copy.deepcopy(_IMAGE_MSG)
        original = copy.deepcopy(messages)
        state = ProviderConversationState(
            provider="scripted", model="test-model", kind="test", version=1, payload={},
        )
        context = ProviderCallContext(conversation_state=state)

        response = await provider.chat_with_retry(messages=messages, provider_context=context)
        assert response is error
        assert provider.calls == 1
        assert messages == original
        assert context.conversation_state is state
        assert LLMProvider.public_error_kind(response) in {"authentication", "billing"}

    rejection_errors = [
        LLMResponse(content="API调用参数有误,请检查文档", finish_reason="error", error_status_code=400),
        LLMResponse(
            content="model does not support images",
            finish_reason="error",
            error_status_code=400,
            error_code="unsupported_image",
            error_should_retry=False,
        ),
    ]
    for streaming in (False, True):
        for error in rejection_errors:
            provider = ScriptedProvider([error, LLMResponse(content="unexpected text-only answer")])
            messages = copy.deepcopy(_IMAGE_MSG)
            original = copy.deepcopy(messages)
            call = provider.chat_stream_with_retry if streaming else provider.chat_with_retry

            response = await call(messages=messages)
            assert response == replace(error, error_kind="image_request_rejected"), (streaming, error)
            assert provider.calls == 1, (streaming, error)
            assert messages == original, (streaming, error)
            assert LLMProvider.public_error_kind(response) == "image_request_rejected", (streaming, error)
            assert LLMProvider.public_error_kind(error) == "unknown", (streaming, error)

    for streaming in (False, True):
        with monkeypatch.context() as mp:
            error = LLMResponse(content="invalid request", finish_reason="error", error_status_code=400)
            provider = ScriptedProvider([
                LLMResponse(content="unavailable", finish_reason="error", error_status_code=503),
                error,
                LLMResponse(content="unexpected text-only answer"),
            ])
            messages = copy.deepcopy(_IMAGE_MSG)
            original = copy.deepcopy(messages)
            statuses: list[RetryStatusEvent] = []

            async def _sleep(_delay: float) -> None:
                return None

            async def _status(event: RetryStatusEvent, _statuses=statuses) -> None:
                _statuses.append(event)

            mp.setattr("nanobot.providers.base.asyncio.sleep", _sleep)
            call = provider.chat_stream_with_retry if streaming else provider.chat_with_retry
            response = await call(messages=messages, on_retry_status=_status)

            assert response == replace(error, error_kind="image_request_rejected"), streaming
            assert provider.calls == 2, streaming
            assert messages == original, streaming
            assert [event.state for event in statuses] == ["waiting", "cleared"], streaming
            assert statuses[-1].error_kind == "unknown", streaming


@pytest.mark.asyncio
async def test_image_requests_preserve_native_context_and_compaction_budget(monkeypatch) -> None:
    class ContextScriptedProvider(ScriptedProvider):
        def __init__(self, responses):
            super().__init__(responses)
            self.contexts: list[ProviderCallContext] = []
            self.inputs: list[list[dict]] = []

        async def chat_with_context(self, *, provider_context, **kwargs) -> LLMResponse:
            self.contexts.append(provider_context)
            self.inputs.append(copy.deepcopy(kwargs["messages"]))
            return await self.chat(**kwargs)

        async def chat_stream_with_context(self, *, provider_context, **kwargs) -> LLMResponse:
            self.contexts.append(provider_context)
            self.inputs.append(copy.deepcopy(kwargs["messages"]))
            return await self.chat_stream(**kwargs)

    for streaming in (False, True):
        for budget in (None, 128):
            for transient in (False, True):
                with monkeypatch.context() as mp:
                    case = (streaming, budget, transient)
                    error = LLMResponse(
                        content="request failed",
                        finish_reason="error",
                        error_status_code=503 if transient else 400,
                    )
                    success = LLMResponse(content="answer with images")
                    provider = ContextScriptedProvider([error, success])
                    messages = copy.deepcopy(_IMAGE_MSG)
                    original = copy.deepcopy(messages)
                    state = ProviderConversationState(
                        kind="openai_responses",
                        provider="openai:test",
                        model="gpt-5.6",
                        version=1,
                        payload={"items": [{"type": "message", "role": "user", "content": [
                            {"type": "input_image", "image_url": "data:image/png;base64,abc"},
                        ]}]},
                        pending_messages=copy.deepcopy(_IMAGE_MSG),
                    )
                    original_state = state.to_private_record()
                    delays: list[float] = []

                    async def _sleep(delay: float, _delays=delays) -> None:
                        _delays.append(delay)

                    mp.setattr("nanobot.providers.base.asyncio.sleep", _sleep)
                    call = provider.chat_stream_with_retry if streaming else provider.chat_with_retry
                    response = await call(
                        messages=messages,
                        provider_context=ProviderCallContext(
                            conversation_state=state,
                            session_id="webui:cache-test",
                            response_preset="saved preset",
                            compaction_input_budget=budget,
                        ),
                    )

                    if transient:
                        assert response is success, case
                    else:
                        assert response == replace(error, error_kind="image_request_rejected"), case
                    assert provider.calls == (2 if transient else 1), case
                    assert messages == original, case
                    assert state.to_private_record() == original_state, case
                    assert provider.inputs == [original] * provider.calls, case
                    for context in provider.contexts:
                        assert context.conversation_state is state, case
                        assert context.compaction_input_budget == budget, case
                        assert context.session_id == "webui:cache-test", case
                        assert context.response_preset == "saved preset", case
                        assert context.compaction is provider.contexts[0].compaction, case
                    assert len(delays) == (1 if transient else 0), case


@pytest.mark.asyncio
async def test_concurrent_requests_keep_retry_status_and_attempts_local(monkeypatch) -> None:
    ready = asyncio.Event()
    calls = {"a": 0, "b": 0}
    statuses: dict[str, list[tuple[str, int, int]]] = {"a": [], "b": []}

    class ConcurrentProvider(ScriptedProvider):
        async def chat(self, messages, **kwargs):
            key = messages[-1]["content"]
            calls[key] += 1
            if calls[key] == 1:
                if all(calls.values()):
                    ready.set()
                await ready.wait()
                return LLMResponse(content="connection failed", finish_reason="error")
            return LLMResponse(content=key)

    provider = ConcurrentProvider([])
    monkeypatch.setattr(provider, "_CHAT_RETRY_DELAYS", (0.1,))

    async def request(key):
        async def status(event):
            statuses[key].append((event.state, event.attempt, event.max_attempts))

        return await provider.chat_with_retry(
            messages=[{"role": "user", "content": key}], on_retry_status=status,
        )

    results = await asyncio.wait_for(asyncio.gather(request("a"), request("b")), 2)
    assert [result.content for result in results] == ["a", "b"]
    assert calls == {"a": 2, "b": 2}
    assert statuses == {key: [("waiting", 1, 2), ("recovered", 2, 2)] for key in calls}


@pytest.mark.asyncio
async def test_cancellation_propagates_and_interrupts_retry_wait() -> None:
    provider = ScriptedProvider([asyncio.CancelledError()])
    with pytest.raises(asyncio.CancelledError):
        await provider.chat_with_retry(messages=[{"role": "user", "content": "hello"}])

    provider = ScriptedProvider([LLMResponse(
        content="rate limited", finish_reason="error", error_status_code=429, error_retry_after_s=120,
    )])
    waiting = asyncio.Event()
    statuses: list[tuple[str, int]] = []

    async def status(event):
        statuses.append((event.state, event.attempt))
        waiting.set()

    task = asyncio.create_task(provider.chat_with_retry(messages=[], on_retry_status=status))
    try:
        await asyncio.wait_for(waiting.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    assert provider.calls == 1
    assert statuses == [("waiting", 1)]


# --- Retry-After header capture ---


def test_openai_compat_error_captures_retry_after_from_headers() -> None:
    err = Exception("boom")
    err.doc = None
    err.response = SimpleNamespace(
        text='{"error":{"message":"Rate limit exceeded"}}',
        headers={"Retry-After": "20"},
    )

    response = OpenAICompatProvider._handle_error(err)

    assert response.retry_after == 20.0


def test_azure_openai_error_captures_retry_after_from_headers() -> None:
    err = Exception("boom")
    err.body = {"message": "Rate limit exceeded"}
    err.response = SimpleNamespace(
        text='{"error":{"message":"Rate limit exceeded"}}',
        headers={"Retry-After": "20"},
    )

    response = AzureOpenAIProvider._handle_error(err)

    assert response.retry_after == 20.0


def test_anthropic_error_captures_retry_after_from_headers() -> None:
    err = Exception("boom")
    err.response = SimpleNamespace(
        headers={"Retry-After": "20"},
    )

    response = AnthropicProvider._handle_error(err)

    assert response.retry_after == 20.0


# --- SDK retry defaults ---


async def test_openai_compat_disables_sdk_retries_by_default() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_client:
        provider = OpenAICompatProvider(api_key="sk-test", default_model="gpt-4o")
        await provider._ensure_client()

    kwargs = mock_client.call_args.kwargs
    assert kwargs["max_retries"] == 0


def test_anthropic_disables_sdk_retries_by_default() -> None:
    with patch("anthropic.AsyncAnthropic") as mock_client:
        AnthropicProvider(api_key="sk-test", default_model="claude-sonnet-4-5")

    kwargs = mock_client.call_args.kwargs
    assert kwargs["max_retries"] == 0


def test_anthropic_normalizes_versioned_base_url() -> None:
    with patch("anthropic.AsyncAnthropic") as mock_client:
        AnthropicProvider(
            api_key="sk-test",
            api_base="https://api.minimax.io/anthropic/v1",
            default_model="MiniMax-M2.7-highspeed",
        )

    kwargs = mock_client.call_args.kwargs
    assert kwargs["base_url"] == "https://api.minimax.io/anthropic"


def test_azure_openai_disables_sdk_retries_by_default() -> None:
    with patch("nanobot.providers.azure_openai_provider.AsyncOpenAI") as mock_client:
        AzureOpenAIProvider(
            api_key="sk-test",
            api_base="https://example.openai.azure.com",
            default_model="gpt-4.1",
        )

    kwargs = mock_client.call_args.kwargs
    assert kwargs["max_retries"] == 0


def test_bedrock_disables_sdk_retries_even_with_environment_attempts(monkeypatch) -> None:
    pytest.importorskip("boto3")
    monkeypatch.setenv("AWS_MAX_ATTEMPTS", "10")
    with patch("boto3.Session") as session:
        BedrockProvider(api_base="http://127.0.0.1:1", region="us-east-1")

    config = session.return_value.client.call_args.kwargs["config"]
    assert config.retries["total_max_attempts"] == 1


# --- Structured error metadata ---


def _fake_error_response(
    *,
    status_code: int,
    headers: dict[str, str] | None = None,
    text: str = "",
) -> SimpleNamespace:
    return SimpleNamespace(
        status_code=status_code,
        headers=headers or {},
        text=text,
    )


def test_openai_handle_error_extracts_structured_metadata() -> None:
    class FakeStatusError(Exception):
        pass

    err = FakeStatusError("boom")
    err.status_code = 409
    err.response = _fake_error_response(
        status_code=409,
        headers={"retry-after-ms": "250", "x-should-retry": "false"},
        text='{"error":{"type":"rate_limit_exceeded","code":"rate_limit_exceeded"}}',
    )
    err.body = {"error": {"type": "rate_limit_exceeded", "code": "rate_limit_exceeded"}}

    response = OpenAICompatProvider._handle_error(err)

    assert response.finish_reason == "error"
    assert response.error_status_code == 409
    assert response.error_type == "rate_limit_exceeded"
    assert response.error_code == "rate_limit_exceeded"
    assert response.error_retry_after_s == 0.25
    assert response.error_should_retry is False


def test_openai_handle_error_marks_timeout_kind() -> None:
    class FakeTimeoutError(Exception):
        pass

    response = OpenAICompatProvider._handle_error(FakeTimeoutError("timeout"))

    assert response.finish_reason == "error"
    assert response.error_kind == "timeout"


def test_anthropic_handle_error_extracts_structured_metadata() -> None:
    class FakeStatusError(Exception):
        pass

    err = FakeStatusError("boom")
    err.status_code = 408
    err.response = _fake_error_response(
        status_code=408,
        headers={"retry-after": "1.5", "x-should-retry": "true"},
    )
    err.body = {"type": "error", "error": {"type": "rate_limit_error"}}

    response = AnthropicProvider._handle_error(err)

    assert response.finish_reason == "error"
    assert response.error_status_code == 408
    assert response.error_type == "rate_limit_error"
    assert response.error_retry_after_s == 1.5
    assert response.error_should_retry is True


def test_anthropic_handle_error_marks_connection_kind() -> None:
    class FakeConnectionError(Exception):
        pass

    response = AnthropicProvider._handle_error(FakeConnectionError("connection"))

    assert response.finish_reason == "error"
    assert response.error_kind == "connection"


@pytest.mark.parametrize("expected, kwargs", [
    (True, {"error_status_code": 402}),
    (True, {"error_type": "insufficient_quota"}),
    (True, {"content": "429 You exceeded your current quota"}),
    (False, {"error_status_code": 429, "error_type": "rate_limit_exceeded"}),
])
def test_is_arrearage_response(expected: bool, kwargs: dict) -> None:
    response = LLMResponse(finish_reason="error", **{"content": "boom", **kwargs})
    assert LLMProvider.is_arrearage_response(response) is expected
