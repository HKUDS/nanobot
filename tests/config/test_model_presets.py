import json
import os
import subprocess
import sys
import textwrap
import warnings

import pytest

from nanobot.agent.model_presets import load_model_preset_catalog
from nanobot.config.errors import ConfigLoadError
from nanobot.config.schema import Config


def test_resolve_preset_defaults_legacy_and_named() -> None:
    # Default config resolves to agents.defaults.
    default_config = Config()
    resolved_default = default_config.resolve_preset()
    assert resolved_default.model == default_config.agents.defaults.model
    assert resolved_default.provider == default_config.agents.defaults.provider
    assert resolved_default.max_tokens == default_config.agents.defaults.max_tokens
    assert resolved_default.context_window_tokens == default_config.agents.defaults.context_window_tokens
    assert resolved_default.temperature == default_config.agents.defaults.temperature
    assert resolved_default.reasoning_effort == default_config.agents.defaults.reasoning_effort

    # Legacy defaults config without presets still resolves.
    legacy = Config.model_validate({
        "agents": {
            "defaults": {
                "model": "openai/gpt-4.1",
                "provider": "openai",
                "maxTokens": 4096,
                "contextWindowTokens": 128_000,
                "temperature": 0.2,
                "reasoningEffort": "low",
            }
        }
    })
    resolved_legacy = legacy.resolve_preset()
    assert legacy.agents.defaults.model_preset is None
    assert legacy.model_presets == {}
    assert resolved_legacy.model == "openai/gpt-4.1"
    assert resolved_legacy.provider == "openai"
    assert resolved_legacy.max_tokens == 4096
    assert resolved_legacy.context_window_tokens == 128_000
    assert resolved_legacy.temperature == 0.2
    assert resolved_legacy.reasoning_effort == "low"
    assert resolved_legacy.description == ""

    # Active named preset resolves all preset fields.
    active = Config.model_validate({
        "model_presets": {
            "fast": {
                "model": "openai/gpt-4.1",
                "provider": "openai",
                "maxTokens": 4096,
                "contextWindowTokens": 32_768,
                "temperature": 0.5,
                "reasoningEffort": "low",
            }
        },
        "agents": {"defaults": {"modelPreset": "fast"}},
    })
    resolved_active = active.resolve_preset()
    assert resolved_active.model == "openai/gpt-4.1"
    assert resolved_active.provider == "openai"
    assert resolved_active.max_tokens == 4096
    assert resolved_active.context_window_tokens == 32_768
    assert resolved_active.temperature == 0.5
    assert resolved_active.reasoning_effort == "low"

    # "default" always targets agents.defaults even when a named preset is active,
    # and explicit named targeting does not require activating that preset.
    multi = Config.model_validate({
        "agents": {
            "defaults": {
                "model": "openai/gpt-4.1",
                "provider": "openai",
                "modelPreset": "fast",
            }
        },
        "modelPresets": {
            "fast": {"model": "openai/gpt-4.1-mini", "provider": "openai"},
            "deep": {"model": "anthropic/claude-opus-4-5", "provider": "anthropic"},
        },
    })
    assert multi.resolve_preset().model == "openai/gpt-4.1-mini"
    assert multi.resolve_preset("default").model == "openai/gpt-4.1"
    resolved_deep = multi.resolve_preset("deep")
    assert resolved_deep.model == "anthropic/claude-opus-4-5"
    assert resolved_deep.provider == "anthropic"

    # Explicit "default" modelPreset name is accepted.
    explicit_default = Config.model_validate({
        "agents": {
            "defaults": {
                "model": "openai/gpt-4.1",
                "modelPreset": "default",
            }
        }
    })
    assert explicit_default.resolve_preset().model == "openai/gpt-4.1"


