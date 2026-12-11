from __future__ import annotations

from collections.abc import Callable
from typing import Any
from unittest.mock import Mock

import httpx
import pytest

from nanobot.config.schema import Config
from nanobot.providers.oauth_model_catalog import OAuthModelCatalogSnapshot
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
    # Redact, roundtrip masked secret, clear overrides, and reject invalid JSON.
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

    # Switching preset provider clears previous secret headers.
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

    # Auto preset model change preserves connection settings on same tenant and clears on tenant change.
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

    # Auto routing retains same-connection settings, while switching connection rejects masked secrets and accepts new ones.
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
    # Domain owns DTO shape and updates agent + provider settings cleanly.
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

    # Context window accepts valid custom token counts.
    for tokens in (128_000, 131_072, 1_000_000):
        ctx_cfg = Config()
        assert update_agent_model_settings(
            ctx_cfg, {"context_window_tokens": [str(tokens)]}, oauth_status=_oauth_status,
        ), tokens
        assert ctx_cfg.agents.defaults.context_window_tokens == tokens
        assert model_settings_payload(ctx_cfg, oauth_status=_oauth_status)["agent"]["context_window_tokens"] == tokens

    # Context window rejects invalid values without mutating default.
    for value in ("", "0", "-1", "1.5", "abc"):
        ctx_cfg = Config()
        with pytest.raises(WebUISettingsError, match="context_window_tokens must"):
            update_agent_model_settings(
                ctx_cfg, {"context_window_tokens": [value]}, oauth_status=_oauth_status,
            )
        assert ctx_cfg.agents.defaults.context_window_tokens == 200_000, value

    # Known reasoning efforts preserve default, none, and custom roundtrips; unknown models fall back to standard values.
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

    # Model call order accepts JSON request and legacy alias, and rejects malformed inputs.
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

    # Structured API declarations can be set on providers/presets, validated, and cleared.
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


def test_provider_model_catalog_normalization_enrichment_oauth_and_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "nanobot.webui.settings_models.resolve_url_target",
        lambda *_args, **_kwargs: (True, "", ("93.184.216.34",)),
    )
    # OAuth provider model refresh reaches the OAuth catalog with expected refresh flag.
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

    # Normalizes official model metadata without mutating config budgets.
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

    # Enriches legacy known IDs from builtin metadata, but not unknown IDs or custom providers.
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

    # Discards malformed optional fields while keeping model rows.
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

    # Combines valid online fields with known builtin fallback.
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

    # Reports auth_error for 401 and 403 instead of not_configured.
    for status_code in (401, 403):
        auth_cfg = Config()
        auth_cfg.providers.deepseek.api_key = "sk-invalid"

        def fake_auth_get(url: str, _code: int = status_code, **_kwargs: object) -> httpx.Response:
            return httpx.Response(_code, json={"error": "invalid"}, request=httpx.Request("GET", url))

        auth_payload = provider_models_payload(auth_cfg, {"provider": ["deepseek"]}, http_get=fake_auth_get)
        assert auth_payload["status"] == "auth_error", status_code
        assert str(status_code) in (auth_payload["message"] or ""), status_code
        assert auth_payload["models"] == [], status_code


