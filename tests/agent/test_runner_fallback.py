from __future__ import annotations

import asyncio
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from loguru import logger

from nanobot.config.schema import AgentDefaults, Config, InlineFallbackConfig, ModelPresetConfig
from nanobot.events import EventSink, RetryStatusEvent, RetryWaitEvent
from nanobot.providers.base import (
    GenerationSettings,
    LLMProvider,
    LLMResponse,
    ProviderCallContext,
    ProviderConversationState,
)
from nanobot.providers.conversation_state import ProviderConversationStateController
from nanobot.providers.factory import build_provider_snapshot, provider_signature
from nanobot.providers.fallback_provider import FallbackModelSelection, FallbackProvider
from nanobot.providers.openai_responses import resolve_compact_threshold


def _make_response(
    content: str = "ok",
    finish_reason: str = "stop",
    *,
    error_kind: str | None = None,
    error_status_code: int | None = None,
    error_type: str | None = None,
    error_code: str | None = None,
    error_should_retry: bool | None = None,
) -> LLMResponse:
    return LLMResponse(
        content=content,
        finish_reason=finish_reason,
        error_kind=error_kind,
        error_status_code=error_status_code,
        error_type=error_type,
        error_code=error_code,
        error_should_retry=error_should_retry,
    )


def _error_response(content: str = "api error") -> LLMResponse:
    return _make_response(content, finish_reason="error", error_kind="server_error")


def _retryable_error(content: str = "") -> LLMResponse:
    return _make_response(content, finish_reason="error", error_status_code=503)


def _fallback(
    model: str,
    provider: str = "custom",
    *,
    max_tokens: int = 8192,
    context_window_tokens: int = 65_536,
    temperature: float = 0.1,
    reasoning_effort: str | None = None,
) -> ModelPresetConfig:
    return ModelPresetConfig(
        model=model,
        provider=provider,
        max_tokens=max_tokens,
        context_window_tokens=context_window_tokens,
        temperature=temperature,
        reasoning_effort=reasoning_effort,
    )


class _FakeProvider(LLMProvider):
    """Fake provider for testing."""

    def __init__(
        self,
        name: str = "fake",
        response: LLMResponse | None = None,
        *,
        responses: list[LLMResponse] | None = None,
    ):
        super().__init__(provider_name=name)
        self.name = name
        self._response = response or _make_response()
        self._responses = iter(responses) if responses is not None else None
        self.chat_calls: list[dict[str, Any]] = []
        self.chat_stream_calls: list[dict[str, Any]] = []
        self.context_calls: list[ProviderCallContext | None] = []
        self.resumable = False
        self.compact = False

    def _next_response(self) -> LLMResponse:
        return next(self._responses) if self._responses is not None else self._response

    def get_default_model(self) -> str:
        return f"{self.name}/model"

    async def chat(self, **kwargs: Any) -> LLMResponse:
        self.chat_calls.append(dict(kwargs))
        return self._next_response()

    async def chat_stream(self, **kwargs: Any) -> LLMResponse:
        self.chat_stream_calls.append(dict(kwargs))
        response = self._next_response()
        on_delta = kwargs.get("on_content_delta")
        if on_delta and response.content:
            await on_delta(response.content)
        return response

    async def chat_with_context(
        self,
        provider_context: ProviderCallContext | None = None,
        **kwargs: Any,
    ) -> LLMResponse:
        self.context_calls.append(provider_context)
        return await self.chat(**kwargs)

    def can_resume_conversation_state(
        self,
        state: ProviderConversationState,
        model: str | None = None,
    ) -> bool:
        _ = state, model
        return self.resumable

    def supports_native_compaction(self, model: str | None = None) -> bool:
        _ = model
        return self.compact


class _RaisingProvider(LLMProvider):
    """Provider whose chat/chat_stream raise, like an auth/setup failure."""

    def __init__(self, name: str = "raiser", exc: BaseException | None = None):
        super().__init__(provider_name=name)
        self.name = name
        self._exc = exc if exc is not None else RuntimeError("GitHub Copilot is not logged in.")

    def get_default_model(self) -> str:
        return f"{self.name}/model"

    async def chat(self, **kwargs: Any) -> LLMResponse:
        raise self._exc

    async def chat_stream(self, **kwargs: Any) -> LLMResponse:
        raise self._exc


class _StreamingThenRaisingProvider(_RaisingProvider):
    async def chat_stream(self, **kwargs: Any) -> LLMResponse:
        on_content_delta = kwargs.get("on_content_delta")
        if on_content_delta:
            await on_content_delta("partial")
        raise self._exc


def test_fallback_config_validation_and_provider_signature() -> None:
    # Default fallback_models is empty.
    assert AgentDefaults().fallback_models == []

    # Accepts preset references and inline fallback configs.
    config = Config.model_validate({
        "agents": {
            "defaults": {
                "fallbackModels": [
                    "deep",
                    {
                        "provider": "openai",
                        "model": "gpt-4.1",
                        "maxTokens": 4096,
                    },
                ]
            }
        },
        "modelPresets": {
            "deep": {"provider": "anthropic", "model": "claude-opus-4-7"}
        },
    })
    assert config.agents.defaults.fallback_models[0] == "deep"
    assert config.agents.defaults.fallback_models[1] == InlineFallbackConfig(
        provider="openai",
        model="gpt-4.1",
        max_tokens=4096,
    )

    # Missing preset ref is rejected.
    with pytest.raises(ValueError, match="fallback_models.*not found"):
        Config.model_validate({
            "agents": {"defaults": {"fallbackModels": ["missing"]}},
            "modelPresets": {},
        })

    # provider_signature tracks fallback presets and fallback provider credentials.
    base = {
        "agents": {
            "defaults": {
                "modelPreset": "fast",
                "fallbackModels": ["deep"],
            }
        },
        "modelPresets": {
            "fast": {"model": "openai/gpt-4.1", "provider": "openai"},
            "deep": {"model": "anthropic/claude-sonnet-4-6", "provider": "anthropic"},
        },
        "providers": {
            "openai": {"apiKey": "primary-key"},
            "anthropic": {"apiKey": "fallback-key"},
        },
    }
    changed_fallback = {
        **base,
        "agents": {"defaults": {"modelPreset": "fast", "fallbackModels": ["backup"]}},
        "modelPresets": {
            **base["modelPresets"],
            "backup": {"model": "deepseek/deepseek-chat", "provider": "deepseek"},
        },
        "providers": {
            **base["providers"],
            "deepseek": {"apiKey": "deepseek-key"},
        },
    }
    changed_key = {
        **base,
        "providers": {
            "openai": {"apiKey": "primary-key"},
            "anthropic": {"apiKey": "new-fallback-key"},
        },
    }
    signature = provider_signature(Config.model_validate(base))
    assert signature != provider_signature(Config.model_validate(changed_fallback))
    assert signature != provider_signature(Config.model_validate(changed_key))

    # Inline fallback reasoning_effort does not inherit primary preset reasoning_effort.
    inline_cfg = Config.model_validate({
        "agents": {
            "defaults": {
                "modelPreset": "fast",
                "fallbackModels": [{"provider": "openai", "model": "gpt-4.1"}],
            }
        },
        "modelPresets": {
            "fast": {
                "model": "anthropic/claude-opus-4-5",
                "provider": "anthropic",
                "reasoningEffort": "high",
            }
        },
        "providers": {
            "anthropic": {"apiKey": "primary-key"},
            "openai": {"apiKey": "fallback-key"},
        },
    })
    fallback_signatures = provider_signature(inline_cfg)[-1]
    inline_cfg.model_presets["fast"].reasoning_effort = "low"
    assert provider_signature(inline_cfg)[-1] == fallback_signatures

    inline_cfg.agents.defaults.fallback_models = [
        InlineFallbackConfig(provider="openai", model="gpt-4.1", reasoning_effort="low")
    ]
    assert provider_signature(inline_cfg)[-1] != fallback_signatures


