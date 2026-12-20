from __future__ import annotations

import httpx
import pytest

from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.providers.base import LLMResponse
from nanobot.webui.settings_probe import probe_model_reply


class _StubProvider:
    def __init__(self, response: LLMResponse | None = None, error: Exception | None = None) -> None:
        self._response = response
        self._error = error
        self.calls: list[dict[str, object]] = []
        self.closed = False

    async def chat(self, messages: list[dict[str, object]], **kwargs: object) -> LLMResponse:
        self.calls.append({"messages": messages, **kwargs})
        if self._error is not None:
            raise self._error
        assert self._response is not None
        return self._response

    async def aclose(self) -> None:
        self.closed = True


@pytest.mark.asyncio
async def test_probe_model_reply_caps_tokens_clears_fallbacks_and_redacts_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cfg = Config()
    cfg.agents.defaults.fallback_models = ["backup"]
    cfg.model_presets["fast"] = ModelPresetConfig(
        provider="openai",
        model="gpt-5",
        max_tokens=8192,
        temperature=0.3,
        reasoning_effort="low",
    )

    seen_configs: list[Config] = []
    stub = _StubProvider(LLMResponse(content="Hello back!", finish_reason="stop"))

    def fake_make_provider(resolved_cfg: Config, *, preset: ModelPresetConfig) -> _StubProvider:
        seen_configs.append(resolved_cfg)
        return stub

    monkeypatch.setattr("nanobot.webui.settings_probe.make_provider", fake_make_provider)

    result = await probe_model_reply(cfg, {"preset_name": "fast"})
    assert result["status"] == "ok"
    assert result["message"] == "Hello back!"
    assert stub.closed is True
    assert stub.calls[0]["max_tokens"] == 256
    assert stub.calls[0]["reasoning_effort"] == "low"
    assert seen_configs[0].agents.defaults.fallback_models == []

    # Secret-bearing upstream 401 exception must be categorized without leaking headers/tokens.
    req = httpx.Request("POST", "https://api.openai.com/v1/responses")
    resp = httpx.Response(401, request=req, text="invalid api key sk-secret-leak")
    err_stub = _StubProvider(error=httpx.HTTPStatusError("401", request=req, response=resp))
    monkeypatch.setattr("nanobot.webui.settings_probe.make_provider", lambda *_a, **_kw: err_stub)

    denied = await probe_model_reply(cfg, {"preset_name": "fast"})
    assert denied["status"] == "error"
    assert "Access denied" in denied["message"]
    assert "sk-secret-leak" not in denied["message"]
    assert err_stub.closed is True

    # Invalid preset returns structured error without creating provider.
    missing_preset = await probe_model_reply(cfg, {"preset_name": "nonexistent"})
    assert missing_preset["status"] == "error"