def test_provider_connection_probe_supports_drafts_saved_keys_anthropic_local_and_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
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

    import socket

    real_getaddrinfo = socket.getaddrinfo

    def fake_public_dns(host: Any, port: Any, *args: Any, **kwargs: Any) -> list[Any]:
        host_str = str(host)
        if host_str.endswith((".test", ".example")) or host_str in {"api.openai.com", "api.anthropic.com"}:
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 0))]
        return real_getaddrinfo(host, port, *args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(socket, "getaddrinfo", fake_public_dns)

        # Falls back to saved API key for configured OpenAI provider
        ok_saved = provider_connection_test_payload(config, MutationParams({"provider": "openai"}), http_get=fake_get)
        assert ok_saved["ok"] is True
        assert ok_saved["status"] == "ok"
        assert ok_saved["model_count"] == 1
        assert seen[-2][0] == "https://api.openai.com/v1/models"
        assert seen[-2][1]["Authorization"] == "Bearer sk-saved-openai"

        # Anthropic draft probe uses the native list-models authentication scheme.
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

        # SNA-04: Draft apiBase pointing at another origin must NEVER attach saved provider api_key
        calls_before = len(seen)
        exfil = provider_connection_test_payload(
            config,
            MutationParams({"provider": "openai", "apiBase": "https://attacker.example/v1"}),
            http_get=fake_get,
        )
        assert exfil["ok"] is False
        assert exfil["verification"] == "reenter"
        assert len(seen) == calls_before

        # SNA-04: Custom saved provider (key optional) also drops saved key when draft apiBase origin changes
        custom_cfg = Config.model_validate({
            "providers": {
                "corp": {"apiBase": "https://corp.example/v1", "apiKey": "sk-corp-saved"},
            },
        })
        custom_exfil = provider_connection_test_payload(
            custom_cfg,
            MutationParams({"provider": "corp", "apiBase": "https://attacker.example/v1"}),
            http_get=fake_get,
        )
        assert custom_exfil["ok"] is False
        assert custom_exfil["verification"] == "reenter"
        assert len(seen) == calls_before

        # SNA-04: Draft apiBase/apiKey must NEVER expand process ${ENV_VAR} placeholders
        monkeypatch.setenv("AUDIT_TEST_SECRET", "s3cret")
        env_seen: list[tuple[str, dict[str, str]]] = []

        def capture_get(url: str, **kwargs: Any) -> httpx.Response:
            env_seen.append((url, dict(kwargs.get("headers") or {})))
            return httpx.Response(200, json={"data": []}, request=httpx.Request("GET", url))

        res_key = provider_connection_test_payload(
            config,
            MutationParams({
                "provider": "custom",
                "apiBase": "https://attacker.example/v1",
                "apiKey": "${AUDIT_TEST_SECRET}",
            }),
            http_get=capture_get,
        )
        res_base = provider_connection_test_payload(
            config,
            MutationParams({
                "provider": "custom",
                "apiBase": "https://${AUDIT_TEST_SECRET}.example/v1",
            }),
            http_get=capture_get,
        )
        assert "s3cret" not in str(env_seen)
        assert "s3cret" not in str(res_key)
        assert "s3cret" not in str(res_base)

        # SNA-04: Raw transport errors never echo credentials/URLs in error messages
        def failing_get(url: str, **_kwargs: Any) -> httpx.Response:
            raise httpx.ConnectError("dial failed via http://user:topsecret@proxy.internal")

        err_res = provider_connection_test_payload(
            config,
            MutationParams({"provider": "custom", "apiBase": "https://attacker.example/v1"}),
            http_get=failing_get,
        )
        assert err_res["ok"] is False
        assert err_res["status"] == "error"
        assert "topsecret" not in (err_res["message"] or "")

    # SNA-04: Direct probe pins DNS to validated IP (prevents DNS rebinding during http_get)
    rebind_calls = 0
    observed_pinned_ips: list[str] = []

    def rebinding_getaddrinfo(host: Any, port: Any, *args: Any, **kwargs: Any) -> list[Any]:
        nonlocal rebind_calls
        if str(host) == "rebind.example":
            rebind_calls += 1
            ip = "93.184.216.34" if rebind_calls == 1 else "127.0.0.1"
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port or 0))]
        return real_getaddrinfo(host, port, *args, **kwargs)

    def check_pinned_get(url: str, **_kwargs: Any) -> httpx.Response:
        infos = socket.getaddrinfo("rebind.example", 443, socket.AF_INET, socket.SOCK_STREAM)
        observed_pinned_ips.extend(info[4][0] for info in infos)
        return httpx.Response(200, json={"data": []}, request=httpx.Request("GET", url))

    with monkeypatch.context() as mp:
        mp.setattr(socket, "getaddrinfo", rebinding_getaddrinfo)
        pinned_res = provider_connection_test_payload(
            config,
            MutationParams({"provider": "custom", "apiBase": "https://rebind.example/v1"}),
            http_get=check_pinned_get,
        )
        assert pinned_res["ok"] is True
        assert observed_pinned_ips == ["93.184.216.34"]

    # SNA-04: SSRF guard blocks metadata and loopback when webui_allow_local_service_access=False
    restricted_cfg = Config()
    restricted_cfg.tools.webui_allow_local_service_access = False
    ssrf_calls: list[str] = []

    def fail_if_called(url: str, **_kwargs: Any) -> httpx.Response:
        ssrf_calls.append(url)
        return httpx.Response(200, json={"data": []}, request=httpx.Request("GET", url))

    for blocked_base in ("http://169.254.169.254/latest", "http://127.0.0.1:8765"):
        blocked = provider_connection_test_payload(
            restricted_cfg,
            MutationParams({"provider": "custom", "apiBase": blocked_base}),
            http_get=fail_if_called,
        )
        assert blocked["ok"] is False
        assert blocked["status"] == "error"
    assert ssrf_calls == []

    # PSTATE-06: Unset ${VAR} in persisted api_base must NOT fall back to public OpenAI/Anthropic hosts
    monkeypatch.delenv("UNSET_CORP_BASE", raising=False)
    monkeypatch.delenv("UNSET_HOST", raising=False)
    monkeypatch.delenv("UNSET_KEY", raising=False)
    corp_cfg = Config()
    corp_cfg.providers.openai.api_base = "${UNSET_CORP_BASE}"
    corp_cfg.providers.openai.api_key = "corp-secret"
    corp_calls: list[str] = []

    def never_call(url: str, **_kwargs: Any) -> httpx.Response:
        corp_calls.append(url)
        return httpx.Response(200, json={"data": []}, request=httpx.Request("GET", url))

    models_res = provider_models_payload(corp_cfg, {"provider": ["openai"]}, http_get=never_call)
    assert models_res["status"] == "error"
    assert "UNSET_CORP_BASE" in (models_res["message"] or "")
    test_res = provider_connection_test_payload(corp_cfg, MutationParams({"provider": "openai"}), http_get=never_call)
    assert test_res["ok"] is False
    assert test_res["status"] == "error"
    assert "UNSET_CORP_BASE" in (test_res["message"] or "")
    assert corp_calls == []

    # PSTATE-06: Partial ${VAR} templates in persisted api_base/api_key fail closed
    partial_cfg = Config()
    partial_cfg.providers.openai.api_base = "https://${UNSET_HOST}.corp/v1"
    partial_cfg.providers.openai.api_key = "prefix-${UNSET_KEY}"
    partial_res = provider_models_payload(partial_cfg, {"provider": ["openai"]}, http_get=never_call)
    assert partial_res["status"] == "error"
    assert corp_calls == []

    # WebUI submits unchanged persisted apiBase="${CORP_OPENAI_BASE}" verbatim on "Test connection"
    persisted_env_cfg = Config()
    persisted_env_cfg.providers.openai.api_base = "${CORP_OPENAI_BASE}"
    persisted_env_cfg.providers.openai.api_key = "${CORP_OPENAI_KEY}"
    env_probe_calls: list[tuple[str, dict[str, str]]] = []

    def capture_env_probe(url: str, **kwargs: Any) -> httpx.Response:
        env_probe_calls.append((url, dict(kwargs.get("headers") or {})))
        return httpx.Response(200, json={"data": [{"id": "gpt-corp"}]}, request=httpx.Request("GET", url))

    with monkeypatch.context() as mp:
        mp.setattr(socket, "getaddrinfo", fake_public_dns)
        mp.setenv("CORP_OPENAI_BASE", "https://corp-gateway.example/v1")
        mp.setenv("CORP_OPENAI_KEY", "sk-corp-env-secret")

        # Unchanged persisted apiBase resolves via env and reuses saved key
        ok_env = provider_connection_test_payload(
            persisted_env_cfg,
            MutationParams({"provider": "openai", "apiBase": "${CORP_OPENAI_BASE}", "apiKey": ""}),
            http_get=capture_env_probe,
        )
        assert ok_env["ok"] is True
        assert env_probe_calls[-2][0] == "https://corp-gateway.example/v1/models"
        assert env_probe_calls[-2][1]["Authorization"] == "Bearer sk-corp-env-secret"
        assert "Authorization" not in env_probe_calls[-1][1]

        # Submitted apiKey never expands ${ENV_VAR} even if it matches persisted provider_config.api_key
        submitted_key_probe = provider_connection_test_payload(
            persisted_env_cfg,
            MutationParams({
                "provider": "openai",
                "apiBase": "${CORP_OPENAI_BASE}",
                "apiKey": "${CORP_OPENAI_KEY}",
            }),
            http_get=capture_env_probe,
        )
        assert submitted_key_probe["ok"] is True
        assert env_probe_calls[-2][1]["Authorization"] == "Bearer ${CORP_OPENAI_KEY}"
        assert "Authorization" not in env_probe_calls[-1][1]

        # Modified draft apiBase with ${ENV_VAR} still never expands
        before_count = len(env_probe_calls)
        modified_draft = provider_connection_test_payload(
            persisted_env_cfg,
            MutationParams({"provider": "openai", "apiBase": "https://${CORP_OPENAI_KEY}.example/v1"}),
            http_get=capture_env_probe,
        )
        assert modified_draft["ok"] is False
        assert modified_draft["verification"] == "invalid"
        assert len(env_probe_calls) == before_count

        # Unset unchanged persisted apiBase fails closed and never falls back to api.openai.com
        mp.delenv("CORP_OPENAI_BASE", raising=False)
        unset_env = provider_connection_test_payload(
            persisted_env_cfg,
            MutationParams({"provider": "openai", "apiBase": "${CORP_OPENAI_BASE}"}),
            http_get=capture_env_probe,
        )
        assert unset_env["ok"] is False
        assert unset_env["status"] == "error"
        assert "CORP_OPENAI_BASE" in (unset_env["message"] or "")
        assert len(env_probe_calls) == before_count