def test_model_presets_serialization_and_validation() -> None:
    # CamelCase root key is accepted on input and emitted on alias serialization.
    camel = Config.model_validate({
        "modelPresets": {
            "fast": {"model": "openai/gpt-4.1", "provider": "openai"},
        },
    })
    assert camel.model_presets["fast"].model == "openai/gpt-4.1"
    assert camel.model_presets["fast"].provider == "openai"

    snake = Config.model_validate({
        "model_presets": {
            "fast": {
                "model": "openai/gpt-4.1",
                "provider": "openai",
                "description": "Everyday coding and tests",
            },
        },
    })
    dumped = snake.model_dump(mode="json", by_alias=True)
    assert "modelPresets" in dumped
    assert "model_presets" not in dumped
    assert dumped["modelPresets"]["fast"]["model"] == "openai/gpt-4.1"
    assert dumped["modelPresets"]["fast"]["description"] == "Everyday coding and tests"

    # Earlier-release preset names remain loadable.
    for model_presets in (
        {"Default": {"model": "openai/gpt-4.1"}},
        {
            "Fast": {"model": "openai/gpt-4.1-mini"},
            "fast": {"model": "openai/gpt-4.1"},
        },
        {" fast ": {"model": "openai/gpt-4.1"}},
    ):
        loaded = Config.model_validate({"modelPresets": model_presets})
        assert list(loaded.model_presets) == list(model_presets)

    # Dream model preset validation (accept known, reject unknown).
    dream_cfg = Config.model_validate({
        "modelPresets": {
            "dream": {"model": "anthropic/claude-haiku-4-5", "provider": "anthropic"},
        },
        "agents": {"defaults": {"dream": {"modelOverride": "dream"}}},
    })
    assert dream_cfg.agents.defaults.dream.model_override == "dream"

    with pytest.raises(ValueError, match="Dream model preset 'unknown' not found"):
        Config.model_validate({
            "agents": {"defaults": {"dream": {"modelOverride": "unknown"}}},
        })

    # Reject unknown active preset, reserved 'default' preset key, and unknown resolve target.
    with pytest.raises(ValueError, match="model_preset 'unknown' not found in model_presets"):
        Config.model_validate({"agents": {"defaults": {"modelPreset": "unknown"}}})

    with pytest.raises(ValueError, match="model_preset name 'default' is reserved"):
        Config.model_validate({"modelPresets": {"default": {"model": "custom-model"}}})

    with pytest.raises(KeyError, match="model_preset 'missing' not found"):
        Config().resolve_preset("missing")


