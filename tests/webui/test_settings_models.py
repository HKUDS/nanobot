from __future__ import annotations

from collections.abc import Callable
from typing import Any

import httpx
import pytest

from nanobot.config.schema import Config
from nanobot.providers.registry import find_by_name
from nanobot.webui.settings_contracts import MutationParams
from nanobot.webui.settings_models import (
    WebUISettingsError,
    create_model_configuration,
    model_settings_payload,
    provider_connection_test_payload,
    provider_models_payload,
    update_agent_model_settings,
    update_model_call_order,
    update_model_configuration,
    update_provider_settings,
)


def test_preset_request_overrides_redact_roundtrip_and_clear():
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


def test_preset_provider_switch_clears_secrets():
    config = Config()
    config.providers.openai.api_key = "fixture"
    config.providers.anthropic.api_key = "fixture"
    name = create_model_configuration(config, {
        "name": ["custom"], "provider": ["openai"], "model": ["gpt-4o"],
        "extra_headers": ['{"Authorization":"private-value"}'],
    }, oauth_status=_oauth_status)
    update_model_configuration(config, {
        "name": [name], "provider": ["anthropic"], "model": ["claude-sonnet-4-6"],
    }, oauth_status=_oauth_status)
    assert config.model_presets[name].extra_headers is None


def _oauth_status(_spec: Any) -> dict[str, Any]:
    return {
        "configured": False,
        "account": None,
        "expires_at": None,
        "login_supported": True,
    }


@pytest.mark.parametrize("target", ["tenant_a", "tenant_b"])
@pytest.mark.parametrize("environment_model", [False, True])
def test_auto_preset_model_change_isolates_connection_settings(target, environment_model, monkeypatch):
    monkeypatch.setenv("NANOBOT_TEST_MODEL", "tenant_a/old")
    config = Config.model_validate({
        "providers": {name: {"apiKey": "fixture", "apiBase": "https://shared.test/v1"}
                      for name in ("tenant_b", "tenant_a")},
        "modelPresets": {"primary": {
            "provider": "auto", "model": "${NANOBOT_TEST_MODEL}" if environment_model else "tenant_a/old",
            "extraHeaders": {"X-Token": "private"},
            "extraQuery": {"key": "private"}, "extraBody": {"token": "private"},
        }},
    })
    if environment_model:
        update_model_configuration(config, {
            "name": ["primary"], "temperature": ["0.3"],
        }, oauth_status=_oauth_status)
        assert config.model_presets["primary"].model == "${NANOBOT_TEST_MODEL}"
    update_model_configuration(config, {
        "name": ["primary"], "model": [f"{target}/new"],
    }, oauth_status=_oauth_status)
    preset = config.model_presets["primary"]
    expected = "private" if target == "tenant_a" else None
    assert (preset.extra_headers or {}).get("X-Token") == expected
    assert (preset.extra_query or {}).get("key") == expected
    assert (preset.extra_body or {}).get("token") == expected


def test_auto_routing_retains_same_connection_settings_but_new_connection_accepts_only_new_values():
    config = Config.model_validate({
        "providers": {name: {"apiKey": "fixture", "apiBase": "https://shared.test/v1"}
                      for name in ("tenant_a", "tenant_b")},
        "modelPresets": {"primary": {
            "provider": "tenant_a", "model": "old", "extraHeaders": {"X-Token": "private"},
        }},
    })
    update_model_configuration(config, {
        "name": ["primary"], "provider": ["auto"], "model": ["tenant_a/new"],
    }, oauth_status=_oauth_status)
    assert config.model_presets["primary"].extra_headers == {"X-Token": "private"}
    with pytest.raises(WebUISettingsError):
        update_model_configuration(config.model_copy(deep=True), {
            "name": ["primary"], "provider": ["tenant_b"],
            "extra_headers": ['{"X-Token":"••••••••"}'],
        }, oauth_status=_oauth_status)
    update_model_configuration(config, {
        "name": ["primary"], "provider": ["tenant_b"],
        "extra_headers": ['{"X-Token":"new-secret"}'],
    }, oauth_status=_oauth_status)
    assert config.model_presets["primary"].extra_headers == {"X-Token": "new-secret"}


def test_model_domain_owns_dto_and_config_updates() -> None:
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
        "model_api_resolution_supported",
        "provider_api_configuration_supported",
        "model_request_overrides_supported",
        "providers",
    }
    assert payload["agent"]["model"] == "openai/gpt-5.4"
    assert payload["model_api_resolution_supported"] is True