def test_fallback_factory_snapshot_identity_and_delegation() -> None:
    # Adding a smaller fallback must not shrink the selected preset.
    window_cfg = Config.model_validate({
        "agents": {
            "defaults": {
                "modelPreset": "fast",
                "fallbackModels": ["deep"],
            }
        },
        "modelPresets": {
            "fast": {
                "model": "openai/gpt-4.1",
                "provider": "openai",
                "contextWindowTokens": 128000,
            },
            "deep": {
                "model": "deepseek/deepseek-chat",
                "provider": "deepseek",
                "contextWindowTokens": 64000,
            },
        },
        "providers": {
            "openai": {"apiKey": "primary-key"},
            "deepseek": {"apiKey": "fallback-key"},
        },
    })
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        snapshot = build_provider_snapshot(window_cfg)

    assert snapshot.context_window_tokens == 128000
    assert isinstance(snapshot.provider, FallbackProvider)
    assert snapshot.provider._primary_context_window_tokens == 128000

    # Factory injects configured provider identity into primary and fallback leaves.
    identity_cfg = Config.model_validate({
        "agents": {
            "defaults": {
                "modelPreset": "primary",
                "fallbackModels": ["backup"],
            }
        },
        "modelPresets": {
            "primary": {"model": "primary-model", "provider": "primary_edge"},
            "backup": {"model": "backup-model", "provider": "backup_edge"},
        },
        "providers": {
            "primary_edge": {
                "apiKey": "primary-key",
                "apiBase": "https://primary.example/v1",
            },
            "backup_edge": {
                "apiKey": "backup-key",
                "apiBase": "https://backup.example/v1",
            },
        },
    })
    id_snapshot = build_provider_snapshot(identity_cfg)
    assert isinstance(id_snapshot.provider, FallbackProvider)
    assert id_snapshot.provider._primary.provider_name == "primary_edge"
    fallback_leaf = id_snapshot.provider._provider_factory(
        id_snapshot.provider._fallback_presets[0]
    )
    assert fallback_leaf.provider_name == "backup_edge"

    # Default model and generation settings delegate to primary.
    primary = _FakeProvider("primary")
    primary.generation = GenerationSettings(temperature=0.5, max_tokens=1024)
    fb = FallbackProvider(
        primary=primary,
        fallback_presets=[_fallback("a")],
        provider_factory=MagicMock(),
    )
    assert fb.get_default_model() == "primary/model"
    assert fb.generation.temperature == 0.5
    assert fb.generation.max_tokens == 1024


@pytest.mark.asyncio
async def test_primary_and_fallback_exceptions_failover_and_classification() -> None:
    # Transient network/timeout exceptions and auth/setup RuntimeError trigger fallback.
    fallbackable_exceptions = [
        ("asyncio-timeout", TimeoutError()),
        ("httpx-timeout", httpx.ReadTimeout("")),
        ("connection", httpx.ConnectError("")),
        ("httpx-network-error", httpx.ReadError("")),
        ("copilot-auth-runtime", RuntimeError("GitHub Copilot is not logged in.")),
    ]
    for label, exc in fallbackable_exceptions:
        primary = _RaisingProvider("primary", exc)
        fallback = _FakeProvider("fallback", _make_response("fallback ok"))
        factory = MagicMock(return_value=fallback)
        fb = FallbackProvider(
            primary=primary,
            fallback_presets=[_fallback("fallback-a")],
            provider_factory=factory,
        )
        result = await fb.chat(messages=[{"role": "user", "content": "hi"}], model="primary-model")
        assert result.content == "fallback ok", f"failed failover for {label}"
        assert result.finish_reason == "stop", f"unexpected finish_reason for {label}"
        factory.assert_called_once_with(_fallback("fallback-a"))

    # Authentication exception message is classified by _call_provider.
    auth_primary = _RaisingProvider("primary")
    auth_response, auth_exc = await FallbackProvider._call_provider(
        lambda provider, kwargs: provider.chat(**kwargs),
        auth_primary,
        {},
    )
    assert auth_exc is auth_primary._exc
    assert auth_response.error_kind == "authentication"

    # Non-string exception metadata is normalized to strings before fallback check.
    class NumericMetadataError(Exception):
        error_type = 429
        error_code = 429
        status_code = 429

    numeric_primary = _RaisingProvider("primary", NumericMetadataError("rate limited"))
    num_response, num_exc = await FallbackProvider._call_provider(
        lambda provider, kwargs: provider.chat(**kwargs),
        numeric_primary,
        {},
    )
    assert num_exc is numeric_primary._exc
    assert num_response.error_type == "429"
    assert num_response.error_code == "429"
    assert FallbackProvider._should_fallback(num_response) is True

    # Non-fallbackable local exceptions return error without calling factory.
    for label, exc in [
        ("value-error", ValueError("unexpected response shape")),
        ("local-permission-error", PermissionError("local provider file access failed")),
    ]:
        primary = _RaisingProvider("primary", exc)
        factory = MagicMock(return_value=_FakeProvider("fallback", _make_response("fallback")))
        fb = FallbackProvider(
            primary=primary,
            fallback_presets=[_fallback("fallback-a")],
            provider_factory=factory,
        )
        result = await fb.chat(messages=[{"role": "user", "content": "hi"}], model="primary-model")
        assert result.finish_reason == "error", f"expected error for {label}"
        assert result.content is not None
        assert str(exc) in result.content
        factory.assert_not_called()

    # Fallback exception advances to next fallback in chain.
    primary_err = _FakeProvider("primary", _error_response())
    raising_fb = _RaisingProvider("fb1")
    ok_fb = _FakeProvider("fb2", _make_response("second fallback ok"))
    fb_chain = FallbackProvider(
        primary=primary_err,
        fallback_presets=[_fallback("fallback-a"), _fallback("fallback-b")],
        provider_factory=MagicMock(side_effect=[raising_fb, ok_fb]),
    )
    chain_result = await fb_chain.chat(
        messages=[{"role": "user", "content": "hi"}], model="primary-model"
    )
    assert chain_result.content == "second fallback ok"
    assert chain_result.finish_reason == "stop"

    # Cancellation propagates directly and is not converted to failover.
    cancel_factory = MagicMock(return_value=_FakeProvider("fallback", _make_response("fallback")))
    cancel_fb = FallbackProvider(
        primary=_RaisingProvider("primary", asyncio.CancelledError()),
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=cancel_factory,
    )
    with pytest.raises(asyncio.CancelledError):
        await cancel_fb.chat(messages=[{"role": "user", "content": "hi"}])
    cancel_factory.assert_not_called()


