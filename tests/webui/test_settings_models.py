from __future__ import annotations

import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import httpx
import pytest

from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.providers.base import LLMResponse
from nanobot.providers.oauth_model_catalog import OAuthModelCatalogSnapshot
from nanobot.providers.registry import find_by_name
from nanobot.webui.settings_contracts import MutationParams
from nanobot.webui.settings_models import (
    WebUISettingsError,
    complete_oauth_provider,
    create_model_configuration,
    login_oauth_provider,
    logout_oauth_provider,
    model_settings_payload,
    provider_connection_test_payload,
    provider_models_payload,
    update_agent_model_settings,
    update_model_call_order,
    update_model_configuration,
    update_provider_settings,
)
from nanobot.webui.settings_probe import probe_model_reply
from nanobot.webui.settings_services import WebUIOAuthFlowRegistry


def _oauth_status(_spec: Any) -> dict[str, Any]:
    return {
        "configured": False,
        "account": None,
        "expires_at": None,
        "login_supported": True,
    }


def _catalog_http_get(body: object) -> Callable[..., httpx.Response]:
    def get(url: str, **_kwargs: object) -> httpx.Response:
        return httpx.Response(200, json=body, request=httpx.Request("GET", url))

    return get


def test_preset_request_overrides_secret_isolation_and_auto_routing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config = Config()
    config.providers.openai.api_key = "fixture"
    name = create_model_configuration(config, {
        "name": ["custom"], "provider": ["openai"], "model": ["gpt-4o"],
        "extra_headers": ['{"Authorization":"private-value","X-Route":"one"}'],
        "extra_body": ['{"metadata":{"api_key":"private-body","route":"one"}}'],
    }, oauth_status=_oauth_status)
    payload = model_settings_payload(config, oauth_status=_oauth_status)
    row = next(row for row in payload["model_presets"] if row["name"] == name)
    assert row["extra_headers"]["Authorization"] == "••••••••"
    assert row["extra_body"]["metadata"]["api_key"] == "••••••••"
    assert "private-value" not in str(payload)
    assert "private-body" not in str(payload)
    assert update_model_configuration(config, {
        "name": [name], "extraHeaders": ['{"Authorization":"••••••••","X-Route":"two"}'],
    }, oauth_status=_oauth_status)
    assert config.model_presets[name].extra_headers == {"Authorization": "private-value", "X-Route": "two"}
    assert update_model_configuration(config, {
        "name": [name], "extra_headers": [""], "extra_body": ["{}"],
    }, oauth_status=_oauth_status)
    assert config.model_presets[name].extra_headers is None
    assert config.model_presets[name].extra_body is None
    with pytest.raises(WebUISettingsError, match="JSON object"):
        update_model_configuration(config, {"name": [name], "extra_query": ["[]"]}, oauth_status=_oauth_status)
    assert config.model_presets[name].extra_query is None

    switch_cfg = Config()
    switch_cfg.providers.openai.api_key = "fixture"
    switch_cfg.providers.anthropic.api_key = "fixture"
    name = create_model_configuration(switch_cfg, {
        "name": ["custom"], "provider": ["openai"], "model": ["gpt-4o"],
        "extra_headers": ['{"Authorization":"private-value"}'],
    }, oauth_status=_oauth_status)
    update_model_configuration(switch_cfg, {
        "name": [name], "provider": ["anthropic"], "model": ["claude-sonnet-4-6"],
    }, oauth_status=_oauth_status)
    assert switch_cfg.model_presets[name].extra_headers is None

    for target in ("tenant_a", "tenant_b"):
        for environment_model in (False, True):
            with monkeypatch.context() as mp:
                mp.setenv("NANOBOT_TEST_MODEL", "tenant_a/old")
                auto_cfg = Config.model_validate({
                    "providers": {prov: {"apiKey": "fixture", "apiBase": "https://shared.test/v1"}
                                  for prov in ("tenant_b", "tenant_a")},
                    "modelPresets": {"primary": {
                        "provider": "auto", "model": "${NANOBOT_TEST_MODEL}" if environment_model else "tenant_a/old",
                        "extraHeaders": {"X-Token": "private"},
                        "extraQuery": {"key": "private"}, "extraBody": {"token": "private"},
                    }},
                })
                if environment_model:
                    update_model_configuration(auto_cfg, {
                        "name": ["primary"], "temperature": ["0.3"],
                    }, oauth_status=_oauth_status)
                    assert auto_cfg.model_presets["primary"].model == "${NANOBOT_TEST_MODEL}"
                update_model_configuration(auto_cfg, {
                    "name": ["primary"], "model": [f"{target}/new"],
                }, oauth_status=_oauth_status)
                preset = auto_cfg.model_presets["primary"]
                expected = "private" if target == "tenant_a" else None
                assert (preset.extra_headers or {}).get("X-Token") == expected, (target, environment_model)
                assert (preset.extra_query or {}).get("key") == expected, (target, environment_model)
                assert (preset.extra_body or {}).get("token") == expected, (target, environment_model)

    route_cfg = Config.model_validate({
        "providers": {prov: {"apiKey": "fixture", "apiBase": "https://shared.test/v1"}
                      for prov in ("tenant_a", "tenant_b")},
        "modelPresets": {"primary": {
            "provider": "tenant_a", "model": "old", "extraHeaders": {"X-Token": "private"},
        }},
    })
    update_model_configuration(route_cfg, {
        "name": ["primary"], "provider": ["auto"], "model": ["tenant_a/new"],
    }, oauth_status=_oauth_status)
    assert route_cfg.model_presets["primary"].extra_headers == {"X-Token": "private"}
    with pytest.raises(WebUISettingsError):
        update_model_configuration(route_cfg.model_copy(deep=True), {
            "name": ["primary"], "provider": ["tenant_b"],
            "extra_headers": ['{"X-Token":"••••••••"}'],
        }, oauth_status=_oauth_status)
    update_model_configuration(route_cfg, {
        "name": ["primary"], "provider": ["tenant_b"],
        "extra_headers": ['{"X-Token":"new-secret"}'],
    }, oauth_status=_oauth_status)
    assert route_cfg.model_presets["primary"].extra_headers == {"X-Token": "new-secret"}