@pytest.mark.parametrize("tokens", [128_000, 131_072, 1_000_000])
def test_default_context_window_accepts_custom_tokens(tokens: int) -> None:
    config = Config()
    assert update_agent_model_settings(
        config, {"context_window_tokens": [str(tokens)]}, oauth_status=_oauth_status,
    )
    assert config.agents.defaults.context_window_tokens == tokens
    assert model_settings_payload(config, oauth_status=_oauth_status)["agent"]["context_window_tokens"] == tokens


@pytest.mark.parametrize("value", ["", "0", "-1", "1.5", "abc"])
def test_default_context_window_rejects_invalid_tokens(value: str) -> None:
    config = Config()
    with pytest.raises(WebUISettingsError, match="context_window_tokens must"):
        update_agent_model_settings(
            config, {"context_window_tokens": [value]}, oauth_status=_oauth_status,
        )
    assert config.agents.defaults.context_window_tokens == 200_000


@pytest.mark.parametrize("provider", ["openai_codex", "xai_grok", "github_copilot"])
@pytest.mark.parametrize("refresh", [False, True])
def test_provider_model_refresh_reaches_oauth_catalog(monkeypatch, provider, refresh):
    from unittest.mock import Mock

    from nanobot.providers.oauth_model_catalog import OAuthModelCatalogSnapshot

    catalog = Mock(return_value=OAuthModelCatalogSnapshot(models=(), source="remote", fetched_at=123))
    monkeypatch.setattr("nanobot.webui.settings_models.get_oauth_model_catalog", catalog)
    query = {"provider": [provider]}
    if refresh:
        query["refresh"] = ["1"]

    config = Config.model_validate({"providers": {provider: {}}})
    provider_models_payload(config, query, http_get=Mock())

    catalog.assert_called_once_with(provider, proxy=None, refresh=refresh)


def _catalog_http_get(body: object) -> Callable[..., httpx.Response]:
    def get(url: str, **_kwargs: object) -> httpx.Response:
        return httpx.Response(200, json=body, request=httpx.Request("GET", url))

    return get


def test_provider_catalog_normalizes_official_model_metadata_without_changing_budgets() -> None:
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


def test_provider_catalog_enriches_legacy_known_ids_but_not_unknown_or_custom_models() -> None:
    spec = find_by_name("deepseek")
    assert spec is not None
    known_ids = [model_id for model in spec.builtin_models for model_id in (model.id, *model.aliases)]
    config = Config.model_validate({"providers": {
        "deepseek": {"apiKey": "fixture"},
        "tenant": {"apiKey": "fixture", "apiBase": "https://catalog.test/v1"},
    }})
    raw_rows = [{"id": model_id} for model_id in [*known_ids, "deepseek-unlisted"]]
    payload = provider_models_payload(
        config, {"provider": ["deepseek"]}, http_get=_catalog_http_get({"data": raw_rows}),
    )

    assert [row["id"] for row in payload["models"]] == [*known_ids, "deepseek-unlisted"]
    for row in payload["models"][:-1]:
        metadata = spec.model_metadata(row["id"])
        assert metadata is not None
        assert row["context_window"] == metadata.context_window
        assert row["max_output_tokens"] == metadata.max_output_tokens
        assert row["input_modalities"] == list(metadata.input_modalities)
        assert row["output_modalities"] == list(metadata.output_modalities)
        assert row["reasoning_efforts"] == list(metadata.reasoning_efforts)
        assert row["default_reasoning_effort"] == metadata.default_reasoning_effort
    assert payload["models"][-1] == {
        "id": "deepseek-unlisted", "label": None, "owned_by": None, "context_window": None,
    }

    custom = provider_models_payload(
        config, {"provider": ["tenant"]}, http_get=_catalog_http_get([{"id": known_ids[0]}]),
    )
    assert custom["models"] == [{
        "id": known_ids[0], "label": None, "owned_by": None, "context_window": None,
    }]