@pytest.mark.asyncio
async def test_primary_exception_streaming_and_retry_metadata() -> None:
    # Both chat_with_retry and chat_stream_with_retry preserve transient exception metadata and backoff.
    for stream in (False, True):
        primary = _RaisingProvider("primary", TimeoutError())
        fallback = _FakeProvider("fallback", _make_response("fallback ok"))
        factory = MagicMock(return_value=fallback)
        fb = FallbackProvider(
            primary=primary,
            fallback_presets=[_fallback("fallback-a")],
            provider_factory=factory,
        )
        retry = fb.chat_stream_with_retry if stream else fb.chat_with_retry
        with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock) as sleep:
            result = await retry(messages=[{"role": "user", "content": "hi"}], model="primary-model")

        assert result.content == "fallback ok", f"failed for stream={stream}"
        assert result.finish_reason == "stop"
        factory.assert_called_once_with(_fallback("fallback-a"))
        assert sleep.await_count == 3
        assert all(
            ceiling / 2 <= request.args[0] <= ceiling
            for request, ceiling in zip(sleep.await_args_list, (1, 2, 4))
        )

    # Primary exception before streaming triggers fallback.
    stream_fb = FallbackProvider(
        primary=_RaisingProvider("primary"),
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=MagicMock(return_value=_FakeProvider("fallback", _make_response("fallback ok"))),
    )
    stream_result = await stream_fb.chat_stream(
        messages=[{"role": "user", "content": "hi"}], model="primary-model"
    )
    assert stream_result.content == "fallback ok"
    assert stream_result.finish_reason == "stop"

    # Primary exception after streaming partial output does not duplicate output via fallback.
    partial_factory = MagicMock(return_value=_FakeProvider("fallback", _make_response("duplicate")))
    deltas: list[str] = []

    async def collect_delta(text: str) -> None:
        deltas.append(text)

    partial_fb = FallbackProvider(
        primary=_StreamingThenRaisingProvider("primary"),
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=partial_factory,
    )
    partial_result = await partial_fb.chat_stream(
        messages=[{"role": "user", "content": "hi"}],
        model="primary-model",
        on_content_delta=collect_delta,
    )
    assert deltas == ["partial"]
    assert partial_result.finish_reason == "error"
    partial_factory.assert_not_called()


@pytest.mark.asyncio
async def test_core_failover_routing_parameters_and_ordering() -> None:
    # 1. Primary succeeds -> no fallback invoked.
    ok_factory = MagicMock()
    ok_fb = FallbackProvider(
        primary=_FakeProvider("primary", _make_response("primary ok")),
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=ok_factory,
    )
    ok_result = await ok_fb.chat(messages=[{"role": "user", "content": "hi"}])
    assert ok_result.content == "primary ok"
    assert ok_result.finish_reason == "stop"
    ok_factory.assert_not_called()

    # 2. First fallback succeeds, passes fallback model name, and logs primary error before fallback.
    primary = _FakeProvider("primary", _error_response("primary overloaded"))
    fallback = _FakeProvider("fallback", _make_response("fallback ok"))
    factory = MagicMock(return_value=fallback)
    logs: list[str] = []
    sink_id = logger.add(lambda message: logs.append(str(message)), format="{message}")
    try:
        fb = FallbackProvider(
            primary=primary,
            fallback_presets=[_fallback("fallback-a")],
            provider_factory=factory,
        )
        result = await fb.chat(messages=[{"role": "user", "content": "hi"}], model="primary-model")
    finally:
        logger.remove(sink_id)

    assert result.content == "fallback ok"
    assert result.finish_reason == "stop"
    factory.assert_called_once_with(_fallback("fallback-a"))
    assert primary.chat_calls[0]["model"] == "primary-model"
    assert fallback.chat_calls[0]["model"] == "fallback-a"
    assert any(
        "Primary model 'primary-model' failed: primary overloaded; trying fallback 'fallback-a'"
        in line
        for line in logs
    )

    # 3. Fallback call uses fallback preset generation fields and omits unset reasoning_effort.
    gen_fallback = _FakeProvider("fallback", _make_response("ok"))
    gen_fb = FallbackProvider(
        primary=_FakeProvider("primary", _error_response()),
        fallback_presets=[
            _fallback(
                "fallback-model",
                max_tokens=1234,
                temperature=0.4,
                reasoning_effort=None,
            )
        ],
        provider_factory=MagicMock(return_value=gen_fallback),
    )
    await gen_fb.chat(
        messages=[{"role": "user", "content": "hi"}],
        model="primary-model",
        max_tokens=8192,
        temperature=0.1,
        reasoning_effort="high",
    )
    assert gen_fallback.chat_calls[0]["model"] == "fallback-model"
    assert gen_fallback.chat_calls[0]["max_tokens"] == 1234
    assert gen_fallback.chat_calls[0]["temperature"] == 0.4
    assert "reasoning_effort" not in gen_fallback.chat_calls[0]

    # 4. Tries fallback models in order until one succeeds.
    order_factory = MagicMock(
        side_effect=[
            _FakeProvider("a", _error_response("a fail")),
            _FakeProvider("b", _make_response("b ok")),
        ]
    )
    order_fb = FallbackProvider(
        primary=_FakeProvider("primary", _error_response("primary fail")),
        fallback_presets=[_fallback("fallback-a"), _fallback("fallback-b")],
        provider_factory=order_factory,
    )
    order_result = await order_fb.chat(messages=[{"role": "user", "content": "hi"}])
    assert order_result.content == "b ok"
    assert order_factory.call_count == 2
    order_factory.assert_any_call(_fallback("fallback-a"))
    order_factory.assert_any_call(_fallback("fallback-b"))

    # 5. Factory exception skips failing preset and tries next fallback.
    skip_factory = MagicMock(
        side_effect=[ValueError("no key"), _FakeProvider("b", _make_response("b ok"))]
    )
    skip_fb = FallbackProvider(
        primary=_FakeProvider("primary", _error_response()),
        fallback_presets=[_fallback("fallback-a"), _fallback("fallback-b")],
        provider_factory=skip_factory,
    )
    skip_result = await skip_fb.chat(messages=[{"role": "user", "content": "hi"}])
    assert skip_result.content == "b ok"
    assert skip_factory.call_count == 2

    # 6. All fallbacks fail -> returns last error response.
    fail_fb = FallbackProvider(
        primary=_FakeProvider("primary", _error_response("primary fail")),
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=MagicMock(return_value=_FakeProvider("fallback", _error_response("all fail"))),
    )
    fail_result = await fail_fb.chat(messages=[{"role": "user", "content": "hi"}])
    assert fail_result.finish_reason == "error"
    assert "all fail" in fail_result.content