def test_model_domain_settings_context_window_reasoning_order_and_api() -> None:
    config = Config()
    config.providers.openrouter.api_key = "sk-before"
    agent_changed = update_agent_model_settings(
        config,
        {
            "model": ["openai/gpt-5.4"],
            "provider": ["openrouter"],
            "context_window_tokens": ["200000"],
        },
        oauth_status=_oauth_status,
    )
    provider_changed, restart_required = update_provider_settings(
        config,
        {
            "provider": ["openrouter"],
            "api_key": ["sk-after"],
        },
    )
    payload = model_settings_payload(config, oauth_status=_oauth_status)

    assert agent_changed is True
    assert provider_changed is True
    assert restart_required is False
    assert config.agents.defaults.model == "openai/gpt-5.4"
    assert config.agents.defaults.provider == "openrouter"
    assert config.agents.defaults.context_window_tokens == 200_000
    assert config.providers.openrouter.api_key == "sk-after"
    assert set(payload) == {
        "agent",
        "model_presets",
        "model_call_order",
        "model_call_order_editable",
        "image_fallback_configured",
        "model_configuration_migratable",
        "providers",
    }
    assert payload["agent"]["model"] == "openai/gpt-5.4"

    for tokens in (128_000, 131_072, 1_000_000):
        ctx_cfg = Config()
        assert update_agent_model_settings(
            ctx_cfg, {"context_window_tokens": [str(tokens)]}, oauth_status=_oauth_status,
        ), tokens
        assert ctx_cfg.agents.defaults.context_window_tokens == tokens
        assert model_settings_payload(ctx_cfg, oauth_status=_oauth_status)["agent"]["context_window_tokens"] == tokens

    for value in ("", "0", "-1", "1.5", "abc"):
        ctx_cfg = Config()
        with pytest.raises(WebUISettingsError, match="context_window_tokens must"):
            update_agent_model_settings(
                ctx_cfg, {"context_window_tokens": [value]}, oauth_status=_oauth_status,
            )
        assert ctx_cfg.agents.defaults.context_window_tokens == 200_000, value

    reason_cfg = Config()
    reason_cfg.providers.deepseek.api_key = "fixture"
    name = create_model_configuration(reason_cfg, {
        "name": ["Reasoning"], "provider": ["deepseek"], "model": ["deepseek-v4-flash"],
        "reasoning_effort": [""],
    }, oauth_status=_oauth_status)

    def saved_row() -> dict[str, Any]:
        roundtripped = Config.model_validate(reason_cfg.model_dump())
        pl = model_settings_payload(roundtripped, oauth_status=_oauth_status)
        return next(row for row in pl["model_presets"] if row["name"] == name)

    assert saved_row()["reasoning_effort"] is None
    assert saved_row()["reasoning_effort_values"] == ["", "none", "low", "high", "max"]
    for effort in ("none", "provider-native-mode", ""):
        assert update_model_configuration(reason_cfg, {
            "name": [name], "reasoning_effort": [effort],
        }, oauth_status=_oauth_status)
        assert saved_row()["reasoning_effort"] == (effort or None)

    unknown = create_model_configuration(reason_cfg, {
        "name": ["Future"], "provider": ["deepseek"], "model": ["deepseek-unlisted"],
        "reasoning_effort": ["future-effort"],
    }, oauth_status=_oauth_status)
    row = next(row for row in model_settings_payload(reason_cfg, oauth_status=_oauth_status)["model_presets"]
               if row["name"] == unknown)
    assert row["reasoning_effort"] == "future-effort"
    assert row["reasoning_effort_values"] == ["", "low", "medium", "high"]

    order_cfg = Config.model_validate({
        "providers": {"openai": {"apiKey": "fixture"}},
        "modelPresets": {preset_name: {"model": "gpt-4o", "provider": "openai"} for preset_name in ("alpha", "beta")},
    })
    assert update_model_call_order(
        order_cfg, MutationParams({"order": [" beta ", "alpha"]}), oauth_status=_oauth_status,
    )
    assert order_cfg.agents.defaults.model_preset == "beta"
    assert order_cfg.agents.defaults.fallback_models == ["alpha"]
    assert not update_model_call_order(
        order_cfg, {"presetNames": ['["beta", "alpha"]']}, oauth_status=_oauth_status,
    )
    with pytest.raises(WebUISettingsError, match="model call order must contain at least one preset"):
        update_model_call_order(
            order_cfg, MutationParams({"order": ["alpha", 5]}), oauth_status=_oauth_status,
        )
    with pytest.raises(WebUISettingsError, match="model call order must be a JSON array"):
        update_model_call_order(order_cfg, {"order": ["broken"]}, oauth_status=_oauth_status)
    assert order_cfg.agents.defaults.model_preset == "beta"
    assert order_cfg.agents.defaults.fallback_models == ["alpha"]

    api_cfg = Config()
    api_cfg.providers.openai.api_key = "fixture"
    api = {"supportedApis": ["responses"], "preferredApi": "responses"}
    changed, _ = update_provider_settings(api_cfg, MutationParams({"provider": "openai", "api": api}))
    assert changed
    assert api_cfg.providers.openai.api is not None
    assert api_cfg.providers.openai.api.preferred_api == "responses"

    api_preset = create_model_configuration(
        api_cfg, MutationParams({"name": "custom", "provider": "openai", "model": "gpt-4o", "api": api}),
        oauth_status=_oauth_status,
    )
    saved_api = api_cfg.model_presets[api_preset].api
    assert saved_api is not None
    assert saved_api.model_dump(by_alias=True, mode="json") == api
    with pytest.raises(WebUISettingsError, match="api must declare supportedApis"):
        update_model_configuration(
            api_cfg, MutationParams({"name": api_preset, "api": []}), oauth_status=_oauth_status,
        )
    assert api_cfg.model_presets[api_preset].api == saved_api
    assert update_model_configuration(
        api_cfg, MutationParams({"name": api_preset, "api": None}), oauth_status=_oauth_status,
    )
    assert api_cfg.model_presets[api_preset].api is None