def test_provider_catalog_discards_malformed_optional_fields_not_model_rows() -> None:
    config = Config()
    config.providers.deepseek.api_key = "fixture"
    payload = provider_models_payload(config, {"provider": ["deepseek"]}, http_get=_catalog_http_get({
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

    assert payload["status"] == "available"
    assert payload["model_count"] == 3
    assert payload["models"] == [
        {"id": "invalid-types", "label": None, "owned_by": None, "context_window": None},
        {
            "id": "future-model", "label": None, "owned_by": None, "context_window": None,
            "input_modalities": [], "reasoning_efforts": ["none", "adaptive"],
        },
        {"id": "legacy-context", "label": None, "owned_by": None, "context_window": 8192},
    ]


def test_provider_catalog_combines_valid_online_fields_with_known_fallback() -> None:
    config = Config()
    config.providers.deepseek.api_key = "fixture"
    payload = provider_models_payload(config, {"provider": ["deepseek"]}, http_get=_catalog_http_get({
        "data": [{
            "id": "deepseek-flash", "max_output_tokens": True, "input_modalities": [],
            "effort": {"supported_levels": ["none", "adaptive"], "default_level": "high"},
        }],
    }))

    assert payload["models"] == [{
        "id": "deepseek-flash", "label": None, "owned_by": None, "context_window": 1_000_000,
        "max_output_tokens": 393_216, "input_modalities": [], "output_modalities": ["text"],
        "reasoning_efforts": ["none", "adaptive"],
    }]


def test_known_reasoning_efforts_preserve_default_none_and_custom_roundtrips() -> None:
    config = Config()
    config.providers.deepseek.api_key = "fixture"
    name = create_model_configuration(config, {
        "name": ["Reasoning"], "provider": ["deepseek"], "model": ["deepseek-v4-flash"],
        "reasoning_effort": [""],
    }, oauth_status=_oauth_status)

    def saved_row() -> dict[str, Any]:
        roundtripped = Config.model_validate(config.model_dump())
        payload = model_settings_payload(roundtripped, oauth_status=_oauth_status)
        return next(row for row in payload["model_presets"] if row["name"] == name)

    assert saved_row()["reasoning_effort"] is None
    assert saved_row()["reasoning_effort_values"] == ["", "none", "low", "high", "max"]
    for effort in ("none", "provider-native-mode", ""):
        assert update_model_configuration(config, {
            "name": [name], "reasoning_effort": [effort],
        }, oauth_status=_oauth_status)
        assert saved_row()["reasoning_effort"] == (effort or None)

    unknown = create_model_configuration(config, {
        "name": ["Future"], "provider": ["deepseek"], "model": ["deepseek-unlisted"],
        "reasoning_effort": ["future-effort"],
    }, oauth_status=_oauth_status)
    row = next(row for row in model_settings_payload(config, oauth_status=_oauth_status)["model_presets"]
               if row["name"] == unknown)
    assert row["reasoning_effort"] == "future-effort"
    assert row["reasoning_effort_values"] == ["", "low", "medium", "high"]


def test_model_call_order_accepts_json_request_and_legacy_alias() -> None:
    config = Config.model_validate({
        "providers": {"openai": {"apiKey": "fixture"}},
        "modelPresets": {name: {"model": "gpt-4o", "provider": "openai"} for name in ("alpha", "beta")},
    })
    assert update_model_call_order(
        config, MutationParams({"order": [" beta ", "alpha"]}), oauth_status=_oauth_status,
    )
    assert config.agents.defaults.model_preset == "beta"
    assert config.agents.defaults.fallback_models == ["alpha"]
    assert not update_model_call_order(
        config, {"presetNames": ['["beta", "alpha"]']}, oauth_status=_oauth_status,
    )

    with pytest.raises(WebUISettingsError, match="model call order must contain at least one preset"):
        update_model_call_order(
            config, MutationParams({"order": ["alpha", 5]}), oauth_status=_oauth_status,
        )
    with pytest.raises(WebUISettingsError, match="model call order must be a JSON array"):
        update_model_call_order(config, {"order": ["broken"]}, oauth_status=_oauth_status)
    assert config.agents.defaults.model_preset == "beta"
    assert config.agents.defaults.fallback_models == ["alpha"]


def test_structured_api_declarations_can_be_set_and_cleared() -> None:
    config = Config()
    config.providers.openai.api_key = "fixture"
    api = {"supportedApis": ["responses"], "preferredApi": "responses"}
    changed, _ = update_provider_settings(config, MutationParams({"provider": "openai", "api": api}))
    assert changed
    assert config.providers.openai.api is not None
    assert config.providers.openai.api.preferred_api == "responses"

    name = create_model_configuration(
        config, MutationParams({"name": "custom", "provider": "openai", "model": "gpt-4o", "api": api}),
        oauth_status=_oauth_status,
    )
    saved_api = config.model_presets[name].api
    assert saved_api is not None
    assert saved_api.model_dump(by_alias=True, mode="json") == api
    with pytest.raises(WebUISettingsError, match="api must declare supportedApis"):
        update_model_configuration(
            config, MutationParams({"name": name, "api": []}), oauth_status=_oauth_status,
        )
    assert config.model_presets[name].api == saved_api
    assert update_model_configuration(
        config, MutationParams({"name": name, "api": None}), oauth_status=_oauth_status,
    )
    assert config.model_presets[name].api is None


@pytest.mark.parametrize("status_code", [401, 403])
def test_provider_models_payload_reports_auth_error_instead_of_not_configured(
    status_code: int,
) -> None:
    config = Config()
    config.providers.deepseek.api_key = "sk-invalid"

    def fake_get(url: str, **_kwargs: object) -> httpx.Response:
        return httpx.Response(status_code, json={"error": "invalid"}, request=httpx.Request("GET", url))

    payload = provider_models_payload(config, {"provider": ["deepseek"]}, http_get=fake_get)

    assert payload["status"] == "auth_error"
    assert str(status_code) in (payload["message"] or "")
    assert payload["models"] == []


def test_provider_connection_probe_supports_drafts_saved_keys_anthropic_local_and_errors() -> None:
    config = Config()
    config.providers.openai.api_key = "sk-saved-openai"
    before = config.model_dump()
    seen: list[tuple[str, dict[str, str]]] = []

    def fake_get(url: str, **kwargs: Any) -> httpx.Response:
        seen.append((url, dict(kwargs.get("headers") or {})))
        if "anthropic.com" in url:
            return httpx.Response(200, json={"data": [{"id": "claude-sonnet-4-6"}]}, request=httpx.Request("GET", url))
        if "11434" in url:
            return httpx.Response(200, json={"data": [{"id": "qwen2.5:7b"}, {"id": "llama3.2"}]}, request=httpx.Request("GET", url))
        if "unauthorized" in url:
            return httpx.Response(401, json={"error": "bad key"}, request=httpx.Request("GET", url))
        if "broken" in url:
            return httpx.Response(502, text="bad gateway", request=httpx.Request("GET", url))
        return httpx.Response(200, json={"data": [{"id": "gpt-4o"}]}, request=httpx.Request("GET", url))

    # Falls back to saved API key for configured OpenAI provider
    ok_saved = provider_connection_test_payload(config, MutationParams({"provider": "openai"}), http_get=fake_get)
    assert ok_saved["ok"] is True
    assert ok_saved["status"] == "ok"
    assert ok_saved["model_count"] == 1
    assert seen[-1][0] == "https://api.openai.com/v1/models"
    assert seen[-1][1]["Authorization"] == "Bearer sk-saved-openai"

    # Anthropic draft probe uses X-Api-Key, anthropic-version, and /v1/models
    ok_anthropic = provider_connection_test_payload(
        config,
        MutationParams({"provider": "anthropic", "apiKey": "sk-ant-draft"}),
        http_get=fake_get,
    )
    assert ok_anthropic["ok"] is True
    assert ok_anthropic["model_count"] == 1
    assert seen[-1][0] == "https://api.anthropic.com/v1/models"
    assert seen[-1][1]["X-Api-Key"] == "sk-ant-draft"
    assert seen[-1][1]["anthropic-version"] == "2023-06-01"

    # Local Ollama probe works without an API key
    ok_ollama = provider_connection_test_payload(
        config,
        MutationParams({"provider": "ollama", "apiBase": "http://localhost:11434/v1"}),
        http_get=fake_get,
    )
    assert ok_ollama["ok"] is True
    assert ok_ollama["model_count"] == 2
    assert "Authorization" not in seen[-1][1]

    # Custom unsaved provider probe with 401 returns auth_error
    auth_fail = provider_connection_test_payload(
        config,
        MutationParams({"provider": "custom", "apiBase": "https://unauthorized.test/v1", "apiKey": "bad"}),
        http_get=fake_get,
    )
    assert auth_fail["ok"] is False
    assert auth_fail["status"] == "auth_error"
    assert "401" in (auth_fail["message"] or "")

    # Upstream 502 returns status=error with HTTP code
    server_fail = provider_connection_test_payload(
        config,
        MutationParams({"provider": "custom", "apiBase": "https://broken.test/v1"}),
        http_get=fake_get,
    )
    assert server_fail["ok"] is False
    assert server_fail["status"] == "error"
    assert "502" in (server_fail["message"] or "")

    # Missing API key for cloud provider returns not_configured without calling upstream
    missing_key = provider_connection_test_payload(config, MutationParams({"provider": "deepseek"}), http_get=fake_get)
    assert missing_key["ok"] is False
    assert missing_key["status"] == "not_configured"

    # Unsupported provider returns unsupported
    unsupported = provider_connection_test_payload(config, MutationParams({"provider": "bedrock"}), http_get=fake_get)
    assert unsupported["ok"] is False
    assert unsupported["status"] == "unsupported"

    # Never mutates config
    assert config.model_dump() == before