@pytest.mark.asyncio
async def test_empty_fallback_list_and_provider_lifecycle() -> None:
    # 1. Empty fallback list returns primary error without calling factory.
    empty_factory = MagicMock()
    empty_fb = FallbackProvider(
        primary=_FakeProvider("primary", _error_response()),
        fallback_presets=[],
        provider_factory=empty_factory,
    )
    empty_result = await empty_fb.chat(messages=[{"role": "user", "content": "hi"}])
    assert empty_result.finish_reason == "error"
    empty_factory.assert_not_called()

    # 2. Empty fallback list delegates retry entrypoints directly to primary.
    delegate_primary = _FakeProvider("primary")
    delegate_provider = FallbackProvider(delegate_primary, [], MagicMock())
    delegate_response = _make_response("primary ok")
    with (
        patch.object(
            delegate_primary,
            "chat_with_retry",
            new_callable=AsyncMock,
            return_value=delegate_response,
        ) as chat_retry,
        patch.object(
            delegate_primary,
            "chat_stream_with_retry",
            new_callable=AsyncMock,
            return_value=delegate_response,
        ) as stream_retry,
    ):
        assert (await delegate_provider.chat_with_retry([])) is delegate_response
        assert (await delegate_provider.chat_stream_with_retry([])) is delegate_response
    chat_retry.assert_awaited_once()
    stream_retry.assert_awaited_once()

    # 3. Operation event sink is preserved across primary and fallback context calls.
    async def observe(event):
        pass

    events = EventSink(observe)
    sink_primary = _FakeProvider("primary", _error_response())
    sink_fallback = _FakeProvider("fallback", _make_response("fallback ok"))
    sink_fb = FallbackProvider(
        primary=sink_primary,
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=MagicMock(return_value=sink_fallback),
    )
    sink_result = await sink_fb.chat_with_context(
        messages=[{"role": "user", "content": "hello"}],
        model="primary",
        provider_context=ProviderCallContext(events=events),
    )
    assert sink_result.content == "fallback ok"
    assert sink_primary.context_calls[0].events is events
    assert sink_fallback.context_calls[0].events is events

    # 4. Temporary fallback provider is closed after call; wrapper owns primary shutdown.
    close_primary = _FakeProvider("primary", _error_response())
    close_fallback = _FakeProvider("fallback", _make_response("fallback ok"))
    close_primary.aclose = AsyncMock()
    close_fallback.aclose = AsyncMock()
    wrapper = FallbackProvider(
        close_primary, [_fallback("backup")], MagicMock(return_value=close_fallback)
    )
    close_result = await wrapper.chat(messages=[{"role": "user", "content": "hi"}])
    assert close_result.content == "fallback ok"
    close_fallback.aclose.assert_awaited_once()
    close_primary.aclose.assert_not_awaited()
    await wrapper.aclose()
    close_primary.aclose.assert_awaited_once()


@pytest.mark.parametrize("scenario", ["chat", "failed_summary", "failed_chat", "archive", "indivisible"])
async def test_smaller_fallback_compacts_only_its_own_attempt(tmp_path, scenario):
    from agent.session_helpers import make_agent_loop
    from nanobot.bus.queue import MessageBus

    primary = _FakeProvider("primary", _make_response("unauthorized", "error", error_kind="authentication"))
    failed = _make_response("unavailable", "error", error_should_retry=False)
    small = _FakeProvider("small", responses=[
        _make_response("first checkpoint"),
        failed if scenario == "failed_summary" else _make_response("second checkpoint"),
        failed if scenario == "failed_chat" else _make_response("final result"),
    ])
    large = _FakeProvider("large", _make_response("large reply"))
    chain = FallbackProvider(
        primary, [_fallback("small", context_window_tokens=32_768), _fallback("large", context_window_tokens=128_000)],
        lambda preset: small if preset.model == "small" else large,
    )
    parts = [f"part {i}" for i in range(6)]

    def estimate(messages, *_):
        size = 25_000 if scenario == "indivisible" else 11_000
        return 1000 + sum(size if m["content"] == parts[0] else 11_000 for m in messages if m["content"] in parts), "test"

    for provider in (chain, small, large):
        provider.estimate_prompt_tokens = MagicMock(side_effect=estimate)
    loop = make_agent_loop(
        bus=MessageBus(), provider=chain, workspace=tmp_path, model="primary", context_window_tokens=128_000,
    )
    loop.tools.get_definitions = MagicMock(return_value=[])
    try:
        key = "cli:failover"
        session = loop.sessions.get_or_create(key)
        for i, part in enumerate(parts):
            session.add_message("assistant" if i % 2 else "user", part)
        loop.sessions.save(session)
        await loop.process_direct("/compact" if scenario == "archive" else "pending question", session_key=key)
        saved = await loop.sessions.state.get(key)
        assert len(primary.chat_stream_calls) == 1
        requests = [c["messages"] for c in small.chat_stream_calls]
        expected = {"indivisible": 0, "failed_summary": 2}.get(scenario, 3)
        assert len(requests) == expected
        for i, request in enumerate(requests):
            assert [m["content"] for m in request[1:3]] == parts[2 * i:2 * i + 2]
            assert ("pending question" in str(request)) == (i == 2 and scenario != "archive")
            assert estimate(request)[0] <= 32_768 - 8192
            if i:
                assert ("first checkpoint" if i == 1 else "second checkpoint") in request[0]["content"]
        journal = loop.context.memory.read_unprocessed_history(0)
        if scenario in ("failed_summary", "failed_chat", "indivisible"):
            assert large.chat_stream_calls[0]["messages"] == primary.chat_stream_calls[0]["messages"]
            assert saved.last_archived == 0
            assert journal == []
        else:
            assert not large.chat_stream_calls
            assert saved.last_archived == (6 if scenario == "archive" else 4)
            checkpoint = "final result" if scenario == "archive" else "second checkpoint"
            assert saved.metadata["_last_summary"]["text"] == checkpoint
            assert [entry["content"] for entry in journal] == [checkpoint]
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_fallback_compaction_context_windows() -> None:
    # 1. Primary native compaction uses primary_context_window_tokens and preserves session_id.
    primary = _FakeProvider("primary", _make_response("primary ok"))
    primary.compact = True
    fb = FallbackProvider(
        primary=primary,
        fallback_presets=[_fallback("small-chat", context_window_tokens=50_000)],
        provider_factory=MagicMock(),
        primary_context_window_tokens=200_000,
    )
    await fb.chat_with_context(
        messages=[{"role": "user", "content": "hi"}],
        model="gpt-5.6",
        max_tokens=10_000,
        provider_context=ProviderCallContext(
            context_window_tokens=50_000,
            session_id="webui:cache-test",
        ),
    )
    primary_context = primary.context_calls[0]
    assert primary_context is not None
    assert primary_context.context_window_tokens == 200_000
    assert primary_context.session_id == "webui:cache-test"
    assert resolve_compact_threshold(primary_context.context_window_tokens, 10_000) == 180_000

    # 2. Native fallback compaction uses its own preset context window.
    p2 = _FakeProvider("primary", _error_response())
    p2.compact = True
    f2 = _FakeProvider("fallback", _make_response("fallback ok"))
    f2.compact = True
    fb2 = FallbackProvider(
        primary=p2,
        fallback_presets=[_fallback("fallback-a", context_window_tokens=120_000)],
        provider_factory=MagicMock(return_value=f2),
        primary_context_window_tokens=200_000,
    )
    res2 = await fb2.chat_with_context(
        messages=[{"role": "user", "content": "hi"}],
        model="gpt-5.6",
        provider_context=ProviderCallContext(context_window_tokens=50_000),
    )
    assert res2.content == "fallback ok"
    assert p2.context_calls == [ProviderCallContext(context_window_tokens=200_000)]
    assert f2.context_calls == [ProviderCallContext(context_window_tokens=120_000)]

    # 3. Native fallback still gets its context window when primary does not support compaction.
    p3 = _FakeProvider("primary", _error_response())
    f3 = _FakeProvider("fallback", _make_response("fallback ok"))
    f3.compact = True
    fb3 = FallbackProvider(
        primary=p3,
        fallback_presets=[_fallback("fallback-a", context_window_tokens=120_000)],
        provider_factory=MagicMock(return_value=f3),
        primary_context_window_tokens=200_000,
    )
    messages = [{"role": "user", "content": "hi"}]
    controller = ProviderConversationStateController(
        provider=fb3,
        model="primary-model",
        messages=messages,
    )
    assert fb3.supports_native_compaction("primary-model") is False
    provider_context = controller.prepare_request(messages, context_window_tokens=50_000)
    assert provider_context == ProviderCallContext(context_window_tokens=50_000)

    res3 = await fb3.chat_with_context(
        messages=messages,
        model="primary-model",
        provider_context=provider_context,
    )
    assert res3.content == "fallback ok"
    assert p3.context_calls == [ProviderCallContext()]
    assert f3.context_calls == [ProviderCallContext(context_window_tokens=120_000)]