def test_google_plan_lists_fixed_models_and_reports_host_login(monkeypatch: pytest.MonkeyPatch) -> None:
    from nanobot.webui.settings_model_oauth import oauth_provider_status

    monkeypatch.setattr("nanobot.providers.google_ai_plan_oauth.has_google_ai_plan_login", lambda: True)
    config = Config()
    row = next(row for row in model_settings_payload(config, oauth_status=oauth_provider_status)["providers"]
               if row["name"] == "google_ai_plan")
    assert row["configured"] and not row["oauth_login_supported"]
    assert row["request_apis"] == ["google_interactions"]
    http_get = Mock(side_effect=AssertionError("fixed catalog must not contact Google"))
    result = provider_models_payload(config, {"provider": ["google_ai_plan"]}, http_get=http_get)
    assert result["status"] == "available"
    assert {row["id"] for row in result["models"]} == {
        f"google-ai-plan/{model}" for model in ("gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite")
    }


def test_provider_model_catalog_normalization_enrichment_oauth_and_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for provider in ("openai_codex", "xai_grok", "github_copilot"):
        for refresh in (False, True):
            with monkeypatch.context() as mp:
                catalog = Mock(return_value=OAuthModelCatalogSnapshot(models=(), source="remote", fetched_at=123))
                mp.setattr("nanobot.webui.settings_models.get_oauth_model_catalog", catalog)
                query = {"provider": [provider]}
                if refresh:
                    query["refresh"] = ["1"]

                config = Config.model_validate({"providers": {provider: {}}})
                provider_models_payload(config, query, http_get=Mock())

                catalog.assert_called_once_with(provider, proxy=None, refresh=refresh)

    config = Config()
    config.providers.deepseek.api_key = "fixture"
    before = config.model_dump()
    payload = provider_models_payload(config, {"provider": ["deepseek"]}, http_get=_catalog_http_get({
        "data": [{
            "id": "deepseek-flash",
            "name": "DeepSeek Flash",
            "owned_by": "deepseek",
            "context_window": 1_048_576,
            "max_output_tokens": 131_072,
            "input_modalities": [" text ", "image", "text", "future-signal"],
            "output_modalities": ["text", " text "],
            "effort": {
                "supported_levels": [" low ", "high", "max", "adaptive", "max"],
                "default_level": " adaptive ",
            },
            "api_capabilities": {"anthropic_messages": {"system_prompt_update": True}},
            "vendor_details": {"arbitrary": "not part of the DTO"},
        }],
    }))
    assert payload["status"] == "available"
    assert payload["model_count"] == 1
    assert payload["models"] == [{
        "id": "deepseek-flash",
        "label": "DeepSeek Flash",
        "owned_by": "deepseek",
        "context_window": 1_048_576,
        "max_output_tokens": 131_072,
        "input_modalities": ["text", "image", "future-signal"],
        "output_modalities": ["text"],
        "reasoning_efforts": ["none", "low", "high", "max", "adaptive"],
        "default_reasoning_effort": "adaptive",
    }]
    assert config.model_dump() == before

    spec = find_by_name("deepseek")
    assert spec is not None
    known_ids = [model_id for model in spec.builtin_models for model_id in (model.id, *model.aliases)]
    enrich_cfg = Config.model_validate({"providers": {
        "deepseek": {"apiKey": "fixture"},
        "tenant": {"apiKey": "fixture", "apiBase": "https://catalog.test/v1"},
    }})
    raw_rows = [{"id": model_id} for model_id in [*known_ids, "deepseek-unlisted"]]
    enriched = provider_models_payload(
        enrich_cfg, {"provider": ["deepseek"]}, http_get=_catalog_http_get({"data": raw_rows}),
    )
    assert [row["id"] for row in enriched["models"]] == [*known_ids, "deepseek-unlisted"]
    for row in enriched["models"][:-1]:
        metadata = spec.model_metadata(row["id"])
        assert metadata is not None
        assert row["context_window"] == metadata.context_window
        assert row["max_output_tokens"] == metadata.max_output_tokens
        assert row["input_modalities"] == list(metadata.input_modalities)
        assert row["output_modalities"] == list(metadata.output_modalities)
        assert row["reasoning_efforts"] == list(metadata.reasoning_efforts)
        assert row["default_reasoning_effort"] == metadata.default_reasoning_effort
    assert enriched["models"][-1] == {
        "id": "deepseek-unlisted", "label": None, "owned_by": None, "context_window": None,
    }
    custom = provider_models_payload(
        enrich_cfg, {"provider": ["tenant"]}, http_get=_catalog_http_get([{"id": known_ids[0]}]),
    )
    assert custom["models"] == [{
        "id": known_ids[0], "label": None, "owned_by": None, "context_window": None,
    }]

    malformed = provider_models_payload(config, {"provider": ["deepseek"]}, http_get=_catalog_http_get({
        "data": [
            {
                "id": "invalid-types", "context_window": True, "max_output_tokens": True,
                "input_modalities": ["text", {"type": "image"}], "output_modalities": "text",
                "effort": {"supported_levels": ["low", 7], "default_level": {"level": "low"}},
                "api_capabilities": {"anthropic_messages": {}},
            },
            {
                "id": "future-model", "max_output_tokens": -1,
                "input_modalities": ["", " "], "output_modalities": {"text": True},
                "effort": {"supported_levels": [" none ", "adaptive", "none"], "default_level": "low"},
            },
            {
                "id": "legacy-context", "context_length": 8192.5, "max_output_tokens": 4096.5,
                "input_modalities": None, "output_modalities": [False], "effort": "high",
            },
        ],
    }))
    assert malformed["status"] == "available"
    assert malformed["model_count"] == 3
    assert malformed["models"] == [
        {"id": "invalid-types", "label": None, "owned_by": None, "context_window": None},
        {
            "id": "future-model", "label": None, "owned_by": None, "context_window": None,
            "input_modalities": [], "reasoning_efforts": ["none", "adaptive"],
        },
        {"id": "legacy-context", "label": None, "owned_by": None, "context_window": 8192},
    ]

    combined = provider_models_payload(config, {"provider": ["deepseek"]}, http_get=_catalog_http_get({
        "data": [{
            "id": "deepseek-flash", "max_output_tokens": True, "input_modalities": [],
            "effort": {"supported_levels": ["none", "adaptive"], "default_level": "high"},
        }],
    }))
    assert combined["models"] == [{
        "id": "deepseek-flash", "label": None, "owned_by": None, "context_window": 1_000_000,
        "max_output_tokens": 393_216, "input_modalities": [], "output_modalities": ["text"],
        "reasoning_efforts": ["none", "adaptive"],
    }]

    for status_code in (401, 403):
        auth_cfg = Config()
        auth_cfg.providers.deepseek.api_key = "sk-invalid"

        def fake_auth_get(url: str, _code: int = status_code, **_kwargs: object) -> httpx.Response:
            return httpx.Response(_code, json={"error": "invalid"}, request=httpx.Request("GET", url))

        auth_payload = provider_models_payload(auth_cfg, {"provider": ["deepseek"]}, http_get=fake_auth_get)
        assert auth_payload["status"] == "auth_error", status_code
        assert str(status_code) in (auth_payload["message"] or ""), status_code
        assert auth_payload["models"] == [], status_code