def test_model_preset_catalog_and_timezone_validation(tmp_path, monkeypatch) -> None:
    # Missing env var in catalog config reports the explicit config path.
    name = "NANOBOT_TEST_CATALOG_MISSING_KEY"
    monkeypatch.delenv(name, raising=False)
    config_path = tmp_path / "custom.json"
    config_path.write_text(
        json.dumps({"providers": {"openrouter": {"apiKey": f"${{{name}}}"}}}),
        encoding="utf-8",
    )
    with pytest.raises(ConfigLoadError) as exc_info:
        load_model_preset_catalog(config_path)
    assert exc_info.value.path == config_path

    # Unknown IANA timezone is rejected.
    with pytest.raises(ValueError, match="unknown timezone"):
        Config.model_validate({"agents": {"defaults": {"timezone": "Not/AZone"}}})

    # Packaged tzdata works even when system TZPATH is empty.
    script = textwrap.dedent(
        """\
        from zoneinfo import TZPATH

        from nanobot.config.schema import Config

        assert not TZPATH
        for name in ("UTC", "Asia/Shanghai"):
            config = Config.model_validate({"agents": {"defaults": {"timezone": name}}})
            serialized = config.model_dump(mode="json", by_alias=True)
            restored = Config.model_validate(serialized)
            assert restored.agents.defaults.timezone == name
        """
    )
    result = subprocess.run(
        [sys.executable, "-c", script],
        env=os.environ | {"PYTHONTZPATH": ""},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_provider_api_legacy_compat_and_authoritative_config(tmp_path) -> None:
    from nanobot.config.loader import load_config, save_config

    path = tmp_path / "config.json"
    path.write_text(
        json.dumps({
            "providers": {
                "openai": {"apiType": "auto", "apiKey": "fixture"},
                "custom": {"apiType": "auto", "apiBase": "https://example.test/v1"},
            }
        }),
        encoding="utf-8",
    )
    config = load_config(path)
    assert config.providers.openai.api is None
    assert config.providers.custom.api is None
    save_config(config, path)
    assert load_config(path).providers.custom.api_base == "https://example.test/v1"

    for api in (None, {"supportedApis": ["chat_completions"]}):
        validated = Config.model_validate({
            "providers": {"openai": {"apiType": "responses", "api": api}},
        })
        resolved = validated.providers.openai.api
        assert (resolved.to_capabilities().preferred_api if resolved else None) == (
            "chat_completions" if api else None
        ), f"failed for api={api!r}"


def test_dynamic_custom_provider_routing_and_alias_rejection() -> None:
    # Built-in provider aliases cannot be shadowed by dynamic custom providers.
    for provider_name in ("openai-codex", "github-copilot", "lm-studio"):
        with pytest.raises(ValueError, match="conflicts with built-in provider"):
            Config.model_validate({
                "providers": {provider_name: {"apiBase": "https://example.test/v1"}}
            })

    # Fallback uses model_extra without emitting Pydantic warnings.
    fallback_cfg = Config.model_validate({
        "agents": {"defaults": {"model": "unmatched-model"}},
        "providers": {"my-company-api": {"apiBase": "https://example.test/v1"}},
    })
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        assert fallback_cfg.get_provider_name() == "my-company-api"

    # Prefix matches camelCase custom provider key.
    camel_cfg = Config.model_validate({
        "agents": {"defaults": {"provider": "auto", "model": "companyProxy/gpt-4o-mini"}},
        "providers": {
            "otherProxy": {"apiBase": "https://other.example.test/v1"},
            "companyProxy": {"apiBase": "https://company.example.test/v1"},
        },
    })
    assert camel_cfg.get_provider_name() == "companyProxy"
    assert camel_cfg.get_api_base() == "https://company.example.test/v1"

    # Prefix match does not fall through to another provider when apiBase is missing.
    no_base_cfg = Config.model_validate({
        "agents": {"defaults": {"provider": "auto", "model": "companyProxy/gpt-4o-mini"}},
        "providers": {
            "otherProxy": {"apiBase": "https://other.example.test/v1"},
            "companyProxy": {"apiKey": "sk-company"},
        },
    })
    assert no_base_cfg.get_provider_name() == "companyProxy"
    assert no_base_cfg.get_api_base() is None


def test_match_provider_preset_routing_and_exclusions() -> None:
    # Active model preset drives provider matching for model and forced provider.
    for provider_name, model in (
        ("openai", "openai/gpt-4.1"),
        ("anthropic", "anthropic/claude-opus-4-5"),
    ):
        config = Config.model_validate({
            "providers": {provider_name: {"apiKey": "sk-test"}},
            "model_presets": {"fast": {"model": model, "provider": provider_name}},
            "agents": {"defaults": {"modelPreset": "fast"}},
        })
        assert config.get_provider_name() == provider_name, f"failed for {provider_name}/{model}"

    # Forced novita provider routes model-API models to Novita base URL.
    novita = Config.model_validate({
        "providers": {"novita": {"apiKey": "sk-test"}},
        "agents": {"defaults": {"model": "deepseek-v4-pro", "provider": "novita"}},
    })
    assert novita.get_provider_name() == "novita"
    assert novita.get_api_base() == "https://api.novita.ai/openai"

    # Transcription-only provider is never selected as a chat fallback.
    transcription_only = Config.model_validate({
        "providers": {"assemblyai": {"apiKey": "aai-test"}},
        "agents": {"defaults": {"model": "assemblyai/universal-3-pro"}},
    })
    assert transcription_only.get_provider_name() is None


def test_image_capability_round_trip_for_defaults_named_and_inline_presets() -> None:
    for supports_images in (False, True):
        config = Config.model_validate({
            "agents": {
                "defaults": {
                    "supportsImages": supports_images,
                    "fallbackModels": [
                        "vision",
                        {"model": "inline", "provider": "custom", "supportsImages": supports_images},
                    ],
                }
            },
            "modelPresets": {"vision": {"model": "vision", "supportsImages": supports_images}},
        })
        restored = Config.model_validate(config.model_dump(mode="json", by_alias=True))
        assert restored.resolve_default_preset().supports_images is supports_images
        assert restored.resolve_preset("vision").supports_images is supports_images
        inline = restored.agents.defaults.fallback_models[1]
        assert not isinstance(inline, str)
        assert inline.supports_images is supports_images
        assert Config().resolve_preset().supports_images is True