@pytest.mark.asyncio
async def test_fallback_conversation_state_rebuild_and_error_disposition() -> None:
    # 1. Responses -> chat fallback -> responses rebuilds conversation state cleanly.
    primary = _FakeProvider("primary", _error_response())
    primary.resumable = True
    primary.compact = True
    fallback = _FakeProvider("fallback", _make_response("fallback ok"))
    messages = [{"role": "user", "content": "hi"}]
    state = ProviderConversationState(
        kind="openai_responses",
        provider="openai:test",
        model="gpt-5.6",
        version=1,
        payload={"items": [{"type": "reasoning", "encrypted_content": "opaque"}]},
        pending_messages=list(messages),
    )
    fb = FallbackProvider(
        primary=primary,
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=MagicMock(return_value=fallback),
    )
    controller = ProviderConversationStateController(
        provider=fb,
        model="gpt-5.6",
        messages=messages,
        state=state,
    )
    provider_context = controller.prepare_request(messages, context_window_tokens=200_000)
    assert provider_context is not None

    result = await fb.chat_with_context(
        messages=messages,
        model="gpt-5.6",
        provider_context=provider_context,
    )
    assert result.content == "fallback ok"
    assert primary.context_calls == [provider_context]
    assert fallback.context_calls == [ProviderCallContext()]
    assert fallback.chat_calls[0]["messages"] == messages

    controller.observe_response(result, messages)
    messages.append({"role": "assistant", "content": result.content})
    assert controller.finish(messages) is None

    recovered_state = ProviderConversationState(
        kind="openai_responses",
        provider="openai:test",
        model="gpt-5.6",
        version=1,
        payload={"items": [{"type": "reasoning", "encrypted_content": "recovered"}]},
    )
    primary._response = LLMResponse(content="primary recovered", provider_state=recovered_state)
    next_turn = ProviderConversationStateController(
        provider=fb,
        model="gpt-5.6",
        messages=messages,
    )
    next_context = next_turn.prepare_request(messages, context_window_tokens=200_000)
    assert next_context == ProviderCallContext(context_window_tokens=200_000)

    recovered = await fb.chat_with_context(
        messages=messages,
        model="gpt-5.6",
        provider_context=next_context,
    )
    assert recovered.provider_state is recovered_state
    assert primary.context_calls[-1] == next_context
    assert primary.chat_calls[-1]["messages"] == messages

    # 2. Final fallback invalid_request error preserves primary state disposition
    #    for both transient and authentication primary failures.
    for label, primary_error_kind, primary_status, primary_should_retry in [
        ("transient", "server_error", 503, True),
        ("authentication", "authentication", 401, False),
    ]:
        err_primary = _FakeProvider(
            "primary",
            _make_response(
                "primary unavailable",
                finish_reason="error",
                error_kind=primary_error_kind,
                error_status_code=primary_status,
                error_should_retry=primary_should_retry,
            ),
        )
        err_primary.resumable = True
        err_fallback = _FakeProvider(
            "fallback",
            _make_response(
                "fallback invalid request",
                finish_reason="error",
                error_kind="invalid_request",
                error_status_code=400,
                error_should_retry=False,
            ),
        )
        err_messages = [{"role": "user", "content": "continue"}]
        err_state = ProviderConversationState(
            kind="openai_responses",
            provider="openai:test",
            model="gpt-5.6",
            version=1,
            payload={"items": [{"type": "reasoning", "encrypted_content": "opaque"}]},
            pending_messages=list(err_messages),
        )
        provider = FallbackProvider(
            primary=err_primary,
            fallback_presets=[_fallback("fallback-a")],
            provider_factory=MagicMock(return_value=err_fallback),
        )
        err_controller = ProviderConversationStateController(
            provider=provider,
            model="gpt-5.6",
            messages=err_messages,
            state=err_state,
        )
        err_context = err_controller.prepare_request(err_messages, context_window_tokens=200_000)
        assert err_context is not None

        response = await provider.chat_with_context(
            messages=err_messages,
            model="gpt-5.6",
            provider_context=err_context,
        )
        err_controller.observe_response(response, err_messages)

        assert response.content == "fallback invalid request", f"failed for {label}"
        assert response.preserve_provider_state_on_error is True, f"failed for {label}"
        restored = err_controller.finish(err_messages)
        assert restored is not None
        assert restored.payload == err_state.payload


@pytest.mark.asyncio
async def test_fallback_model_observer_and_oauth_reauth_diagnosis() -> None:
    # 1. Reports only the successful fallback model after skipping failed fallback.
    primary = _FakeProvider("primary", _error_response())
    failed_fallback = _FakeProvider("failed", _error_response("backup overloaded"))
    successful_fallback = _FakeProvider("fallback", _make_response("fallback ok"))
    fallback_models: list[str] = []

    async def _observe(selection: FallbackModelSelection) -> None:
        fallback_models.append(selection.model)
        assert selection.reauth_provider is None

    fb = FallbackProvider(
        primary=primary,
        fallback_presets=[
            _fallback("fallback-a", provider="backup"),
            _fallback("fallback-b", provider="backup"),
        ],
        provider_factory=MagicMock(side_effect=[failed_fallback, successful_fallback]),
        fallback_model_observer=_observe,
    )
    with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock) as sleep:
        result = await fb.chat_with_retry(
            messages=[{"role": "user", "content": "hi"}],
            model="primary-model",
        )
    assert result.content == "fallback ok"
    assert fallback_models == ["fallback-b"]
    assert sleep.await_count == 3
    assert all(
        ceiling / 2 <= request.args[0] <= ceiling
        for request, ceiling in zip(sleep.await_args_list, (1, 2, 4))
    )

    # 2. Reports reauth_provider only for confirmed OAuth rejections without leaking response body.
    oauth_cases = [
        ("openai_codex", 401, "token_revoked", "http", "openai_codex"),
        ("xai_grok", 401, None, "http", "xai_grok"),
        ("github_copilot", 401, None, "http", "github_copilot"),
        ("openai_codex", 400, "invalid_grant", "http", "openai_codex"),
        ("openai_codex", 403, "token_revoked", "http", "openai_codex"),
        ("openai_codex", None, None, "oauth_auth_required", "openai_codex"),
        ("openai_codex", 403, "insufficient_scope", "permission", None),
        ("openai_codex", 429, None, "rate_limit", None),
        ("openai_codex", 503, None, "server_error", None),
        ("openai_codex", None, None, "timeout", None),
        ("openai_codex", None, None, "authentication", None),
        ("openai", 401, "invalid_api_key", "authentication", None),
    ]
    for provider_name, status, code, kind, expected in oauth_cases:
        observer = AsyncMock()
        oauth_primary = _FakeProvider(
            provider_name,
            _make_response(
                "synthetic-secret invalid_token",
                "error",
                error_status_code=status,
                error_code=code,
                error_kind=kind,
            ),
        )
        provider = FallbackProvider(
            primary=oauth_primary,
            fallback_presets=[_fallback("backup")],
            provider_factory=MagicMock(return_value=_FakeProvider("backup")),
            fallback_model_observer=observer,
        )
        await provider.chat(messages=[{"role": "user", "content": "hi"}])
        observer.assert_awaited_once_with(FallbackModelSelection("backup", expected))
        assert "synthetic-secret" not in repr(observer.await_args)

    # 3. Does not reuse auth diagnosis when circuit breaker skips primary.
    cb_observer = AsyncMock()
    cb_provider = FallbackProvider(
        primary=_FakeProvider(
            "openai_codex", _make_response("revoked", "error", error_status_code=401)
        ),
        fallback_presets=[_fallback("backup")],
        provider_factory=MagicMock(return_value=_FakeProvider("backup")),
        fallback_model_observer=cb_observer,
    )
    for _ in range(4):
        await cb_provider.chat(messages=[{"role": "user", "content": "hi"}])
    assert [call.args[0].reauth_provider for call in cb_observer.await_args_list] == [
        "openai_codex",
        "openai_codex",
        "openai_codex",
        None,
    ]

    # 4. No reauth notice emitted when all fallbacks fail.
    fail_observer = AsyncMock()
    fail_provider = FallbackProvider(
        primary=_FakeProvider(
            "openai_codex", _make_response("revoked", "error", error_status_code=401)
        ),
        fallback_presets=[_fallback("backup")],
        provider_factory=MagicMock(return_value=_FakeProvider("backup", _error_response())),
        fallback_model_observer=fail_observer,
    )
    fail_res = await fail_provider.chat(messages=[{"role": "user", "content": "hi"}])
    assert fail_res.finish_reason == "error"
    fail_observer.assert_not_awaited()