def test_provider_connection_probe_supports_drafts_saved_keys_anthropic_local_and_errors() -> None:
    config = Config()
    config.providers.openai.api_key = "sk-saved-openai"
    before = config.model_dump()
    seen: list[tuple[str, dict[str, str]]] = []

    def fake_get(url: str, **kwargs: Any) -> httpx.Response:
        seen.append((url, dict(kwargs.get("headers") or {})))
        if not kwargs["headers"].get("Authorization") and "11434" not in url and "broken" not in url:
            return httpx.Response(401, request=httpx.Request("GET", url))
        if "anthropic.com" in url:
            return httpx.Response(200, json={"data": [{"id": "claude-sonnet-4-6"}]}, request=httpx.Request("GET", url))
        if "11434" in url:
            return httpx.Response(200, json={"data": [{"id": "qwen2.5:7b"}, {"id": "llama3.2"}]}, request=httpx.Request("GET", url))
        if "unauthorized" in url:
            return httpx.Response(401, json={"error": "bad key"}, request=httpx.Request("GET", url))
        if "broken" in url:
            return httpx.Response(502, text="bad gateway", request=httpx.Request("GET", url))
        return httpx.Response(200, json={"data": [{"id": "gpt-4o"}]}, request=httpx.Request("GET", url))

    ok_saved = provider_connection_test_payload(config, MutationParams({"provider": "openai"}), http_get=fake_get)
    assert ok_saved["ok"] is True
    assert ok_saved["status"] == "ok"
    assert ok_saved["model_count"] == 1
    assert seen[-2][0] == "https://api.openai.com/v1/models"
    assert seen[-2][1]["Authorization"] == "Bearer sk-saved-openai"

    ok_anthropic = provider_connection_test_payload(
        config,
        MutationParams({"provider": "anthropic", "apiKey": "sk-ant-draft"}),
        http_get=fake_get,
    )
    assert ok_anthropic["ok"] is True
    assert ok_anthropic["model_count"] == 1
    assert seen[-2][0] == "https://api.anthropic.com/v1/models"
    assert seen[-2][1]["Authorization"] == "Bearer sk-ant-draft"
    assert seen[-2][1]["anthropic-version"] == "2026-10-21"

    ok_ollama = provider_connection_test_payload(
        config,
        MutationParams({"provider": "ollama", "apiBase": "http://localhost:11434/v1"}),
        http_get=fake_get,
    )
    assert ok_ollama["ok"] is True
    assert ok_ollama["model_count"] == 2
    assert "Authorization" not in seen[-1][1]

    auth_fail = provider_connection_test_payload(
        config,
        MutationParams({"provider": "custom", "apiBase": "https://unauthorized.test/v1", "apiKey": "bad"}),
        http_get=fake_get,
    )
    assert auth_fail["ok"] is False
    assert auth_fail["status"] == "auth_error"
    assert "401" in (auth_fail["message"] or "")

    server_fail = provider_connection_test_payload(
        config,
        MutationParams({"provider": "custom", "apiBase": "https://broken.test/v1"}),
        http_get=fake_get,
    )
    assert server_fail["ok"] is False
    assert server_fail["status"] == "error"
    assert "502" in (server_fail["message"] or "")

    missing_key = provider_connection_test_payload(config, MutationParams({"provider": "deepseek"}), http_get=fake_get)
    assert missing_key["ok"] is False
    assert missing_key["status"] == "not_configured"

    unsupported = provider_connection_test_payload(config, MutationParams({"provider": "bedrock"}), http_get=fake_get)
    assert unsupported["ok"] is False
    assert unsupported["status"] == "unsupported"

    assert config.model_dump() == before


class _StubProbeProvider:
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
    stub = _StubProbeProvider(LLMResponse(content="Hello back!", finish_reason="stop"))

    def fake_make_provider(resolved_cfg: Config, *, preset: ModelPresetConfig) -> _StubProbeProvider:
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

    req = httpx.Request("POST", "https://api.openai.com/v1/responses")
    resp = httpx.Response(401, request=req, text="invalid api key sk-secret-leak")
    err_stub = _StubProbeProvider(error=httpx.HTTPStatusError("401", request=req, response=resp))
    monkeypatch.setattr("nanobot.webui.settings_probe.make_provider", lambda *_a, **_kw: err_stub)

    denied = await probe_model_reply(cfg, {"preset_name": "fast"})
    assert denied["status"] == "error"
    assert "Access denied" in denied["message"]
    assert "sk-secret-leak" not in denied["message"]
    assert err_stub.closed is True

    missing_preset = await probe_model_reply(cfg, {"preset_name": "nonexistent"})
    assert missing_preset["status"] == "error"


def test_copilot_prompt_poll_and_owned_cancellation(monkeypatch):
    stopped = threading.Event()

    def login(*, on_authorization, cancelled, persist, **_kwargs):
        assert persist is False
        on_authorization("https://github.com/login/device", "ABCD-EFGH", 60)
        cancelled.wait(2)
        stopped.set()
        raise RuntimeError("cancelled")

    monkeypatch.setattr("nanobot.providers.github_copilot_oauth.login_github_copilot", login)
    registry = WebUIOAuthFlowRegistry()
    payload = login_oauth_provider(
        Config(), {"provider": ["github_copilot"]}, oauth_flows=registry,
        config_path=None,
    )
    assert set(payload) == {
        "status", "provider", "flow_id", "authorization_url", "user_code",
        "expires_in", "completion_input",
    }
    assert payload["user_code"] == "ABCD-EFGH"
    assert payload["completion_input"] == "device_code"
    query = {"provider": ["github_copilot"], "flow_id": [payload["flow_id"]]}
    kwargs = dict(oauth_flows=registry, config_path=None, settings_payload=lambda **_: {})
    try:
        assert complete_oauth_provider(query, **kwargs)["status"] == "pending"
        with pytest.raises(ValueError, match="expired"):
            complete_oauth_provider({**query, "provider": ["openai_codex"], "cancel": ["true"]}, **kwargs)
        assert registry.get("github_copilot", payload["flow_id"]) is not None
        result = complete_oauth_provider({**query, "cancel": ["true"]}, **kwargs)
        assert result["status"] == "cancelled"
        assert registry.get("github_copilot", payload["flow_id"]) is None
        assert stopped.wait(1)
    finally:
        registry.clear("github_copilot")