@pytest.mark.asyncio
async def test_chat_stream_failover_and_stalled_recovery() -> None:
    # 1. Stream failover succeeds when no content was streamed yet.
    fb_ok = FallbackProvider(
        primary=_FakeProvider("primary", _error_response("")),
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=MagicMock(return_value=_FakeProvider("fallback", _make_response("stream ok"))),
    )
    res_ok = await fb_ok.chat_stream(messages=[{"role": "user", "content": "hi"}])
    assert res_ok.content == "stream ok"
    assert res_ok.finish_reason == "stop"

    # 2. Non-timeout error after streaming content skips failover.
    skip_factory = MagicMock()
    fb_skip = FallbackProvider(
        primary=_FakeProvider("primary", _error_response()),
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=skip_factory,
    )

    async def _noop_delta(text: str) -> None:
        pass

    res_skip = await fb_skip.chat_stream(
        messages=[{"role": "user", "content": "hi"}],
        on_content_delta=_noop_delta,
    )
    assert res_skip.finish_reason == "error"
    skip_factory.assert_not_called()

    # 3. Timeout error after streaming content recovers and falls back when on_stream_recover is provided.
    stalled_factory = MagicMock(return_value=_FakeProvider("fallback", _make_response("fallback ok")))
    fb_stalled = FallbackProvider(
        primary=_FakeProvider(
            "primary",
            _make_response("stream stalled", finish_reason="error", error_kind="timeout"),
        ),
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=stalled_factory,
    )
    streamed: list[str] = []
    recoveries: list[str] = []

    async def _delta(text: str) -> None:
        streamed.append(text)

    async def _recover() -> None:
        recoveries.append("recover")

    res_stalled = await fb_stalled.chat_stream(
        messages=[{"role": "user", "content": "hi"}],
        on_content_delta=_delta,
        on_stream_recover=_recover,
    )
    assert res_stalled.finish_reason == "stop"
    assert res_stalled.content == "fallback ok"
    stalled_factory.assert_called_once_with(_fallback("fallback-a"))
    assert streamed == ["stream stalled", "fallback ok"]
    assert recoveries == ["recover"]


@pytest.mark.asyncio
async def test_error_classification_triggers_failover() -> None:
    # _should_fallback accepts empty choices both with and without explicit error_kind.
    assert FallbackProvider._should_fallback(
        _make_response("Error: API returned empty choices.", finish_reason="error", error_kind="empty")
    )
    assert FallbackProvider._should_fallback(
        _make_response("Error: API returned empty choices.", finish_reason="error")
    )

    # All fallback-eligible primary error responses trigger failover.
    cases = [
        ("empty-choices", _make_response("Error: API returned empty choices.", finish_reason="error")),
        ("rate-limit", _error_response("rate limit exceeded")),
        ("timeout", _make_response("timed out", finish_reason="error", error_kind="timeout")),
        (
            "non-retryable-quota",
            _make_response(
                "insufficient quota",
                finish_reason="error",
                error_status_code=429,
                error_type="insufficient_quota",
                error_should_retry=False,
            ),
        ),
        (
            "insufficient-credits-400",
            _make_response(
                "[400]: You have insufficient credits to make this request.",
                finish_reason="error",
                error_status_code=400,
                error_code="BAD_REQUEST",
                error_type="invalid_request_error",
                error_should_retry=False,
            ),
        ),
        (
            "authentication-error-type",
            _make_response(
                "Error: {'error': {'type': 'authentication_error', "
                "'message': 'The API Key appears to be invalid or may have expired.'}}",
                finish_reason="error",
                error_type="authentication_error",
                error_should_retry=False,
            ),
        ),
        (
            "http-401",
            _make_response(
                "unauthorized",
                finish_reason="error",
                error_status_code=401,
                error_kind="http",
                error_should_retry=False,
            ),
        ),
        (
            "invalid-api-key-code",
            _make_response(
                "bad key",
                finish_reason="error",
                error_type="invalid_request_error",
                error_code="invalid_api_key",
                error_should_retry=False,
            ),
        ),
        (
            "expired-credentials-text",
            _make_response(
                "credentials have expired",
                finish_reason="error",
                error_should_retry=False,
            ),
        ),
        (
            "permission-error",
            _make_response(
                "permission denied",
                finish_reason="error",
                error_status_code=403,
                error_kind="permission",
                error_should_retry=False,
            ),
        ),
    ]
    fallback_preset = _fallback("fallback-a")
    for label, error_response in cases:
        factory = MagicMock(return_value=_FakeProvider("fallback", _make_response("fallback ok")))
        fb = FallbackProvider(
            primary=_FakeProvider("primary", error_response),
            fallback_presets=[fallback_preset],
            provider_factory=factory,
        )
        result = await fb.chat(messages=[{"role": "user", "content": "hi"}])
        assert result.content == "fallback ok", f"expected failover for {label}"
        assert result.finish_reason == "stop", f"expected stop for {label}"
        factory.assert_called_once_with(fallback_preset)


@pytest.mark.asyncio
async def test_non_fallbackable_errors_and_empty_preset_arrearage() -> None:
    # Non-fallbackable errors return primary error without calling factory.
    non_fallbackable = [
        (
            "plain-bad-request",
            _make_response(
                "invalid parameter: temperature must be <= 2",
                finish_reason="error",
                error_status_code=400,
                error_code="BAD_REQUEST",
                error_type="invalid_request_error",
                error_should_retry=False,
            ),
        ),
        (
            "invalid-request-kind",
            _make_response(
                "invalid request",
                finish_reason="error",
                error_status_code=400,
                error_kind="invalid_request",
            ),
        ),
        (
            "content-filter-403",
            _make_response(
                "request blocked by content filter",
                finish_reason="error",
                error_status_code=403,
                error_kind="content_filter",
                error_should_retry=False,
            ),
        ),
    ]
    for label, err_resp in non_fallbackable:
        factory = MagicMock()
        fb = FallbackProvider(
            primary=_FakeProvider("primary", err_resp),
            fallback_presets=[_fallback("fallback-a")],
            provider_factory=factory,
        )
        result = await fb.chat(messages=[{"role": "user", "content": "hi"}])
        assert result is err_resp, f"expected original error for {label}"
        assert result.finish_reason == "error"
        factory.assert_not_called()

    # Arrearage without fallback presets returns original error unchanged.
    arrearage = _make_response(
        "payment required",
        finish_reason="error",
        error_status_code=402,
        error_should_retry=False,
    )
    empty_factory = MagicMock()
    empty_fb = FallbackProvider(
        primary=_FakeProvider("primary", arrearage),
        fallback_presets=[],
        provider_factory=empty_factory,
    )
    result = await empty_fb.chat(messages=[{"role": "user", "content": "hi"}])
    assert result is arrearage
    empty_factory.assert_not_called()