@pytest.mark.parametrize("action", ["logout", "replacement"])
def test_cancels_copilot_login_while_device_prompt_is_loading(monkeypatch, tmp_path, action):
    entered = threading.Event()
    release_prompt = threading.Event()
    finished = threading.Event()
    saved = []

    def login(*, on_authorization, **_kwargs):
        if not entered.is_set():
            entered.set()
            assert release_prompt.wait(3)
            finished.set()
        on_authorization("https://github.com/login/device", "ABCD-EFGH", 60)
        return SimpleNamespace(access="late-account-secret")

    monkeypatch.setattr("nanobot.providers.github_copilot_oauth.login_github_copilot", login)
    monkeypatch.setattr("nanobot.providers.github_copilot_provider.get_storage", lambda: SimpleNamespace(
        get_token_path=lambda: tmp_path / "copilot.json", save=saved.append,
    ))
    registry = WebUIOAuthFlowRegistry()
    kwargs = dict(oauth_flows=registry, config_path=None)
    query = {"provider": ["github_copilot"]}
    with ThreadPoolExecutor(max_workers=1) as pool:
        started = pool.submit(login_oauth_provider, Config(), query, **kwargs)
        try:
            assert entered.wait(2)
            if action == "logout":
                logout_oauth_provider(query, **kwargs, settings_payload=lambda **_: {})
            else:
                replacement = login_oauth_provider(Config(), query, **kwargs)
                assert registry.get("github_copilot", replacement["flow_id"]) is not None
            with pytest.raises(WebUISettingsError, match="GitHub sign-in failed"):
                started.result(timeout=1)
            assert saved == []
        finally:
            release_prompt.set()
            assert finished.wait(1)
            registry.clear("github_copilot")


def test_failed_copilot_start_removes_registered_flow(monkeypatch):
    from nanobot.providers.github_copilot_oauth import GitHubCopilotOAuthFlow

    registered = []
    registry = WebUIOAuthFlowRegistry()
    register = registry.register

    def capture(provider, flow_id, flow):
        registered.append((provider, flow_id, flow))
        register(provider, flow_id, flow)

    def fail_start(_self):
        raise RuntimeError("upstream failure")

    monkeypatch.setattr(registry, "register", capture)
    monkeypatch.setattr(GitHubCopilotOAuthFlow, "start", fail_start)
    with pytest.raises(WebUISettingsError, match="GitHub sign-in failed"):
        login_oauth_provider(
            Config(), {"provider": ["github_copilot"]}, oauth_flows=registry,
            config_path=None,
        )
    assert len(registered) == 1
    provider, flow_id, flow = registered[0]
    assert registry.get(provider, flow_id) is None
    assert flow.expired