@pytest.mark.asyncio
async def test_retry_before_failover_standard_mode_and_events() -> None:
    # 1. Scoped retry events preserve fallback chain ownership for both chat and stream.
    for stream in (False, True):
        primary = _FakeProvider("primary", _retryable_error("primary unavailable"))
        fallback = _FakeProvider("fallback", _make_response("fallback ok"))
        provider = FallbackProvider(
            primary, [_fallback("fallback-a")], MagicMock(return_value=fallback)
        )
        observe = AsyncMock()
        call = provider.chat_stream_with_retry if stream else provider.chat_with_retry
        with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
            result = await call(
                [{"role": "user", "content": "hi"}],
                provider_context=ProviderCallContext(events=EventSink(observe)),
            )
        assert result.content == "fallback ok", f"failed for stream={stream}"
        events = [c.args[0] for c in observe.await_args_list]
        notices = [event for event in events if isinstance(event, RetryWaitEvent)]
        assert len(notices) == 3
        assert not any("giving up" in event.content for event in notices)
        statuses = [event.state for event in events if isinstance(event, RetryStatusEvent)]
        assert statuses == ["cleared", "waiting", "waiting", "waiting", "cleared"]

    # 2. Primary recovers before fallback in both standard and persistent retry modes.
    for retry_mode in ("standard", "persistent"):
        primary = _FakeProvider(
            "primary",
            responses=[_error_response("rate limited"), _make_response("primary ok")],
        )
        factory = MagicMock()
        provider = FallbackProvider(primary, [_fallback("fallback-a")], factory)
        with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
            result = await provider.chat_with_retry(
                [{"role": "user", "content": "hi"}],
                retry_mode=retry_mode,
            )
        assert result.content == "primary ok", f"failed for retry_mode={retry_mode}"
        assert len(primary.chat_calls) == 2
        factory.assert_not_called()

    # 3. Primary exhausts before fallback without emitting a terminal giving-up event.
    exhaust_primary = _FakeProvider(
        "primary",
        responses=[_retryable_error(f"attempt {attempt}") for attempt in range(4)],
    )
    exhaust_fallback = _FakeProvider("fallback", _make_response("fallback ok"))
    exhaust_factory = MagicMock(return_value=exhaust_fallback)
    retry_events = AsyncMock()
    retry_statuses: list[RetryStatusEvent] = []

    async def _record_status(status: RetryStatusEvent) -> None:
        retry_statuses.append(status)

    exhaust_provider = FallbackProvider(
        exhaust_primary, [_fallback("fallback-a")], exhaust_factory
    )
    with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
        exhaust_result = await exhaust_provider.chat_with_retry(
            [{"role": "user", "content": "hi"}],
            on_retry_wait=retry_events,
            on_retry_status=_record_status,
        )
    assert exhaust_result.content == "fallback ok"
    assert len(exhaust_primary.chat_calls) == 4
    assert not any("giving up" in call.args[0] for call in retry_events.await_args_list)
    assert [status.state for status in retry_statuses] == [
        "waiting",
        "waiting",
        "waiting",
        "cleared",
    ]
    assert retry_statuses[-1] == RetryStatusEvent(
        state="cleared",
        attempt=4,
        max_attempts=4,
        error_kind="server",
    )
    exhaust_factory.assert_called_once_with(_fallback("fallback-a"))

    # 4. All candidates exhausting emit exactly one terminal event and final exhausted status.
    all_primary = _FakeProvider("primary", _retryable_error("primary unavailable"))
    all_fallback = _FakeProvider("fallback", _retryable_error("fallback unavailable"))
    all_wait = AsyncMock()
    all_terminal = AsyncMock()
    all_statuses: list[RetryStatusEvent] = []

    async def _record_all_status(status: RetryStatusEvent) -> None:
        all_statuses.append(status)

    all_provider = FallbackProvider(
        all_primary, [_fallback("fallback-a")], MagicMock(return_value=all_fallback)
    )
    with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
        all_result = await all_provider.chat_with_retry(
            [{"role": "user", "content": "hi"}],
            on_retry_wait=all_wait,
            on_retry_exhausted=all_terminal,
            on_retry_status=_record_all_status,
        )
    assert all_result.finish_reason == "error"
    assert len(all_primary.chat_calls) == len(all_fallback.chat_calls) == 4
    assert not any("giving up" in call.args[0] for call in all_wait.await_args_list)
    all_terminal.assert_awaited_once_with("Model request failed after 4 attempts, giving up.")
    assert "cleared" in [status.state for status in all_statuses]
    assert all_statuses[-1].state == "exhausted"

    # 5. Fallback 401 auth error preserves primary connection diagnosis and exhaustion metadata.
    diag_primary = _FakeProvider(
        "primary",
        _make_response("private network detail", finish_reason="error", error_kind="connection"),
    )
    diag_fallback = _FakeProvider(
        "fallback",
        _make_response("private auth detail", finish_reason="error", error_status_code=401),
    )
    diag_provider = FallbackProvider(
        diag_primary, [_fallback("backup")], MagicMock(return_value=diag_fallback)
    )
    diag_statuses: list[RetryStatusEvent] = []

    async def _record_diag(status: RetryStatusEvent) -> None:
        diag_statuses.append(status)

    with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
        diag_result = await diag_provider.chat_with_retry(
            [{"role": "user", "content": "hello"}],
            on_retry_status=_record_diag,
        )
    assert len(diag_primary.chat_calls) == 4
    assert len(diag_fallback.chat_calls) == 1
    assert LLMProvider.public_error_kind(diag_result) == "connection"
    assert diag_result.preserve_provider_state_on_error is True
    assert not LLMProvider.is_transient_response(diag_result)
    assert diag_statuses[-1] == RetryStatusEvent(
        state="exhausted", attempt=4, max_attempts=4, error_kind="connection"
    )

    # 6. Fallback retries before moving to next fallback model.
    fb_a = _FakeProvider(
        "fallback-a",
        responses=[_error_response("rate limited"), _make_response("fallback a ok")],
    )
    fb_a_preset = _fallback("fallback-a")
    next_factory = MagicMock(side_effect=[fb_a, _FakeProvider("fallback-b")])
    next_provider = FallbackProvider(
        _FakeProvider(
            "primary",
            _make_response(
                "unauthorized",
                finish_reason="error",
                error_kind="authentication",
                error_should_retry=False,
            ),
        ),
        [fb_a_preset, _fallback("fallback-b")],
        next_factory,
    )
    with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
        next_result = await next_provider.chat_with_retry([{"role": "user", "content": "hi"}])
    assert next_result.content == "fallback a ok"
    assert len(fb_a.chat_calls) == 2
    next_factory.assert_called_once_with(fb_a_preset)


@pytest.mark.asyncio
async def test_retry_before_failover_persistent_mode_and_open_circuit() -> None:
    # 1. Scoped persistent retry emits chain wait events and exactly one terminal exhausted status.
    primary = _FakeProvider("primary", _retryable_error("primary unavailable"))
    fallback = _FakeProvider("fallback", _retryable_error("fallback unavailable"))
    provider = FallbackProvider(
        primary, [_fallback("fallback-a")], MagicMock(return_value=fallback)
    )
    provider._PERSISTENT_IDENTICAL_ERROR_LIMIT = 2
    observe = AsyncMock()
    with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
        result = await provider.chat_with_retry(
            [{"role": "user", "content": "hi"}],
            retry_mode="persistent",
            provider_context=ProviderCallContext(events=EventSink(observe)),
        )
    assert result.finish_reason == "error"
    events = [c.args[0] for c in observe.await_args_list]
    notices = [event.content for event in events if isinstance(event, RetryWaitEvent)]
    assert len(notices) == 14
    assert sum("Persistent retry stopped" in text for text in notices) == 1
    assert not any("giving up" in text for text in notices)
    statuses = [event for event in events if isinstance(event, RetryStatusEvent)]
    assert sum(event.state == "exhausted" for event in statuses) == 1
    assert statuses[-1].state == "exhausted"

    # 2. Persistent mode repeats the whole chain whether fallback provider construction succeeds or fails.
    for factory_fails in (False, True):
        p = _FakeProvider("primary", _retryable_error("primary unavailable"))
        f = _FakeProvider("fallback", _retryable_error("fallback unavailable"))
        factory = (
            MagicMock(side_effect=ValueError("missing fallback credentials"))
            if factory_fails
            else MagicMock(return_value=f)
        )
        terminal_event = AsyncMock()
        chain_provider = FallbackProvider(p, [_fallback("fallback-a")], factory)
        chain_provider._PERSISTENT_IDENTICAL_ERROR_LIMIT = 2
        with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
            chain_res = await chain_provider.chat_with_retry(
                [{"role": "user", "content": "hi"}],
                retry_mode="persistent",
                on_retry_exhausted=terminal_event,
            )
        assert chain_res.finish_reason == "error", f"failed for factory_fails={factory_fails}"
        assert len(p.chat_calls) == 8
        assert len(f.chat_calls) == (0 if factory_fails else 8)
        assert factory.call_count == 2
        terminal_event.assert_awaited_once_with(
            "Persistent retry stopped after 2 identical errors."
        )

    # 3. Open primary circuit remains retryable with retry_after_s=60 when factory fails.
    open_primary = _FakeProvider("primary")
    open_factory = MagicMock(side_effect=ValueError("missing fallback credentials"))
    open_terminal = AsyncMock()
    open_provider = FallbackProvider(open_primary, [_fallback("fallback-a")], open_factory)
    open_provider._primary_tripped_at = 100.0
    open_provider._PERSISTENT_IDENTICAL_ERROR_LIMIT = 2
    with (
        patch("nanobot.providers.fallback_provider.time.monotonic", return_value=100.0),
        patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock),
    ):
        open_result = await open_provider.chat_with_retry(
            [{"role": "user", "content": "hi"}],
            retry_mode="persistent",
            on_retry_exhausted=open_terminal,
        )
    assert open_result.error_should_retry is True
    assert open_result.error_retry_after_s == 60
    assert open_primary.chat_calls == []
    assert open_factory.call_count == 2
    open_terminal.assert_awaited_once_with("Persistent retry stopped after 2 identical errors.")


@pytest.mark.asyncio
async def test_retry_before_failover_streaming_recovery_and_guards() -> None:
    # 1. Stream recovery keeps fallback eligible after partial timeout delta + retries.
    p1 = _FakeProvider(
        "primary",
        responses=[
            _make_response("partial", finish_reason="error", error_kind="timeout"),
            *[_retryable_error() for _ in range(3)],
        ],
    )
    f1 = MagicMock(return_value=_FakeProvider("fallback", _make_response("fallback ok")))
    streamed = AsyncMock()
    recovered = AsyncMock()
    provider1 = FallbackProvider(p1, [_fallback("fallback-a")], f1)
    with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
        res1 = await provider1.chat_stream_with_retry(
            [{"role": "user", "content": "hi"}],
            on_content_delta=streamed,
            on_stream_recover=recovered,
        )
    assert res1.content == "fallback ok"
    assert len(p1.chat_stream_calls) == 4
    assert [call.args[0] for call in streamed.await_args_list] == ["partial", "fallback ok"]
    recovered.assert_awaited_once_with()
    f1.assert_called_once_with(_fallback("fallback-a"))

    # 2. Stream without delta callback retries 4 times before falling back.
    p2 = _FakeProvider(
        "primary",
        responses=[_retryable_error(f"attempt {attempt}") for attempt in range(4)],
    )
    f2 = MagicMock(return_value=_FakeProvider("fallback", _make_response("fallback ok")))
    provider2 = FallbackProvider(p2, [_fallback("fallback-a")], f2)
    with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
        res2 = await provider2.chat_stream_with_retry([{"role": "user", "content": "hi"}])
    assert res2.content == "fallback ok"
    assert len(p2.chat_stream_calls) == 4
    f2.assert_called_once_with(_fallback("fallback-a"))

    # 3. Unrecovered partial stream keeps non-timeout fallback blocked.
    p3 = _FakeProvider(
        "primary",
        responses=[
            _make_response("partial", finish_reason="error", error_kind="timeout"),
            _retryable_error(),
            _retryable_error(),
            _retryable_error("last error"),
        ],
    )
    f3 = MagicMock()
    streamed3 = AsyncMock()
    provider3 = FallbackProvider(p3, [_fallback("fallback-a")], f3)
    with patch("nanobot.providers.base.asyncio.sleep", new_callable=AsyncMock):
        res3 = await provider3.chat_stream_with_retry(
            [{"role": "user", "content": "hi"}],
            on_content_delta=streamed3,
        )
    assert res3.content == "last error"
    streamed3.assert_awaited_once_with("partial")
    f3.assert_not_called()


@pytest.mark.asyncio
async def test_circuit_breaker_trips_and_resets_on_success() -> None:
    # 1. Skips primary after three consecutive failures.
    primary = _FakeProvider("primary", _error_response())
    fallback = _FakeProvider("fallback", _make_response("fallback ok"))
    fb = FallbackProvider(
        primary=primary,
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=MagicMock(return_value=fallback),
    )
    for _ in range(3):
        result = await fb.chat(messages=[{"role": "user", "content": "hi"}])
        assert result.content == "fallback ok"
    assert len(primary.chat_calls) == 3

    primary.chat_calls.clear()
    result = await fb.chat(messages=[{"role": "user", "content": "hi"}])
    assert result.content == "fallback ok"
    assert len(primary.chat_calls) == 0

    # 2. Resets failure counter when primary succeeds before tripping.
    reset_primary = _FakeProvider("primary", _error_response())
    reset_fb = FallbackProvider(
        primary=reset_primary,
        fallback_presets=[_fallback("fallback-a")],
        provider_factory=MagicMock(return_value=_FakeProvider("fallback", _make_response("fallback ok"))),
    )
    for _ in range(2):
        await reset_fb.chat(messages=[{"role": "user", "content": "hi"}])

    reset_primary._response = _make_response("primary ok")
    ok_res = await reset_fb.chat(messages=[{"role": "user", "content": "hi"}])
    assert ok_res.content == "primary ok"

    reset_primary._response = _error_response()
    reset_primary.chat_calls.clear()
    after_res = await reset_fb.chat(messages=[{"role": "user", "content": "hi"}])
    assert after_res.content == "fallback ok"
    assert len(reset_primary.chat_calls) == 1
