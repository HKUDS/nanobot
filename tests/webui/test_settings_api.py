from __future__ import annotations

import builtins
import json
import time
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import httpx
import pytest

from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config, InlineFallbackConfig, ModelAPIConfig, ModelPresetConfig
from nanobot.llm_usage import get_llm_usage_store
from nanobot.llm_usage.models import LLMCallRecord
from nanobot.providers.base import LLMUsage
from nanobot.providers.oauth_model_catalog import OAuthModelCatalogSnapshot
from nanobot.providers.registry import ProviderModelSpec, find_by_name
from nanobot.providers.routing import resolve_provider_route
from nanobot.session.manager import SessionManager
from nanobot.session.model_selection import SessionModelPreset
from nanobot.webui.settings_api import (
    WebUISettingsError,
    _oauth_provider_status,
    complete_oauth_provider,
    create_model_configuration,
    create_provider_settings,
    delete_model_configuration,
    login_oauth_provider,
    logout_oauth_provider,
    migrate_model_configurations,
    provider_connection_test_payload,
    provider_models_payload,
    settings_payload,
    settings_usage_payload,
    update_agent_settings,
    update_model_call_order,
    update_model_configuration,
    update_network_safety_settings,
    update_provider_settings,
    update_transcription_settings,
    update_web_search_settings,
)
from nanobot.webui.settings_models import model_catalog_kind
from nanobot.webui.settings_services import WebUIOAuthFlowRegistry
from nanobot.webui.settings_system import docs_version

DYNAMIC_PROVIDER_NAME = "my-company-api"
DYNAMIC_PROVIDER_API_BASE = "https://example.test/v1"


@pytest.fixture(autouse=True)
def isolate_settings_config(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Settings tests must never fall through to a user's default config."""
    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")


@pytest.fixture
def oauth_flows() -> WebUIOAuthFlowRegistry:
    return WebUIOAuthFlowRegistry()


def _use_config(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    config: Config | None = None,
) -> Path:
    case_dir = tmp_path / name
    case_dir.mkdir(parents=True, exist_ok=True)
    config_path = case_dir / "config.json"
    save_config(config if config is not None else Config(), config_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)
    return config_path


def _dynamic_provider_config(
    *,
    api_base: str = DYNAMIC_PROVIDER_API_BASE,
    defaults: bool = False,
) -> Config:
    raw_config: dict[str, object] = {
        "providers": {
            DYNAMIC_PROVIDER_NAME: {
                "apiBase": api_base,
            }
        }
    }
    if defaults:
        raw_config["agents"] = {
            "defaults": {
                "provider": DYNAMIC_PROVIDER_NAME,
                "model": "gpt-4o-mini",
            }
        }
    return Config.model_validate(raw_config)


def test_settings_payload_docs_capabilities_catalog_kinds_and_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # docs_version handles released vs dev/editable strings
    assert docs_version("0.2.3") == "0.2.3"
    assert docs_version("0.2.3.post1") == "0.2.3.post1"
    assert docs_version("0.2.3.dev0") == "latest"
    assert docs_version("0.2.3+editable") == "latest"

    # model_catalog_kind uses provider spec metadata
    assert model_catalog_kind(find_by_name("skywork")) == "official"
    assert model_catalog_kind(find_by_name("anthropic")) == "official"
    assert model_catalog_kind(find_by_name("openrouter")) == "catalog"
    assert model_catalog_kind(find_by_name("orcarouter")) == "catalog"
    assert model_catalog_kind(find_by_name("openai_codex")) == "hybrid"
    assert model_catalog_kind(find_by_name("xai_grok")) == "hybrid"
    assert model_catalog_kind(find_by_name("github_copilot")) == "hybrid"

    # Versioned docs, langfuse observability, and modelscope image model
    with monkeypatch.context() as mp:
        _use_config(tmp_path, mp, "docs_and_caps")
        mp.setattr("nanobot.webui.settings_api.__version__", "0.2.3")
        mp.setenv("LANGFUSE_SECRET_KEY", "secret")
        mp.setenv("LANGFUSE_PUBLIC_KEY", "public")

        payload = settings_payload()
        assert payload["docs"] == {
            "version": "0.2.3",
            "base_url": "https://nanobot.wiki/docs/0.2.3",
            "chat_apps_url": "https://nanobot.wiki/docs/0.2.3/getting-started/chat-apps",
            "latest_url": "https://nanobot.wiki/docs/latest",
        }
        assert payload["observability"]["provider"] == "langfuse"
        assert payload["observability"]["configured"] is True
        img_providers = {row["name"]: row for row in payload["image_generation"]["providers"]}
        assert img_providers["modelscope"]["models"] == ["Qwen/Qwen-Image-2512"]
        assert img_providers["modelscope"]["default_model"] == "Qwen/Qwen-Image-2512"

    # Preset resolution failure propagates
    with monkeypatch.context() as mp:
        config = Config()
        mp.setattr("nanobot.webui.settings_api.load_config", lambda: config)
        mp.setattr(
            Config,
            "resolve_preset",
            lambda _self: (_ for _ in ()).throw(RuntimeError("invalid preset")),
        )
        with pytest.raises(RuntimeError, match="invalid preset"):
            settings_payload()


def test_settings_payload_advanced_flags_and_kimi_reasoning_efforts(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Kimi K3 models only offer supported reasoning effort values
    for i, model in enumerate(["kimi-k3", "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"]):
        with monkeypatch.context() as mp:
            config = Config()
            config.agents.defaults.model = model
            config.agents.defaults.provider = "moonshot"
            config.providers.moonshot.api_key = "moonshot-test-key"
            _use_config(tmp_path, mp, f"kimi_{i}", config)

            payload = settings_payload()
            preset = next(row for row in payload["model_presets"] if row["name"] == "default")
            assert preset["model"] == model
            assert preset["reasoning_effort_values"] == ["", "low", "high", "max"]

    # Network safety fields
    with monkeypatch.context() as mp:
        config = Config()
        config.tools.webui_allow_local_service_access = False
        config.tools.ssrf_whitelist = ["100.64.0.0/10"]
        _use_config(tmp_path, mp, "network_safety", config)
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: tmp_path / "webui_safety")

        payload = settings_payload()
        assert payload["advanced"]["webui_allow_local_service_access"] is False
        assert payload["advanced"]["allow_local_preview_access"] is False
        assert payload["advanced"]["webui_default_access_mode"] == "default"
        assert payload["advanced"]["private_service_protection_enabled"] is True
        assert payload["advanced"]["ssrf_whitelist_count"] == 1

    # Exec path flags
    with monkeypatch.context() as mp:
        config = Config()
        config.tools.exec.path_prepend = "/venv/bin"
        config.tools.exec.path_append = "/usr/sbin"
        _use_config(tmp_path, mp, "exec_paths", config)
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: tmp_path / "webui_exec")

        payload = settings_payload()
        assert payload["advanced"]["exec_path_prepend_set"] is True
        assert payload["advanced"]["exec_path_append_set"] is True


def test_settings_payload_exposes_builtin_oauth_and_azure_providers(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Eden AI and OrcaRouter provider metadata
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.edenai.api_key = "eden-test-key"
        config.providers.orcarouter.api_key = "sk-orca-test"
        _use_config(tmp_path, mp, "builtin_catalogs", config)

        payload = settings_payload()
        providers = {row["name"]: row for row in payload["providers"]}
        edenai = providers["edenai"]
        assert edenai["label"] == "Eden AI"
        assert edenai["configured"] is True
        assert edenai["default_api_base"] == "https://api.edenai.run/v3"
        assert edenai["model_catalog"] == "catalog"
        assert edenai["model_selectable"] is True

        orcarouter = providers["orcarouter"]
        assert orcarouter["label"] == "OrcaRouter"
        assert orcarouter["configured"] is True
        assert orcarouter["default_api_base"] == "https://api.orcarouter.ai/v1"
        assert orcarouter["model_catalog"] == "catalog"
        assert orcarouter["model_selectable"] is True

    # OAuth provider status
    with monkeypatch.context() as mp:
        _use_config(tmp_path, mp, "oauth_status")

        def fake_oauth_status(spec):
            if spec.name == "openai_codex":
                return {
                    "configured": True,
                    "account": "acct-test",
                    "expires_at": 123,
                    "login_supported": True,
                }
            return {
                "configured": False,
                "account": None,
                "expires_at": None,
                "login_supported": True,
            }

        mp.setattr("nanobot.webui.settings_api._oauth_provider_status", fake_oauth_status)
        providers = {row["name"]: row for row in settings_payload()["providers"]}
        assert providers["openai_codex"]["auth_type"] == "oauth"
        assert providers["openai_codex"]["configured"] is True
        assert providers["openai_codex"]["oauth_account"] == "acct-test"

    # Azure OpenAI: API key + base, AAD mode (base only), missing base
    azure_cases = [
        ("azure_key", "k", "https://r.openai.azure.com", True, "••••"),
        ("azure_aad", None, "https://r.openai.azure.com", True, None),
        ("azure_no_base", "k", None, False, "••••"),
    ]
    for case_name, api_key, api_base, expected_configured, expected_hint in azure_cases:
        with monkeypatch.context() as mp:
            config = Config()
            if api_key is not None:
                config.providers.azure_openai.api_key = api_key
            if api_base is not None:
                config.providers.azure_openai.api_base = api_base
            _use_config(tmp_path, mp, case_name, config)

            azure = next(row for row in settings_payload()["providers"] if row["name"] == "azure_openai")
            assert azure["configured"] is expected_configured, case_name
            if expected_configured:
                assert azure["api_key_required"] is False, case_name
                assert azure["auth_type"] == "api_key", case_name
                assert azure["api_base"] == api_base, case_name
                if expected_hint is None:
                    assert azure["api_key_hint"] is None, case_name


def test_provider_picker_distinguishes_inference_platforms_from_model_vendors(tmp_path) -> None:
    save_config(Config(), tmp_path / "config.json")
    rows = {row["name"]: row for row in settings_payload()["providers"]}

    for name in ("openrouter", "siliconflow", "volcengine", "dashscope", "qianfan",
                 "nvidia", "groq", "azure_openai", "bedrock"):
        assert rows[name]["is_inference_platform"], name
    for name in ("openai", "anthropic", "gemini", "deepseek", "minimax", "minimax_anthropic"):
        assert not rows[name]["is_inference_platform"], name


@pytest.mark.parametrize(("name", "protocol", "path", "backend"), [
    ("minimax_anthropic", "Anthropic", "anthropic", "anthropic"),
    ("minimax", "OpenAI", "v1", "openai_compat"),
])
def test_minimax_region_presets_save_to_the_selected_adapter(tmp_path, name, protocol, path, backend) -> None:
    config_path = tmp_path / "config.json"
    save_config(Config(), config_path)
    rows = {row["name"]: row for row in settings_payload()["providers"]}
    options = rows[name]["endpoint_presets"]
    assert options["family"] == "MiniMax"
    assert options["protocol"] == protocol
    assert options["recommended"] is (protocol == "Anthropic")
    regions = {choice["region"]: choice["api_base"] for choice in options["choices"]}
    assert regions == {
        "cn": f"https://api.minimax.cn/{path}",
        "global": f"https://api.minimax.io/{path}",
    }

    for region, api_base in regions.items():
        update_provider_settings({"provider": [name], "apiKey": ["test-key"], "apiBase": [api_base]})
        config = load_config(config_path)
        preset = ModelPresetConfig(model="MiniMax-M4", provider=name)
        assert resolve_provider_route(config, preset=preset).backend == backend
        assert config.get_api_base(preset=preset) == api_base, region
        other = "minimax" if name == "minimax_anthropic" else "minimax_anthropic"
        assert not getattr(config.providers, other).api_key


@pytest.mark.parametrize(("provider", "region", "plan", "base"), [
    ("moonshot", "cn", "", "https://api.moonshot.cn/v1"),
    ("moonshot", "global", "", "https://api.moonshot.ai/v1"),
    ("kimi_coding", "global", "", "https://api.kimi.ai/coding"),
    ("zhipu", "cn", "Coding Plan", "https://open.bigmodel.cn/api/coding/paas/v4"),
    ("zhipu", "global", "", "https://api.z.ai/api/paas/v4"),
    ("zhipu", "global", "Coding Plan", "https://api.z.ai/api/coding/paas/v4"),
    ("stepfun", "cn", "Step Plan", "https://api.stepfun.com/step_plan/v1"),
    ("stepfun", "global", "Step Plan", "https://api.stepfun.ai/step_plan/v1"),
    ("xiaomi_mimo", "cn", "Token Plan", "https://token-plan-cn.xiaomimimo.com/v1"),
    ("xiaomi_mimo", "eu", "Token Plan", "https://token-plan-ams.xiaomimimo.com/v1"),
    ("dashscope", "sg", "", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"),
    ("dashscope", "hk", "", "https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1"),
    ("dashscope", "beijing", "Coding Plan", "https://coding.dashscope.aliyuncs.com/v1"),
    ("siliconflow", "global", "", "https://api.siliconflow.com/v1"),
    ("qianfan", "", "Coding Plan", "https://qianfan.baidubce.com/v2/coding"),
    ("volcengine_coding_plan", "", "Agent Plan", "https://ark.cn-beijing.volces.com/api/plan/v3"),
    ("byteplus_coding_plan", "", "Agent Plan", "https://ark.ap-southeast.bytepluses.com/api/plan/v3"),
    ("mistral", "us", "", "https://api.us.mistral.ai/v1"),
    ("assemblyai", "eu", "", "https://api.eu.assemblyai.com/v2"),
])
def test_provider_endpoint_choices_match_saved_connection(tmp_path, provider, region, plan, base):
    path = tmp_path / "config.json"
    save_config(Config(), path)
    row = next(row for row in settings_payload()["providers"] if row["name"] == provider)
    choices = row["endpoint_presets"]["choices"]
    assert row["default_api_base"] in {choice["api_base"] for choice in choices}
    assert [c["api_base"] for c in choices if (c["region"], c["plan"]) == (region, plan)] == [base]
    update_provider_settings({"provider": [provider], "apiKey": ["test-key"], "apiBase": [base]})
    config = load_config(path)
    assert getattr(config.providers, provider).api_base == base
    if row["model_selectable"]:
        preset = ModelPresetConfig(provider=provider, model="example")
        assert config.get_api_base(preset=preset) == base
        assert resolve_provider_route(config, preset=preset).backend == (
            "anthropic" if provider == "kimi_coding" else "openai_compat"
        )


def test_endpoint_families_keep_their_own_provider_ids(tmp_path):
    save_config(Config(), tmp_path / "config.json")
    payload = settings_payload()
    rows = {row["name"]: row for row in payload["providers"]}
    assert rows["ovms"]["label"] == "OpenVINO"
    for family, names, plans in (
        ("OpenCode", ["opencode", "opencode_go"], ["Zen", "Go"]),
        ("BytePlus", ["byteplus", "byteplus_coding_plan"], ["", "Coding Plan", "Agent Plan"]),
        ("VolcEngine", ["volcengine", "volcengine_coding_plan"], ["", "Coding Plan", "Agent Plan"]),
    ):
        presets = [rows[name]["endpoint_presets"] for name in names]
        assert all(p["family"] == family and "protocol" not in p for p in presets)
        assert [c["plan"] for p in presets for c in p["choices"]] == plans
        for name, endpoint in zip(names, presets, strict=True):
            assert endpoint["choices"][0]["api_base"] == rows[name]["default_api_base"]


def test_settings_payload_exposes_dynamic_custom_and_opencode_providers(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Dynamic custom provider configured as default + auto preset resolution
    with monkeypatch.context() as mp:
        config = _dynamic_provider_config(defaults=True)
        config.model_presets["fast"] = ModelPresetConfig(
            provider="auto",
            model=f"{DYNAMIC_PROVIDER_NAME}/gpt-4",
        )
        _use_config(tmp_path, mp, "dynamic_configured", config)

        payload = settings_payload()
        providers = {row["name"]: row for row in payload["providers"]}
        assert payload["agent"]["provider"] == DYNAMIC_PROVIDER_NAME
        assert payload["agent"]["resolved_provider"] == DYNAMIC_PROVIDER_NAME
        assert providers[DYNAMIC_PROVIDER_NAME]["configured"] is True
        assert providers[DYNAMIC_PROVIDER_NAME]["api_key_required"] is False
        assert providers[DYNAMIC_PROVIDER_NAME]["api_base"] == DYNAMIC_PROVIDER_API_BASE
        presets = {row["name"]: row for row in payload["model_presets"]}
        assert presets["fast"]["provider"] == "auto"
        assert presets["fast"]["resolved_provider"] == DYNAMIC_PROVIDER_NAME

    # Dynamic custom provider without apiBase is unconfigured
    with monkeypatch.context() as mp:
        config = Config.model_validate(
            {"providers": {DYNAMIC_PROVIDER_NAME: {"apiKey": "sk-test"}}}
        )
        _use_config(tmp_path, mp, "dynamic_no_base", config)

        providers = {row["name"]: row for row in settings_payload()["providers"]}
        assert providers[DYNAMIC_PROVIDER_NAME]["configured"] is False
        assert providers[DYNAMIC_PROVIDER_NAME]["api_key_hint"] == "••••"
        assert providers[DYNAMIC_PROVIDER_NAME]["api_base"] is None

    # OpenCode compatibility alias grouping (default vs configured legacy opencode_zen)
    with monkeypatch.context() as mp:
        _use_config(tmp_path, mp, "opencode_default")
        opencode_rows = [
            row for row in settings_payload()["providers"] if row["label"].startswith("OpenCode")
        ]
        assert [(row["name"], row["label"]) for row in opencode_rows] == [
            ("opencode", "OpenCode Zen"),
            ("opencode_go", "OpenCode Go"),
        ]

    with monkeypatch.context() as mp:
        config = Config.model_validate(
            {
                "providers": {"opencodeZen": {"apiKey": "legacy-key"}},
                "agents": {
                    "defaults": {
                        "provider": "opencode_zen",
                        "model": "opencode/deepseek-v4-pro",
                    }
                },
            }
        )
        _use_config(tmp_path, mp, "opencode_legacy", config)
        zen_rows = [row for row in settings_payload()["providers"] if row["label"] == "OpenCode Zen"]
        assert len(zen_rows) == 1
        assert zen_rows[0]["name"] == "opencode_zen"
        assert zen_rows[0]["configured"] is True


def test_legacy_shengsuanyun_keeps_custom_route_and_settings(tmp_path: Path) -> None:
    cases = [
        ("https://legacy-private.test/v1", None),
        ("https://router.shengsuanyun.com/api/v1", "legacy-test-key"),
    ]
    for i, (api_base, api_key) in enumerate(cases):
        case_dir = tmp_path / f"shengsuanyun_{i}"
        case_dir.mkdir()
        config_path = case_dir / "legacy.json"
        config_path.write_text(
            json.dumps(
                {
                    "agents": {"defaults": {"model": "shengsuanyun/example-model"}},
                    "providers": {
                        "openrouter": {"apiKey": "must-not-route-here"},
                        "shengsuanyun": {
                            "apiBase": api_base,
                            "apiKey": api_key,
                            "api": {"supportedApis": ["chat_completions"]},
                        },
                    },
                }
            ),
            encoding="utf-8",
        )

        initial = settings_payload(config_path=config_path)
        assert initial["agent"]["resolved_provider"] == "shengsuanyun"
        initial_row = next(row for row in initial["providers"] if row["name"] == "shengsuanyun")
        assert initial_row["is_custom"] and initial_row["provider_api_configurable"]

        update_provider_settings(
            {"provider": ["shengsuanyun"], "display_name": ["My private router"]},
            config_path=config_path,
        )
        saved = load_config(config_path)
        route = resolve_provider_route(saved, preset=saved.resolve_preset())
        assert route.provider_name == "shengsuanyun"
        assert saved.get_api_base() == api_base
        assert route.model_api is not None and route.model_api.preferred_api == "chat_completions"
        assert route.spec is not None and route.spec.request_model_name(route.model) == "example-model"
        row = next(
            row
            for row in settings_payload(config_path=config_path)["providers"]
            if row["name"] == "shengsuanyun"
        )
        assert row["label"] == "My private router"


@pytest.mark.parametrize("provider, model", [
    ("openai", "openai/gpt-4o-mini"),
    ("anthropic", "claude-sonnet-4-5"),
])
def test_first_preset_becomes_primary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, provider: str, model: str,
) -> None:
    config = Config()
    config.agents.defaults.bot_name = "Desk"
    getattr(config.providers, provider).api_key = "sk-test"
    path = _use_config(tmp_path, monkeypatch, "first_append", config)
    assert settings_payload()["model_configuration_migratable"] is False
    result = create_model_configuration(
        {"name": ["Writer"], "provider": [provider], "model": [model], "append_to_order": ["true"]},
        config_path=path,
    )
    assert result["model_call_order"] == ["Writer"]
    saved = load_config(path)
    assert saved.agents.defaults.model_preset == "Writer"
    assert saved.agents.defaults.fallback_models == []


def test_create_model_configuration_naming_and_append_semantics(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Atomic append without querying usage
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.openai.api_key = "sk-test"
        config.model_presets["primary"] = ModelPresetConfig(model="openai/gpt-4o", provider="openai")
        config.agents.defaults.model_preset = "primary"
        config_path = _use_config(tmp_path, mp, "atomic_append", config)
        mp.setattr(
            "nanobot.webui.settings_system.llm_usage_payload",
            lambda **_kwargs: pytest.fail("model save must not query usage"),
        )
        query = {
            "name": ["Writer"],
            "provider": ["openai"],
            "model": ["openai/gpt-4o-mini"],
            "append_to_order": ["true"],
            "include_usage": ["false"],
        }
        result = create_model_configuration(query, config_path=config_path)
        assert result["model_call_order"] == ["primary", "Writer"]
        assert "usage" not in result
        assert load_config(config_path).agents.defaults.fallback_models == ["Writer"]
        updated = update_model_configuration(
            {"name": ["Writer"], "temperature": ["0.5"], "include_usage": ["false"]},
            config_path=config_path,
        )
        assert updated["model_call_order"] == ["primary", "Writer"]
        assert "usage" not in updated

    # Create-and-append does not persist when legacy order needs migration
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.openai.api_key = "sk-test"
        config.agents.defaults.model = "openai/gpt-4o"
        config.agents.defaults.provider = "openai"
        config_path = _use_config(tmp_path, mp, "legacy_append_reject", config)
        before = config_path.read_bytes()
        with pytest.raises(WebUISettingsError) as migration:
            create_model_configuration(
                {
                    "name": ["Writer"],
                    "provider": ["openai"],
                    "model": ["openai/gpt-4o-mini"],
                    "append_to_order": ["true"],
                },
                config_path=config_path,
            )
        assert migration.value.status == 409
        assert str(migration.value) == "convert the existing model configuration to presets first"
        assert config_path.read_bytes() == before

    # Creating a preset when legacy default is configured leaves call order unchanged + duplicate 409
    with monkeypatch.context() as mp:
        config = Config()
        config.agents.defaults.model = "openai/gpt-4o"
        config.agents.defaults.provider = "openai"
        config.providers.openai.api_key = "sk-test"
        config_path = _use_config(tmp_path, mp, "preserve_legacy_order", config)

        payload = create_model_configuration(
            {
                "name": ["Fast writing"],
                "provider": ["openai"],
                "model": ["openai/gpt-4.1-mini"],
            }
        )
        assert payload["agent"]["model_preset"] == "default"
        assert payload["agent"]["model"] == "openai/gpt-4o"
        assert payload["created_model_preset"] == "Fast writing"
        rows = {row["name"]: row for row in payload["model_presets"]}
        assert "Fast writing" in rows
        saved = load_config(config_path)
        assert saved.agents.defaults.model_preset is None
        assert saved.model_presets["Fast writing"].model == "openai/gpt-4.1-mini"
        assert saved.model_presets["Fast writing"].provider == "openai"

        with pytest.raises(WebUISettingsError) as duplicate:
            create_model_configuration(
                {
                    "name": ["Fast writing"],
                    "provider": ["openai"],
                    "model": ["openai/gpt-4.1-mini"],
                }
            )
        assert duplicate.value.status == 409
        assert str(duplicate.value) == "configuration already exists"

    # First configuration replaces unused schema default
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.openai.api_key = "sk-test"
        config_path = _use_config(tmp_path, mp, "replace_schema_default", config)
        payload = create_model_configuration(
            {
                "name": ["openai"],
                "provider": ["openai"],
                "model": ["openai/gpt-4.1"],
            }
        )
        assert payload["model_call_order"] == ["openai"]
        assert payload["model_call_order_editable"] is True
        assert payload["agent"]["model_preset"] == "openai"
        saved = load_config(config_path)
        assert saved.agents.defaults.model_preset == "openai"
        assert saved.agents.defaults.fallback_models == []
        assert saved.model_presets["openai"].model == "openai/gpt-4.1"

    # Canonical name preservation + case-insensitive duplicate 409
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.openai.api_key = "sk-test"
        config_path = _use_config(tmp_path, mp, "canonical_name", config)
        payload = create_model_configuration(
            {
                "name": ["Fast Writing"],
                "provider": ["openai"],
                "model": ["openai/gpt-4.1-mini"],
            }
        )
        assert payload["created_model_preset"] == "Fast Writing"
        rows = {row["name"]: row for row in payload["model_presets"]}
        assert "Fast Writing" in rows
        assert "Fast Writing" in load_config(config_path).model_presets

        with pytest.raises(WebUISettingsError) as duplicate:
            create_model_configuration(
                {
                    "name": ["fast writing"],
                    "provider": ["openai"],
                    "model": ["openai/gpt-4.1-mini"],
                }
            )
        assert duplicate.value.status == 409


def test_create_model_configuration_provider_validation_and_auth_modes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Dynamic custom provider accepted with apiBase
    with monkeypatch.context() as mp:
        config_path = _use_config(tmp_path, mp, "dynamic_ok", _dynamic_provider_config())
        payload = create_model_configuration(
            {
                "name": ["Tenant model"],
                "provider": [DYNAMIC_PROVIDER_NAME],
                "model": ["gpt-4o-mini"],
            }
        )
        assert payload["agent"]["model_preset"] == "Tenant model"
        assert payload["created_model_preset"] == "Tenant model"
        saved = load_config(config_path)
        assert saved.model_presets["Tenant model"].provider == DYNAMIC_PROVIDER_NAME
        assert saved.model_presets["Tenant model"].model == "gpt-4o-mini"

    # Dynamic custom provider rejected without apiBase
    with monkeypatch.context() as mp:
        config = Config.model_validate(
            {"providers": {DYNAMIC_PROVIDER_NAME: {"apiKey": "sk-test"}}}
        )
        _use_config(tmp_path, mp, "dynamic_no_base", config)
        with pytest.raises(WebUISettingsError, match="provider is not configured"):
            create_model_configuration(
                {
                    "name": ["Tenant model"],
                    "provider": [DYNAMIC_PROVIDER_NAME],
                    "model": ["gpt-4o-mini"],
                }
            )

    # Unconfigured builtin / Azure without base rejected
    for case_id, name, provider_name, model in [
        ("unconfigured_provider", "Deep", "openai", "openai/gpt-4.1"),
        ("azure_openai_without_base", "Azure", "azure_openai", "my-deployment"),
    ]:
        with monkeypatch.context() as mp:
            _use_config(tmp_path, mp, case_id)
            with pytest.raises(WebUISettingsError, match="provider is not configured"):
                create_model_configuration(
                    {"name": [name], "provider": [provider_name], "model": [model]}
                )

    # Transcription-only provider rejected
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.assemblyai.api_key = "aai-test"
        _use_config(tmp_path, mp, "transcription_only", config)
        with pytest.raises(WebUISettingsError, match="does not support chat models"):
            create_model_configuration(
                {
                    "name": ["Voice only"],
                    "provider": ["assemblyai"],
                    "model": ["universal-3-pro"],
                }
            )

    # Configured OAuth provider accepted
    with monkeypatch.context() as mp:
        config_path = _use_config(tmp_path, mp, "oauth_ok")
        mp.setattr(
            "nanobot.webui.settings_api._oauth_provider_status",
            lambda spec: {
                "configured": spec.name == "openai_codex",
                "account": "acct-test",
                "expires_at": 123,
                "login_supported": True,
            },
        )
        payload = create_model_configuration(
            {
                "name": ["Codex"],
                "provider": ["openai_codex"],
                "model": ["openai-codex/gpt-5.6-sol"],
            }
        )
        assert payload["agent"]["model_preset"] == "Codex"
        assert payload["created_model_preset"] == "Codex"
        assert load_config(config_path).model_presets["Codex"].provider == "openai_codex"

    # Azure OpenAI AAD mode (apiBase only) accepted
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.azure_openai.api_base = "https://r.openai.azure.com"
        config_path = _use_config(tmp_path, mp, "azure_aad_ok", config)
        payload = create_model_configuration(
            {
                "name": ["Azure AAD"],
                "provider": ["azure_openai"],
                "model": ["my-deployment"],
            }
        )
        assert payload["agent"]["model_preset"] == "Azure AAD"
        assert payload["created_model_preset"] == "Azure AAD"
        saved = load_config(config_path)
        assert saved.model_presets["Azure AAD"].provider == "azure_openai"
        assert saved.model_presets["Azure AAD"].model == "my-deployment"


def test_update_and_delete_model_configuration_lifecycle(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Edit named preset without selecting it + reject editing "default"
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.openai.api_key = "sk-test"
        config.model_presets["codex"] = ModelPresetConfig(
            provider="openai",
            model="openai/gpt-4.1",
        )
        config_path = _use_config(tmp_path, mp, "edit_without_select", config)
        mp.setattr(
            "nanobot.webui.settings_api._oauth_provider_status",
            lambda spec: {
                "configured": spec.name == "openai_codex",
                "account": "acct-test",
                "expires_at": 123,
                "login_supported": True,
            },
        )
        payload = update_model_configuration(
            {
                "name": ["codex"],
                "label": ["Codex"],
                "provider": ["openai_codex"],
                "model": ["openai-codex/gpt-5.5"],
            }
        )
        assert payload["agent"]["model_preset"] == "default"
        assert payload["agent"]["model"] == "anthropic/claude-opus-4-5"
        saved = load_config(config_path)
        assert saved.agents.defaults.model_preset is None
        assert saved.model_presets["codex"].provider == "openai_codex"
        assert saved.model_presets["codex"].model == "openai-codex/gpt-5.5"

        # Custom context window preserved on named preset
        cw_payload = update_model_configuration(
            {"name": ["codex"], "context_window_tokens": ["128000"]}
        )
        rows = {row["name"]: row for row in cw_payload["model_presets"]}
        assert rows["codex"]["context_window_tokens"] == 128000
        assert load_config(config_path).model_presets["codex"].context_window_tokens == 128000

        # Editing reserved "default" preset rejected
        with pytest.raises(WebUISettingsError, match="model configuration is required"):
            update_model_configuration({"name": ["default"], "model": ["openai/gpt-4.1"]})

    # Rename preset and propagate across config references and sessions
    with monkeypatch.context() as mp:
        config = Config()
        config.model_presets = {
            "openai": ModelPresetConfig(model="openai/gpt-4.1"),
            "backup": ModelPresetConfig(model="anthropic/claude-sonnet-4"),
        }
        defaults = config.agents.defaults
        defaults.model_preset = "openai"
        defaults.fallback_models = ["backup", "openai"]
        defaults.dream.model_override = "openai"
        config_path = _use_config(tmp_path, mp, "rename_refs", config)

        session_manager = SessionManager(
            tmp_path / "rename_refs" / "workspace",
            sessions_root=tmp_path / "rename_refs" / "sessions",
        )
        session = session_manager.get_or_create("websocket:selected")
        session.metadata.update(SessionModelPreset("openai").metadata_update())
        session_manager.save(session)

        payload = update_model_configuration(
            {"name": ["openai"], "new_name": ["Codex"]},
            rename_model_preset=session_manager.rename_model_preset,
        )
        assert payload["agent"]["model_preset"] == "Codex"
        assert payload["model_call_order"] == ["Codex", "backup", "Codex"]
        assert [row["name"] for row in payload["model_presets"]] == [
            "default",
            "Codex",
            "backup",
        ]
        saved = load_config(config_path)
        assert list(saved.model_presets) == ["Codex", "backup"]
        assert saved.agents.defaults.model_preset == "Codex"
        assert saved.agents.defaults.fallback_models == ["backup", "Codex"]
        assert saved.agents.defaults.dream.model_override == "Codex"
        persisted = SessionManager(
            tmp_path / "rename_refs" / "workspace",
            sessions_root=tmp_path / "rename_refs" / "sessions",
        ).get_or_create("websocket:selected")
        assert SessionModelPreset.from_metadata(persisted.metadata) == SessionModelPreset("Codex")

    # Reject duplicate rename (case-insensitive)
    with monkeypatch.context() as mp:
        config = Config()
        config.model_presets = {
            "openai": ModelPresetConfig(model="openai/gpt-4.1"),
            "Codex": ModelPresetConfig(model="openai/gpt-5.5"),
        }
        config_path = _use_config(tmp_path, mp, "dup_rename", config)
        with pytest.raises(WebUISettingsError) as duplicate:
            update_model_configuration({"name": ["openai"], "new_name": ["codex"]})
        assert duplicate.value.status == 409
        assert str(duplicate.value) == "configuration already exists"
        assert set(load_config(config_path).model_presets) == {"openai", "Codex"}

    # Roll back session renames when config save fails
    with monkeypatch.context() as mp:
        config = Config(model_presets={"openai": ModelPresetConfig(model="openai/gpt-4.1")})
        config_path = _use_config(tmp_path, mp, "rename_rollback", config)
        calls: list[tuple[str, str]] = []

        def fail_save(_config: Config, _path) -> None:
            raise OSError("disk full")

        mp.setattr("nanobot.webui.settings_api._save_settings_config", fail_save)
        with pytest.raises(OSError, match="disk full"):
            update_model_configuration(
                {"name": ["openai"], "new_name": ["Codex"]},
                config_path=config_path,
                rename_model_preset=lambda old, new: calls.append((old, new)) or 1,
            )
        assert calls == [("openai", "Codex"), ("Codex", "openai")]
        assert list(load_config(config_path).model_presets) == ["openai"]

    # Delete protects primary and removes fallback references
    with monkeypatch.context() as mp:
        config = Config()
        config.model_presets = {
            "primary": ModelPresetConfig(model="openai/gpt-4.1"),
            "spare": ModelPresetConfig(model="openai/gpt-4.1-mini"),
        }
        config.agents.defaults.model_preset = "primary"
        config.agents.defaults.fallback_models = ["spare", "primary", "spare"]
        config_path = _use_config(tmp_path, mp, "delete_preset", config)

        with pytest.raises(WebUISettingsError) as referenced:
            delete_model_configuration({"name": ["primary"]})
        assert referenced.value.status == 409

        payload = delete_model_configuration({"name": ["spare"]})
        assert {row["name"] for row in payload["model_presets"]} == {"default", "primary"}
        assert "spare" not in load_config(config_path).model_presets
        assert load_config(config_path).agents.defaults.fallback_models == ["primary"]


def test_model_call_order_and_legacy_migration(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Named call order exposed & reorderable
    with monkeypatch.context() as mp:
        config = Config()
        config.model_presets = {
            "primary": ModelPresetConfig(model="openai/gpt-4.1", provider="openai"),
            "backup": ModelPresetConfig(model="anthropic/claude-sonnet-4", provider="anthropic"),
        }
        config.agents.defaults.model_preset = "primary"
        config.agents.defaults.fallback_models = ["backup", "backup"]
        config_path = _use_config(tmp_path, mp, "named_order", config)

        initial = settings_payload()
        assert initial["model_call_order"] == ["primary", "backup", "backup"]
        assert initial["model_call_order_editable"] is True

        payload = update_model_call_order({"order": [json.dumps(["backup", "primary"])]})
        assert payload["model_call_order"] == ["backup", "primary"]
        saved = load_config(config_path)
        assert saved.agents.defaults.model_preset == "backup"
        assert saved.agents.defaults.fallback_models == ["primary"]

    # Activating an existing named preset when only schema default was present
    with monkeypatch.context() as mp:
        config = Config()
        config.model_presets["backup"] = ModelPresetConfig(model="openai/gpt-4.1-mini")
        config_path = _use_config(tmp_path, mp, "activate_named", config)

        payload = update_model_call_order({"order": [json.dumps(["backup"])]})
        assert payload["model_call_order"] == ["backup"]
        assert payload["model_call_order_editable"] is True
        assert load_config(config_path).agents.defaults.model_preset == "backup"

    # Real legacy configuration is preserved (409) when attempting call-order edit
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.openai.api_key = "sk-test"
        config.agents.defaults.model = "openai/gpt-4o"
        config.agents.defaults.provider = "openai"
        config.model_presets["backup"] = ModelPresetConfig(
            model="openai/gpt-4.1-mini",
            provider="openai",
        )
        config_path = _use_config(tmp_path, mp, "preserve_legacy", config)

        with pytest.raises(WebUISettingsError) as error:
            update_model_call_order({"order": [json.dumps(["backup"])]})
        assert error.value.status == 409
        saved = load_config(config_path)
        assert saved.agents.defaults.model_preset is None
        assert saved.agents.defaults.model == "openai/gpt-4o"

    # A custom generation setting is a real choice, even with the built-in model.
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.anthropic.api_key = "sk-test"
        config.agents.defaults.temperature = 0.6
        _use_config(tmp_path, mp, "custom_temperature", config)
        assert settings_payload()["model_configuration_migratable"] is True

    # Schema default is not exposed or materialized as legacy configuration
    with monkeypatch.context() as mp:
        config_path = _use_config(tmp_path, mp, "schema_default")
        payload = settings_payload()
        assert payload["model_configuration_migratable"] is False
        assert payload["model_call_order_editable"] is False
        with pytest.raises(WebUISettingsError) as error:
            migrate_model_configurations()
        assert error.value.status == 409
        saved = load_config(config_path)
        assert saved.agents.defaults.model_preset is None
        assert saved.model_presets == {}

    # Migrate legacy chain (including supports_images, max_tokens, temperature, idempotence)
    with monkeypatch.context() as mp:
        config = Config()
        config.agents.defaults.model = "openai/gpt-4o"
        config.agents.defaults.provider = "openai"
        config.agents.defaults.max_tokens = 4096
        config.agents.defaults.temperature = 0.25
        config.agents.defaults.supports_images = False
        config.agents.defaults.fallback_models = [
            InlineFallbackConfig(model="anthropic/claude-sonnet-4", provider="anthropic")
        ]
        config_path = _use_config(tmp_path, mp, "migrate_chain", config)

        legacy_payload = settings_payload()
        assert legacy_payload["model_call_order"] == []
        assert legacy_payload["model_call_order_editable"] is False
        assert legacy_payload["model_configuration_migratable"] is True

        payload = migrate_model_configurations()
        assert payload["model_call_order_editable"] is True
        assert payload["model_call_order"] == ["gpt-4o", "claude-sonnet-4"]
        saved = load_config(config_path)
        assert saved.agents.defaults.model_preset == "gpt-4o"
        assert saved.agents.defaults.fallback_models == ["claude-sonnet-4"]
        assert saved.model_presets["gpt-4o"].temperature == 0.25
        assert saved.model_presets["gpt-4o"].supports_images is False
        assert saved.model_presets["claude-sonnet-4"].supports_images is True
        assert saved.model_presets["claude-sonnet-4"].max_tokens == 4096
        assert saved.model_presets["claude-sonnet-4"].temperature == 0.25

        repeated = migrate_model_configurations()
        assert repeated["model_call_order"] == ["gpt-4o", "claude-sonnet-4"]
        assert set(load_config(config_path).model_presets) == {"gpt-4o", "claude-sonnet-4"}

    # Legacy migration preserves primary and fallback model APIs
    with monkeypatch.context() as mp:
        config = Config.model_validate(
            {"providers": {"tenant": {"apiBase": "https://tenant.test/v1"}}}
        )
        defaults = config.agents.defaults
        defaults.model = "tenant/reasoning"
        defaults.provider = "tenant"
        defaults.api = ModelAPIConfig(supported_apis=("responses",))
        defaults.fallback_models = [
            InlineFallbackConfig(
                provider="tenant",
                model="tenant/chat",
                api=ModelAPIConfig(supported_apis=("chat_completions",)),
            )
        ]
        config_path = _use_config(tmp_path, mp, "migrate_apis", config)
        migrate_model_configurations()
        saved = load_config(config_path)
        assert saved.model_presets["reasoning"].api == defaults.api
        assert saved.model_presets["chat"].api == defaults.fallback_models[0].api


def test_model_preset_options_fast_mode_and_image_capability(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Advanced options round-trip
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.openai.api_key = "sk-test"
        _use_config(tmp_path, mp, "advanced_opts", config)

        created = create_model_configuration(
            {
                "name": ["Reasoning"],
                "provider": ["openai"],
                "model": ["openai/o3"],
                "max_tokens": ["16384"],
                "context_window_tokens": ["262144"],
                "temperature": ["0.4"],
                "reasoning_effort": ["high"],
            }
        )
        row = next(row for row in created["model_presets"] if row["name"] == "Reasoning")
        assert row["max_tokens"] == 16384
        assert row["context_window_tokens"] == 262144
        assert row["temperature"] == 0.4
        assert row["reasoning_effort"] == "high"

        updated = update_model_configuration(
            {
                "name": ["Reasoning"],
                "max_tokens": ["8192"],
                "temperature": ["0"],
                "reasoning_effort": [""],
            }
        )
        row = next(row for row in updated["model_presets"] if row["name"] == "Reasoning")
        assert row["max_tokens"] == 8192
        assert row["temperature"] == 0
        assert row["reasoning_effort"] is None

    # Codex fast_mode overrides and restores connection default
    with monkeypatch.context() as mp:
        config = Config.model_validate(
            {
                "modelPresets": {
                    "codex": {"provider": "openai_codex", "model": "openai-codex/gpt-6.2-sol"}
                },
                "providers": {"openaiCodex": {"extraBody": {"service_tier": "priority"}}},
            }
        )
        config_path = _use_config(tmp_path, mp, "fast_mode", config)
        for value, saved_val, effective in (
            ("false", False, False),
            ("true", True, True),
            ("ultrafast", "ultrafast", "ultrafast"),
            ("", None, True),
        ):
            payload = update_model_configuration({"name": ["codex"], "codex_fast_mode": [value]})
            preset = next(row for row in payload["model_presets"] if row["name"] == "codex")
            assert preset["codex_fast_mode"] == saved_val
            assert preset["model_options"]["codex_fast_mode"] == {
                "default": effective,
                "ultrafast_supported": True,
            }
            current = load_config(config_path)
            assert current.model_presets["codex"].codex_fast_mode == saved_val
            assert current.providers.openai_codex.extra_body == {"service_tier": "priority"}

    # Image capability (both snake_case and camelCase fields) + image_fallback_configured
    for field in ("supports_images", "supportsImages"):
        with monkeypatch.context() as mp:
            config = Config()
            config.providers.openai.api_key = "sk-test"
            config_path = _use_config(tmp_path, mp, f"images_{field}", config)

            created = create_model_configuration(
                {"name": ["Text"], "provider": ["openai"], "model": ["gpt-4.1"], field: ["false"]}
            )
            assert next(r for r in created["model_presets"] if r["name"] == "Text")["supports_images"] is False
            update_model_call_order({"order": [json.dumps(["Text"])]})
            assert settings_payload()["agent"]["supports_images"] is False
            update_model_configuration({"name": ["Text"], "temperature": ["0.3"]})
            assert load_config(config_path).model_presets["Text"].supports_images is False
            updated = update_model_configuration({"name": ["Text"], field: ["true"]})
            assert next(r for r in updated["model_presets"] if r["name"] == "Text")["supports_images"] is True
            assert json.loads(config_path.read_text(encoding="utf-8"))["modelPresets"]["Text"]["supportsImages"] is True
            defaulted = create_model_configuration(
                {"name": ["Default vision"], "provider": ["openai"], "model": ["gpt-4.1"]}
            )
            assert next(r for r in defaulted["model_presets"] if r["name"] == "Default vision")["supports_images"] is True
            assert defaulted["image_fallback_configured"] is False
            order = update_model_call_order({"order": [json.dumps(["Text", "Default vision"])]})
            assert order["image_fallback_configured"] is True


def test_model_preset_api_round_trip_and_validation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Custom preset API round-trip, reset, and model-change clear
    for protocol in ("responses", "anthropic_messages"):
        with monkeypatch.context() as mp:
            config = Config.model_validate(
                {"providers": {"tenant": {"apiBase": "https://tenant.test/v1"}}}
            )
            config_path = _use_config(tmp_path, mp, f"preset_api_{protocol}", config)
            api = {"supported_apis": [protocol], "preferred_api": protocol}
            created = create_model_configuration(
                {
                    "name": ["reasoning"],
                    "provider": ["tenant"],
                    "model": ["gpt-6-luna"],
                    "api": [json.dumps(api)],
                }
            )
            row = next(r for r in created["model_presets"] if r["name"] == "reasoning")
            assert row["api"] == api
            providers = {r["name"]: r for r in created["providers"]}
            assert providers["tenant"]["request_apis"] == [
                "chat_completions",
                "responses",
                "anthropic_messages",
            ]
            assert providers["openai_codex"]["request_apis"] == ["responses"]
            assert providers["anthropic"]["request_apis"] == ["anthropic_messages"]
            assert providers["bedrock"]["request_apis"] == ["bedrock_converse"]
            saved = load_config(config_path)
            assert saved.model_presets["reasoning"].api.to_capabilities().preferred_api == protocol
            assert json.loads(config_path.read_text(encoding="utf-8"))["modelPresets"]["reasoning"]["api"] == {
                "supportedApis": [protocol],
                "preferredApi": protocol,
            }

            update_model_call_order({"order": [json.dumps(["reasoning"])]})
            assert settings_payload()["agent"]["api"] == api
            update_model_configuration({"name": ["reasoning"], "temperature": ["0.3"]})
            assert settings_payload()["agent"]["api"] == api
            reset = update_model_configuration({"name": ["reasoning"], "api": [""]})
            assert next(r for r in reset["model_presets"] if r["name"] == "reasoning")["api"] is None
            assert load_config(config_path).model_presets["reasoning"].api is None
            update_model_configuration({"name": ["reasoning"], "api": [json.dumps(api)]})
            update_model_configuration({"name": ["reasoning"], "model": ["another-model"]})
            assert load_config(config_path).model_presets["reasoning"].api is None

    # Create preset rejects invalid API without saving
    invalid_cases = [
        ("openai", {"supportedApis": ["chat_completions"], "preferredApi": "responses"}, "api must declare"),
        ("anthropic", {"supportedApis": ["responses"]}, "does not support"),
        ("openai", {"supportedApis": ["anthropic_messages"]}, "does not support"),
        ("anthropic", {"supportedApis": ["anthropic_messages", "responses"]}, "api must declare"),
    ]
    for i, (provider, api, error) in enumerate(invalid_cases):
        with monkeypatch.context() as mp:
            config = Config()
            config.providers.openai.api_key = "fixture"
            config.providers.anthropic.api_key = "fixture"
            config_path = _use_config(tmp_path, mp, f"invalid_api_{i}", config)
            with pytest.raises(WebUISettingsError, match=error):
                create_model_configuration(
                    {
                        "name": ["test"],
                        "provider": [provider],
                        "model": ["test-model"],
                        "api": [json.dumps(api)],
                    }
                )
            assert load_config(config_path).model_presets == {}

    # Fixed responses provider rejects chat without saving, accepts responses
    with monkeypatch.context() as mp:
        config = Config.model_validate(
            {"modelPresets": {"codex": {"provider": "openai_codex", "model": "gpt-6-astra"}}}
        )
        config_path = _use_config(tmp_path, mp, "fixed_responses", config)
        with pytest.raises(WebUISettingsError, match="OpenAI Codex.*does not support chat_completions"):
            update_model_configuration(
                {"name": ["codex"], "api": [json.dumps({"supportedApis": ["chat_completions"]})]}
            )
        assert load_config(config_path).model_presets["codex"].api is None
        update_model_configuration(
            {"name": ["codex"], "api": [json.dumps({"supportedApis": ["responses"]})]}
        )
        assert load_config(config_path).model_presets["codex"].api.supported_apis == ("responses",)


def test_provider_settings_custom_advanced_and_secret_redaction(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Update existing dynamic custom provider
    with monkeypatch.context() as mp:
        config_path = _use_config(
            tmp_path, mp, "update_dynamic", _dynamic_provider_config(api_base="https://old.example/v1")
        )
        payload = update_provider_settings(
            {
                "provider": [DYNAMIC_PROVIDER_NAME],
                "apiBase": ["https://new.example/v1"],
                "apiKey": ["sk-test"],
            }
        )
        providers = {row["name"]: row for row in payload["providers"]}
        assert providers[DYNAMIC_PROVIDER_NAME]["api_base"] == "https://new.example/v1"
        assert providers[DYNAMIC_PROVIDER_NAME]["api_key_hint"] == "••••"
        dynamic_provider = load_config(config_path).providers.model_extra[DYNAMIC_PROVIDER_NAME]
        assert dynamic_provider.api_base == "https://new.example/v1"
        assert dynamic_provider.api_key == "sk-test"

    # Create custom provider with advanced options
    with monkeypatch.context() as mp:
        config = Config.model_validate({"network": {"proxy": "http://127.0.0.1:7890"}})
        config_path = _use_config(tmp_path, mp, "create_custom", config)
        payload = create_provider_settings(
            {
                "name": ["Company Gateway"],
                "apiBase": ["https://gateway.example/v1"],
                "apiKey": ["sk-company"],
                "use_proxy": ["true"],
                "extraHeaders": [json.dumps({"X-Tenant": "engineering"})],
                "extraBody": [json.dumps({"service_tier": "priority"})],
                "extraQuery": [json.dumps({"api-version": "2026-01-01"})],
                "thinkingStyle": ["enable_thinking"],
            }
        )
        provider_name = payload["created_provider"]
        row = next(p for p in payload["providers"] if p["name"] == provider_name)
        assert row["label"] == "Company Gateway"
        assert row["is_custom"] is True
        assert row["advanced_fields"] == [
            "extra_headers",
            "extra_body",
            "extra_query",
            "use_proxy",
            "thinking_style",
        ]
        assert row["extra_headers"] == {"X-Tenant": "engineering"}
        assert row["extra_body"] == {"service_tier": "priority"}
        assert row["extra_query"] == {"api-version": "2026-01-01"}

        saved = load_config(config_path).providers.model_extra[provider_name]
        assert saved.display_name == "Company Gateway"
        assert saved.api_key == "sk-company"
        assert saved.api_base == "https://gateway.example/v1"
        assert saved.use_proxy is True
        assert load_config(config_path).network.proxy == "http://127.0.0.1:7890"
        assert saved.extra_headers == {"X-Tenant": "engineering"}
        assert saved.extra_body == {"service_tier": "priority"}
        assert saved.extra_query == {"api-version": "2026-01-01"}
        assert saved.thinking_style == "enable_thinking"

    # Redact and preserve structured secrets across edits
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.openai.api_key = "sk-openai"
        config.providers.openai.extra_headers = {
            "Authorization": "Bearer header-secret",
            "X-Trace": "visible",
        }
        config.providers.openai.extra_body = {
            "access_token": "body-secret",
            "metadata": {"client_secret": "nested-secret", "label": "visible"},
        }
        config.providers.openai.extra_query = {
            "api_key": "query-secret",
            "api-version": "2026-01-01",
        }
        config_path = _use_config(tmp_path, mp, "redact_secrets", config)

        row = next(p for p in settings_payload()["providers"] if p["name"] == "openai")
        serialized_row = json.dumps(row, ensure_ascii=False)
        assert "header-secret" not in serialized_row
        assert "body-secret" not in serialized_row
        assert "nested-secret" not in serialized_row
        assert "query-secret" not in serialized_row
        assert row["extra_headers"]["X-Trace"] == "visible"
        assert row["extra_body"]["metadata"]["label"] == "visible"
        assert row["extra_query"]["api-version"] == "2026-01-01"

        row["extra_headers"]["X-Trace"] = "updated"
        row["extra_body"]["access_token"] = "replacement-secret"
        row["extra_body"]["metadata"]["label"] = "updated"
        row["extra_query"]["api-version"] = "2026-07-24"
        update_provider_settings(
            {
                "provider": ["openai"],
                "extraHeaders": [json.dumps(row["extra_headers"], ensure_ascii=False)],
                "extraBody": [json.dumps(row["extra_body"], ensure_ascii=False)],
                "extraQuery": [json.dumps(row["extra_query"], ensure_ascii=False)],
            }
        )
        saved_openai = load_config(config_path).providers.openai
        assert saved_openai.extra_headers == {
            "Authorization": "Bearer header-secret",
            "X-Trace": "updated",
        }
        assert saved_openai.extra_body == {
            "access_token": "replacement-secret",
            "metadata": {"client_secret": "nested-secret", "label": "updated"},
        }
        assert saved_openai.extra_query == {
            "api_key": "query-secret",
            "api-version": "2026-07-24",
        }


def test_provider_settings_builtin_advanced_and_oauth_rules(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # OpenAI & Bedrock provider-specific advanced options
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.openai.api_key = "sk-openai"
        config.network.proxy = "http://127.0.0.1:7890"
        config_path = _use_config(tmp_path, mp, "builtin_advanced", config)

        update_provider_settings(
            {
                "provider": ["openai"],
                "api": [json.dumps({"supportedApis": ["responses"]})],
                "use_proxy": ["true"],
                "extraHeaders": [json.dumps({"X-Trace": "enabled"})],
                "extraBody": [json.dumps({"service_tier": "priority"})],
                "extraQuery": [json.dumps({"trace": "true"})],
            }
        )
        update_provider_settings(
            {
                "provider": ["bedrock"],
                "region": ["us-west-2"],
                "profile": ["production"],
                "extraBody": [json.dumps({"guardrailIdentifier": "guardrail-1"})],
            }
        )
        saved = load_config(config_path)
        assert saved.providers.openai.api.to_capabilities().preferred_api == "responses"
        assert saved.providers.openai.use_proxy is True
        assert saved.network.proxy == "http://127.0.0.1:7890"
        assert saved.providers.openai.extra_headers == {"X-Trace": "enabled"}
        assert saved.providers.openai.extra_body == {"service_tier": "priority"}
        assert saved.providers.openai.extra_query == {"trace": "true"}
        assert saved.providers.bedrock.region == "us-west-2"
        assert saved.providers.bedrock.profile == "production"
        assert saved.providers.bedrock.extra_body == {"guardrailIdentifier": "guardrail-1"}

    # OAuth providers update/clear use_proxy & extraBody
    for provider_name, config_attr in (("openai_codex", "openai_codex"), ("xai_grok", "xai_grok")):
        with monkeypatch.context() as mp:
            config = Config()
            config.network.proxy = "http://127.0.0.1:7890"
            config_path = _use_config(tmp_path, mp, f"oauth_proxy_{provider_name}", config)
            mp.setattr(
                "nanobot.webui.settings_api._oauth_provider_status",
                lambda _spec: {
                    "configured": False,
                    "account": None,
                    "expires_at": None,
                    "login_supported": True,
                },
            )

            payload = update_provider_settings(
                {
                    "provider": [provider_name],
                    "use_proxy": ["true"],
                    "extraBody": [json.dumps({"tools": []})],
                }
            )
            providers = {row["name"]: row for row in payload["providers"]}
            assert providers[provider_name]["use_proxy"] is True
            assert getattr(load_config(config_path).providers, config_attr).use_proxy is True
            assert load_config(config_path).network.proxy == "http://127.0.0.1:7890"
            assert providers[provider_name]["extra_body"] == {"tools": []}
            assert getattr(load_config(config_path).providers, config_attr).extra_body == {"tools": []}

            cleared = update_provider_settings({"provider": [provider_name], "use_proxy": ["false"]})
            providers = {row["name"]: row for row in cleared["providers"]}
            assert providers[provider_name]["use_proxy"] is False
            assert getattr(load_config(config_path).providers, config_attr).use_proxy is False
            assert load_config(config_path).network.proxy == "http://127.0.0.1:7890"

    # OAuth credentials remain read-only
    with monkeypatch.context() as mp:
        _use_config(tmp_path, mp, "oauth_readonly")
        with pytest.raises(WebUISettingsError, match="only supports use_proxy and extra_body settings"):
            update_provider_settings({"provider": ["openai_codex"], "apiKey": ["not-allowed"]})


def test_custom_connection_api_policies_and_openai_reset(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Create, edit, enforce preset ceiling, preserve on apiBase edit, and clear with null
    for protocol in ("chat_completions", "responses", "anthropic_messages"):
        with monkeypatch.context() as mp:
            config_path = _use_config(tmp_path, mp, f"conn_api_{protocol}")
            api = {"supported_apis": [protocol], "preferred_api": protocol}
            payload = create_provider_settings(
                {
                    "name": ["Protocol Gateway"],
                    "apiBase": ["https://tenant.test/v1"],
                    "api": [json.dumps(api)],
                }
            )
            key = payload["created_provider"]
            row = next(r for r in payload["providers"] if r["name"] == key)
            assert row["api"] == api
            assert row["request_apis"] == [protocol]
            assert row["adapter_request_apis"] == [
                "chat_completions",
                "responses",
                "anthropic_messages",
            ]
            assert row["provider_api_configurable"] is True
            assert (
                load_config(config_path).providers.model_extra[key].api.to_capabilities().preferred_api
                == protocol
            )

            create_model_configuration(
                {
                    "name": ["supported"],
                    "provider": [key],
                    "model": ["served-model"],
                    "api": [json.dumps(api)],
                }
            )
            other = "responses" if protocol != "responses" else "anthropic_messages"
            before = config_path.read_bytes()
            with pytest.raises(WebUISettingsError, match="does not accept request APIs"):
                create_model_configuration(
                    {
                        "name": ["unsupported"],
                        "provider": [key],
                        "model": ["served-model"],
                        "api": [json.dumps({"supportedApis": [other]})],
                    }
                )
            with pytest.raises(WebUISettingsError, match="does not accept request APIs"):
                update_provider_settings(
                    {"provider": [key], "api": [json.dumps({"supportedApis": [other]})]}
                )
            assert config_path.read_bytes() == before

            expanded = {"supported_apis": [protocol, other], "preferred_api": other}
            update_provider_settings({"provider": [key], "api": [json.dumps(expanded)]})
            update_provider_settings({"provider": [key], "apiBase": ["https://changed.test/v1"]})
            assert load_config(config_path).providers.model_extra[key].api.model_dump(mode="json") == expanded
            update_provider_settings({"provider": [key], "api": ["null"]})
            assert load_config(config_path).providers.model_extra[key].api is None

    # Invalid connection API payloads are not saved
    invalid_apis = [
        {"supportedApis": []},
        {"supportedApis": ["responses"], "preferredApi": "anthropic_messages"},
        {"supportedApis": ["unknown"]},
    ]
    for i, api in enumerate(invalid_apis):
        with monkeypatch.context() as mp:
            config_path = _use_config(tmp_path, mp, f"invalid_conn_api_{i}")
            before = config_path.read_bytes()
            with pytest.raises(WebUISettingsError):
                create_provider_settings(
                    {
                        "name": ["Invalid"],
                        "apiBase": ["https://tenant.test/v1"],
                        "api": [json.dumps(api)],
                    }
                )
            assert config_path.read_bytes() == before

    # Cannot remove API currently used by legacy default or inline fallback
    for target in ("default", "inline_fallback"):
        with monkeypatch.context() as mp:
            config = Config.model_validate(
                {"providers": {"tenant": {"apiBase": "https://tenant.test/v1"}}}
            )
            api = ModelAPIConfig(supported_apis=("anthropic_messages",))
            if target == "default":
                config.agents.defaults.provider = "tenant"
                config.agents.defaults.model = "served-model"
                config.agents.defaults.api = api
            else:
                config.agents.defaults.fallback_models = [
                    InlineFallbackConfig(provider="tenant", model="served-model", api=api)
                ]
            config_path = _use_config(tmp_path, mp, f"in_use_api_{target}", config)
            before = config_path.read_bytes()
            with pytest.raises(WebUISettingsError, match="does not accept request APIs"):
                update_provider_settings(
                    {"provider": ["tenant"], "api": [json.dumps({"supportedApis": ["responses"]})]}
                )
            assert config_path.read_bytes() == before

    # OpenAI settings can return to auto (null)
    with monkeypatch.context() as mp:
        config = Config.model_validate(
            {
                "providers": {
                    "openai": {"apiKey": "fixture", "api": {"supportedApis": ["responses"]}}
                }
            }
        )
        config_path = _use_config(tmp_path, mp, "openai_auto", config)
        update_provider_settings({"provider": ["openai"], "api": ["null"]})
        assert load_config(config_path).providers.openai.api is None


def test_update_agent_settings_context_window_and_timezone(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for tokens in (200000, 128000):
        with monkeypatch.context() as mp:
            config_path = _use_config(tmp_path, mp, f"cw_{tokens}")
            payload = update_agent_settings({"context_window_tokens": [str(tokens)]})
            assert payload["agent"]["context_window_tokens"] == tokens
            assert load_config(config_path).agents.defaults.context_window_tokens == tokens

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.timezone.get_localzone_name", lambda: "Asia/Shanghai")
        config_path = _use_config(tmp_path, mp, "tz_manual")
        payload = update_agent_settings({"timezone": ["Asia/Shanghai"]})
        assert payload["requires_restart"] is False
        saved = load_config(config_path)
        assert saved.agents.defaults.timezone == "Asia/Shanghai"
        assert saved.agents.defaults.timezone_mode == "manual"


def test_web_search_settings_providers_and_credentials(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Keenable accepts missing key and clears previous provider key
    with monkeypatch.context() as mp:
        config = Config()
        config.tools.web.search.provider = "brave"
        config.tools.web.search.api_key = "brave-key"
        config_path = _use_config(tmp_path, mp, "keenable_no_key", config)

        payload = update_web_search_settings({"provider": ["keenable"]})
        saved = load_config(config_path)
        assert saved.tools.web.search.provider == "keenable"
        assert saved.tools.web.search.api_key == ""
        option = next(
            item for item in payload["web_search"]["providers"] if item["name"] == "keenable"
        )
        assert option["credential"] == "optional_api_key"

    # Keenable can explicitly clear its own optional API key
    with monkeypatch.context() as mp:
        config = Config()
        config.tools.web.search.provider = "keenable"
        config.tools.web.search.api_key = "keen-key"
        config_path = _use_config(tmp_path, mp, "keenable_clear", config)

        update_web_search_settings({"provider": ["keenable"], "api_key": [""]})
        saved = load_config(config_path)
        assert saved.tools.web.search.provider == "keenable"
        assert saved.tools.web.search.api_key == ""

    # DeepSeek accepts explicit API key
    with monkeypatch.context() as mp:
        config = Config()
        config.tools.web.search.provider = "duckduckgo"
        config_path = _use_config(tmp_path, mp, "deepseek_key", config)

        payload = update_web_search_settings(
            {"provider": ["deepseek"], "api_key": ["sk-deepseek-search"]}
        )
        saved = load_config(config_path)
        assert saved.tools.web.search.provider == "deepseek"
        assert saved.tools.web.search.api_key == "sk-deepseek-search"
        option = next(
            item for item in payload["web_search"]["providers"] if item["name"] == "deepseek"
        )
        assert option["label"] == "DeepSeek"
        assert option["credential"] == "api_key"

    # DeepSeek requires explicit API key regardless of ambient env var
    for i, environment_key in enumerate((None, "ambient-deepseek-key")):
        with monkeypatch.context() as mp:
            if environment_key is None:
                mp.delenv("DEEPSEEK_API_KEY", raising=False)
            else:
                mp.setenv("DEEPSEEK_API_KEY", environment_key)
            config_path = _use_config(tmp_path, mp, f"deepseek_req_{i}")
            with pytest.raises(WebUISettingsError, match="api_key is required"):
                update_web_search_settings({"provider": ["deepseek"]})
            assert load_config(config_path).tools.web.search.provider == "duckduckgo"

    # DeepSeek explicit ${ENV} reference survives settings updates without leaking value
    with monkeypatch.context() as mp:
        mp.setenv("DEEPSEEK_SEARCH_KEY", "private-deepseek-environment-key")
        config = Config()
        config.tools.web.search.provider = "deepseek"
        config.tools.web.search.api_key = "${DEEPSEEK_SEARCH_KEY}"
        config_path = _use_config(tmp_path, mp, "deepseek_env_ref", config)

        for timeout in (30, 45):
            payload = update_web_search_settings(
                {"provider": ["deepseek"], "timeout": [str(timeout)]}
            )
            saved = load_config(config_path).tools.web.search
            assert saved.provider == "deepseek"
            assert saved.api_key == "${DEEPSEEK_SEARCH_KEY}"
            assert saved.timeout == timeout
            assert payload["web_search"]["api_key_hint"]
            assert "private-deepseek-environment-key" not in str(payload)


def test_update_web_search_settings_mst_engines(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    config_path = tmp_path / "config.json"
    config = Config()
    save_config(config, config_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)

    update_web_search_settings({
        "provider": ["mst"],
        "mst_engines": [json.dumps(["ddg", "google"])],
    })

    saved = load_config(config_path)
    assert saved.tools.web.search.provider == "mst"
    assert saved.tools.web.search.mst_engines == ["ddg", "google"]


def test_update_web_search_settings_mst_weights(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    config_path = tmp_path / "config.json"
    config = Config()
    save_config(config, config_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)

    weights = json.dumps({"brave": 2.0, "ddg": 1.0})
    update_web_search_settings({
        "provider": ["mst"],
        "mst_weights": [weights],
    })

    saved = load_config(config_path)
    assert saved.tools.web.search.provider == "mst"
    assert saved.tools.web.search.mst_weights == {"brave": 2.0, "ddg": 1.0}


@pytest.mark.parametrize(
    "raw_engines",
    [
        "not json",
        json.dumps("ddg"),
        json.dumps({"ddg": 1}),
        json.dumps(["ddg", ""]),
    ],
    ids=["not-json", "string", "object", "empty-item"],
)
def test_update_web_search_settings_mst_rejects_invalid_engines(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
    raw_engines: str,
) -> None:
    config_path = tmp_path / "config.json"
    config = Config()
    save_config(config, config_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)

    with pytest.raises(WebUISettingsError, match="mst_engines"):
        update_web_search_settings({
            "provider": ["mst"],
            "mst_engines": [raw_engines],
        })

    saved = load_config(config_path)
    assert saved.tools.web.search.mst_engines == []


@pytest.mark.parametrize(
    "raw_weights",
    [
        "not json",
        json.dumps([1, 2]),
        json.dumps("x"),
        json.dumps({"ddg": True}),
        json.dumps({"ddg": float("nan")}),
    ],
    ids=["not-json", "list", "string", "bool", "non-finite"],
)
def test_update_web_search_settings_mst_rejects_invalid_weights(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
    raw_weights: str,
) -> None:
    config_path = tmp_path / "config.json"
    config = Config()
    save_config(config, config_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)

    with pytest.raises(WebUISettingsError, match="mst_weights"):
        update_web_search_settings({
            "provider": ["mst"],
            "mst_weights": [raw_weights],
        })

    saved = load_config(config_path)
    assert saved.tools.web.search.mst_weights == {}


def test_settings_payload_transcription_providers(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Effective legacy channel transcription config
    with monkeypatch.context() as mp:
        config = Config()
        config.channels.transcription_provider = "openai"
        config.channels.transcription_language = "en"
        config.providers.openai.api_key = "sk-test"
        _use_config(tmp_path, mp, "effective", config)

        payload = settings_payload()
        assert payload["transcription"]["enabled"] is True
        assert payload["transcription"]["provider"] == "openai"
        assert payload["transcription"]["provider_configured"] is True
        assert payload["transcription"]["model"] == "gpt-transcribe"
        assert payload["transcription"]["language"] == "en"

    # OpenRouter, SiliconFlow, Xiaomi MIMO, and AssemblyAI transcription providers
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.openrouter.api_key = "sk-or-test"
        config.providers.siliconflow.api_key = "sf-test"
        config.providers.xiaomi_mimo.api_key = "mimo-test"
        config.transcription.provider = "assemblyai"
        config.providers.assemblyai.api_key = "aai-test"
        _use_config(tmp_path, mp, "all_transcription_providers", config)

        payload = settings_payload()
        assert payload["transcription"]["provider"] == "assemblyai"
        assert payload["transcription"]["provider_configured"] is True

        providers = {p["name"]: p for p in payload["transcription"]["providers"]}
        assert providers["openrouter"]["label"] == "OpenRouter"
        assert providers["openrouter"]["configured"] is True
        assert providers["siliconflow"]["label"] == "SiliconFlow"
        assert providers["siliconflow"]["configured"] is True
        assert providers["siliconflow"]["default_api_base"] == "https://api.siliconflow.cn/v1"
        assert providers["xiaomi_mimo"]["label"] == "Xiaomi MIMO"
        assert providers["xiaomi_mimo"]["configured"] is True
        assert providers["assemblyai"]["label"] == "AssemblyAI"
        assert providers["assemblyai"]["configured"] is True
        assert providers["assemblyai"]["default_api_base"] == "https://api.assemblyai.com/v2"

        provider_rows = {p["name"]: p for p in payload["providers"]}
        assert provider_rows["assemblyai"]["configured"] is True
        assert provider_rows["assemblyai"]["model_selectable"] is False


def test_update_transcription_settings_providers_and_validation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Writes top-level transcription config without touching legacy channels config
    with monkeypatch.context() as mp:
        config = Config()
        config.channels.transcription_provider = "openai"
        config.channels.transcription_language = "en"
        config.providers.groq.api_key = "gsk-test"
        config_path = _use_config(tmp_path, mp, "groq", config)

        payload = update_transcription_settings(
            {
                "enabled": ["true"],
                "provider": ["groq"],
                "model": ["whisper-large-v3-turbo"],
                "language": ["ko"],
                "maxDurationSec": ["90"],
                "maxUploadMb": ["20"],
            }
        )
        saved = load_config(config_path)
        assert saved.channels.transcription_provider == "openai"
        assert saved.channels.transcription_language == "en"
        assert saved.transcription.enabled is True
        assert saved.transcription.provider == "groq"
        assert saved.transcription.model == "whisper-large-v3-turbo"
        assert saved.transcription.language == "ko"
        assert saved.transcription.max_duration_sec == 90
        assert saved.transcription.max_upload_mb == 20
        assert payload["transcription"]["provider"] == "groq"
        assert payload["transcription"]["provider_configured"] is True

    # Accepts openrouter, xiaomi_mimo, and assemblyai
    provider_cases = [
        ("openrouter", "sk-or-test", "nvidia/parakeet-tdt-0.6b-v3", None),
        ("xiaomi_mimo", "mimo-test", "mimo-v2.5-asr", "zh"),
        ("assemblyai", "aai-test", "universal-3-pro", None),
    ]
    for provider, api_key, model, language in provider_cases:
        with monkeypatch.context() as mp:
            config = Config()
            getattr(config.providers, provider).api_key = api_key
            config_path = _use_config(tmp_path, mp, f"update_{provider}", config)
            query = {"provider": [provider], "model": [model]}
            if language is not None:
                query["language"] = [language]
            payload = update_transcription_settings(query)
            saved = load_config(config_path)
            assert saved.transcription.provider == provider
            assert saved.transcription.model == model
            if language is not None:
                assert saved.transcription.language == language
            assert payload["transcription"]["provider"] == provider
            assert payload["transcription"]["provider_configured"] is True

    # Rejects invalid language format
    with monkeypatch.context() as mp:
        _use_config(tmp_path, mp, "bad_lang")
        with pytest.raises(WebUISettingsError, match="transcription language"):
            update_transcription_settings({"language": ["en-US"]})


def test_settings_usage_payloads_and_lazy_inclusion(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _use_config(tmp_path, monkeypatch, "usage_lazy")
    store = get_llm_usage_store()
    store.record(
        LLMCallRecord(
            started_at_ms=int(time.time() * 1000),
            duration_ms=1,
            provider="openai",
            model="gpt-5",
            source="user",
            stream=False,
            finish_reason="stop",
            usage=LLMUsage.reported(input_tokens=10, output_tokens=5),
        )
    )

    with patch.object(store, "usage_payload", wraps=store.usage_payload) as aggregate:
        assert "usage" not in settings_payload()
        aggregate.assert_not_called()
        payload = settings_payload(include_usage=True)
        aggregate.assert_called_once()

    assert payload["usage"]["total_tokens_30d"] == 15
    assert payload["usage"]["total_tokens"] == 15
    assert payload["usage"]["peak_day_tokens"] == 15
    assert payload["usage"]["current_streak_days"] == 1
    assert payload["usage"]["longest_streak_days"] == 1
    assert payload["usage"]["active_days_30d"] == 1
    assert payload["usage"]["requests_30d"] == 1

    # Lightweight usage payload + details mode on cumulative store records
    store.record(
        LLMCallRecord(
            started_at_ms=int(time.time() * 1000),
            duration_ms=1,
            provider="openai",
            model="gpt-5",
            source="user",
            stream=False,
            finish_reason="stop",
            usage=LLMUsage.reported(input_tokens=20, output_tokens=2),
        )
    )
    light = settings_usage_payload()
    assert sum(day["total_tokens"] for day in light["days"]) == 37
    assert sum(day["requests"] for day in light["days"]) == 2
    assert light["total_tokens_30d"] == 37
    assert light["total_tokens_365d"] == 37
    assert light["current_streak_days"] == 1
    assert "revision" in light
    assert "providers_30d" not in light
    details = settings_usage_payload(details=True)
    assert details["days"] == light["days"]
    assert details["providers_30d"][0]["total_tokens"] == 37
    assert details["model_days_30d"][0]["total_tokens"] == 37


def test_update_network_safety_settings_flags_and_access_modes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Local service flag persists to config.json and triggers restart
    with monkeypatch.context() as mp:
        config_path = _use_config(tmp_path, mp, "local_service")
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: tmp_path / "webui_local")
        payload = update_network_safety_settings(
            {
                "webui_allow_local_service_access": ["false"],
                "webui_default_access_mode": ["full"],
            }
        )
        saved = load_config(config_path)
        saved_raw = json.loads(config_path.read_text(encoding="utf-8"))
        assert saved.tools.webui_allow_local_service_access is False
        assert saved_raw["tools"]["webuiAllowLocalServiceAccess"] is False
        assert "allowLocalPreviewAccess" not in saved_raw["tools"]
        assert payload["advanced"]["webui_allow_local_service_access"] is False
        assert payload["advanced"]["webui_default_access_mode"] == "full"
        assert payload["requires_restart"] is True

    # Legacy "restricted" normalizes to "default"
    with monkeypatch.context() as mp:
        _use_config(tmp_path, mp, "legacy_restricted")
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: tmp_path / "webui_restr")
        payload = update_network_safety_settings({"webui_default_access_mode": ["restricted"]})
        assert payload["advanced"]["webui_default_access_mode"] == "default"

    # Default access mode alone is WebUI-only (does not touch config.json or require restart)
    with monkeypatch.context() as mp:
        config_path = _use_config(tmp_path, mp, "webui_only")
        before = config_path.read_text(encoding="utf-8")
        mp.setattr("nanobot.webui.workspaces.get_webui_dir", lambda: tmp_path / "webui_only_dir")
        payload = update_network_safety_settings({"webui_default_access_mode": ["full"]})
        assert config_path.read_text(encoding="utf-8") == before
        assert load_config(config_path).tools.restrict_to_workspace is False
        assert payload["advanced"]["webui_default_access_mode"] == "full"
        assert payload["requires_restart"] is False


def test_oauth_provider_status_checks(monkeypatch: pytest.MonkeyPatch) -> None:
    # OpenAI Codex: active token, refreshable expired token, and unavailable error
    with monkeypatch.context() as mp:
        token = SimpleNamespace(
            access="access-token",
            refresh="refresh-token",
            expires=2_000_000_000_000,
            account_id="acct-codex",
        )
        mp.setattr("oauth_cli_kit.storage.FileTokenStorage.load", lambda _self: token)
        status = _oauth_provider_status(find_by_name("openai_codex"))
        assert status["configured"] is True
        assert status["account"] == "acct-codex"

    with monkeypatch.context() as mp:
        expired = SimpleNamespace(
            access="access-token",
            refresh="refresh-token",
            expires=1,
            account_id="acct-codex",
        )
        mp.setattr("oauth_cli_kit.storage.FileTokenStorage.load", lambda _self: expired)
        status = _oauth_provider_status(find_by_name("openai_codex"))
        assert status["configured"] is True
        assert status["expires_at"] == 1

    with monkeypatch.context() as mp:
        def fake_load(_self):
            raise RuntimeError("refresh failed")

        mp.setattr("oauth_cli_kit.storage.FileTokenStorage.load", fake_load)
        status = _oauth_provider_status(find_by_name("openai_codex"))
        assert status["configured"] is False
        assert status["account"] is None

    # xAI Grok refreshable login status
    with monkeypatch.context() as mp:
        xai_token = SimpleNamespace(
            access="access-token",
            refresh="refresh-token",
            expires=1,
            account_id="user@example.com",
        )
        mp.setattr("nanobot.providers.xai_oauth.get_xai_oauth_login_status", lambda: xai_token)
        assert _oauth_provider_status(find_by_name("xai_grok")) == {
            "configured": True,
            "account": "user@example.com",
            "expires_at": 1,
            "login_supported": True,
        }


def test_openai_codex_oauth_login_proxy_remote_and_missing_kit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    oauth_flows: WebUIOAuthFlowRegistry,
) -> None:
    # Configured proxy passed to login flow + pending & completion callback handling
    with monkeypatch.context() as mp:
        proxy = "http://127.0.0.1:23458"
        _use_config(
            tmp_path,
            mp,
            "codex_proxy",
            Config.model_validate(
                {
                    "network": {"proxy": "${CODEX_PROXY_TEST}"},
                    "providers": {"openaiCodex": {"useProxy": True}},
                }
            ),
        )
        mp.setenv("CODEX_PROXY_TEST", proxy)
        captured: dict[str, object] = {}

        class FakeFlow:
            authorization_url = "https://auth.openai.com/oauth/authorize?state=test"
            remaining_seconds = 600
            expired = False
            has_pending_work = False

            def start(self):
                pass

            def wait_closed(self):
                pass

            def cancel(self) -> None:
                captured["cancelled"] = True

        def fake_start(*, proxy=None, timeout_s=None, open_browser=None):
            captured.update(proxy=proxy, timeout_s=timeout_s, open_browser=open_browser)
            return FakeFlow()

        mp.setattr("nanobot.providers.openai_codex_oauth.OpenAICodexOAuthLoginFlow", fake_start)
        payload = login_oauth_provider({"provider": ["openai-codex"]}, oauth_flows=oauth_flows)

        assert captured == {"proxy": proxy, "timeout_s": 600, "open_browser": True}
        assert payload["status"] == "authorization_required"
        assert payload["provider"] == "openai_codex"
        assert payload["authorization_url"] == FakeFlow.authorization_url
        assert payload["completion_input"] == "callback_url"

        callbacks: list[str | None] = []

        def fake_complete(_flow, callback):
            callbacks.append(callback)
            return None if callback is None else SimpleNamespace(access="access-token")

        mp.setattr(FakeFlow, "complete", fake_complete, raising=False)
        mp.setattr("nanobot.webui.settings_api.settings_payload", lambda **_kwargs: {"settings": "ready"})

        pending = complete_oauth_provider(
            {"provider": ["openai-codex"], "flow_id": [payload["flow_id"]]},
            oauth_flows=oauth_flows,
        )
        completed = complete_oauth_provider(
            {"provider": ["openai-codex"], "flow_id": [payload["flow_id"]]},
            "http://localhost:1455/auth/callback?code=secret&state=test",
            oauth_flows=oauth_flows,
        )
        assert pending == {
            "status": "pending",
            "provider": "openai_codex",
            "flow_id": payload["flow_id"],
        }
        assert completed == {"settings": "ready"}
        assert callbacks == [None, "http://localhost:1455/auth/callback?code=secret&state=test"]

    # Remote browser mode disables local browser opening and cancels on clear
    with monkeypatch.context() as mp:
        _use_config(tmp_path, mp, "codex_remote")
        captured_remote: dict[str, object] = {}

        class RemoteFakeFlow:
            authorization_url = "https://auth.openai.com/oauth/authorize?state=test"
            remaining_seconds = 600
            expired = False
            has_pending_work = False

            def start(self):
                pass

            def wait_closed(self):
                pass

            def cancel(self) -> None:
                captured_remote["cancelled"] = True

        def fake_remote_start(**kwargs):
            captured_remote.update(kwargs)
            return RemoteFakeFlow()

        mp.setattr("nanobot.providers.openai_codex_oauth.OpenAICodexOAuthLoginFlow", fake_remote_start)
        try:
            payload = login_oauth_provider(
                {"provider": ["openai-codex"], "remote_browser": ["true"]},
                oauth_flows=oauth_flows,
            )
        finally:
            oauth_flows.clear("openai_codex")

        assert payload["completion_input"] == "callback_url"
        assert captured_remote["open_browser"] is False
        assert captured_remote["cancelled"] is True

    # Missing oauth-cli-kit error message for both openai-codex and github-copilot
    for module_name, provider in (
        ("nanobot.providers.openai_codex_oauth", "openai-codex"),
        ("nanobot.providers.github_copilot_oauth", "github-copilot"),
    ):
        with monkeypatch.context() as mp:
            real_import = builtins.__import__

            def fake_import(name, *args, _mod=module_name, _real=real_import, **kwargs):
                if name == _mod:
                    raise ImportError("missing")
                return _real(name, *args, **kwargs)

            mp.setattr(builtins, "__import__", fake_import)
            with pytest.raises(WebUISettingsError) as exc:
                login_oauth_provider({"provider": [provider]}, oauth_flows=oauth_flows)
            assert str(exc.value) == (
                "This nanobot installation is missing the required oauth-cli-kit package. "
                "Reinstall or upgrade nanobot-ai using the same installation method."
            )


def test_xai_grok_oauth_login_error_and_logout(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    oauth_flows: WebUIOAuthFlowRegistry,
) -> None:
    # Fresh browser flow with proxy + pending/completed exchange
    with monkeypatch.context() as mp:
        proxy = "http://127.0.0.1:23458"
        _use_config(
            tmp_path,
            mp,
            "xai_login",
            Config.model_validate(
                {"network": {"proxy": proxy}, "providers": {"xaiGrok": {"useProxy": True}}}
            ),
        )
        captured: dict[str, object] = {}

        class FakeFlow:
            authorization_url = "https://auth.x.ai/oauth2/authorize?state=test"
            remaining_seconds = 600
            expired = False
            has_pending_work = False

            def start(self):
                pass

            def wait_closed(self):
                pass

            def cancel(self) -> None:
                captured["cancelled"] = True

        def fake_start(*, proxy=None, timeout_s=None):
            captured.update(proxy=proxy, timeout_s=timeout_s)
            return FakeFlow()

        mp.setattr("nanobot.providers.xai_oauth.create_xai_oauth_login", fake_start)
        payload = login_oauth_provider({"provider": ["xai-grok"]}, oauth_flows=oauth_flows)
        assert captured["proxy"] == proxy
        assert captured["timeout_s"] == 600
        assert payload["status"] == "authorization_required"
        assert payload["provider"] == "xai_grok"
        assert payload["authorization_url"] == FakeFlow.authorization_url
        assert payload["completion_input"] == "authorization_code"
        assert payload["flow_id"]

        callbacks: list[str | None] = []

        def fake_complete(_flow, callback):
            callbacks.append(callback)
            return None if callback is None else SimpleNamespace(access="access-token")

        mp.setattr(FakeFlow, "complete", fake_complete, raising=False)
        mp.setattr("nanobot.webui.settings_api.settings_payload", lambda **_kwargs: {"settings": "ready"})

        pending = complete_oauth_provider(
            {"provider": ["xai-grok"], "flow_id": [payload["flow_id"]]},
            oauth_flows=oauth_flows,
        )
        completed = complete_oauth_provider(
            {"provider": ["xai-grok"], "flow_id": [payload["flow_id"]]},
            "secret",
            oauth_flows=oauth_flows,
        )
        assert pending == {
            "status": "pending",
            "provider": "xai_grok",
            "flow_id": payload["flow_id"],
        }
        assert completed == {"settings": "ready"}
        assert callbacks == [None, "secret"]

    # Upstream failure surfaces as 502 with preserved __cause__
    with monkeypatch.context() as mp:
        _use_config(tmp_path, mp, "xai_error")
        failure = RuntimeError("Could not reach xAI sign-in: ConnectError.")
        mp.setattr(
            "nanobot.providers.xai_oauth.create_xai_oauth_login",
            lambda **_kwargs: (_ for _ in ()).throw(failure),
        )
        with pytest.raises(WebUISettingsError) as exc:
            login_oauth_provider({"provider": ["xai-grok"]}, oauth_flows=oauth_flows)
        assert exc.value.status == 502
        assert str(exc.value) == "xAI OAuth login failed: Could not reach xAI sign-in: ConnectError."
        assert exc.value.__cause__ is failure

    # Logout removes token file through shared lock
    with monkeypatch.context() as mp:
        _use_config(tmp_path, mp, "xai_logout")
        token_path = tmp_path / "xai_logout" / "auth" / "xai.json"
        token_path.parent.mkdir(parents=True)
        token_path.write_text("{}", encoding="utf-8")
        token_path.with_suffix(".lock").write_text("", encoding="utf-8")
        mp.setattr("nanobot.providers.xai_oauth.get_xai_oauth_storage_path", lambda: token_path)
        logout_oauth_provider({"provider": ["xai-grok"]}, oauth_flows=oauth_flows)
        assert not token_path.exists()


def test_oauth_login_and_completion_invalidate_catalog_cache(
    monkeypatch: pytest.MonkeyPatch,
    oauth_flows: WebUIOAuthFlowRegistry,
) -> None:
    # GitHub Copilot explicit login does not reuse revoked credentials and invalidates on completion
    with monkeypatch.context() as mp:
        from nanobot.providers.github_copilot_oauth import GitHubCopilotOAuthFlow

        start = Mock()
        invalidate = Mock()
        mp.setattr(
            "nanobot.providers.github_copilot_provider.get_github_copilot_login_status",
            lambda: SimpleNamespace(access="revoked-token"),
        )
        mp.setattr(GitHubCopilotOAuthFlow, "start", start)
        mp.setattr(GitHubCopilotOAuthFlow, "complete", lambda *_: SimpleNamespace(access="new-token"))
        mp.setattr("nanobot.webui.settings_models.invalidate_oauth_model_catalog", invalidate)
        mp.setattr("nanobot.webui.settings_api.settings_payload", lambda **_: {"ready": True})

        payload = login_oauth_provider({"provider": ["github-copilot"]}, oauth_flows=oauth_flows)
        assert payload["status"] == "authorization_required"
        assert payload["completion_input"] == "device_code"
        start.assert_called_once()
        invalidate.assert_not_called()
        assert complete_oauth_provider(
            {"provider": ["github-copilot"], "flow_id": [payload["flow_id"]]},
            oauth_flows=oauth_flows,
        ) == {"ready": True}
        invalidate.assert_called_once_with("github_copilot")

    # Completing OAuth clears same-account catalog auth failure for openai_codex and xai_grok
    from nanobot.providers.oauth_catalog_cache import OAuthModelCatalog

    for provider in ("openai_codex", "xai_grok"):
        with monkeypatch.context() as mp:
            signed_in = [False]

            def fetch(_proxy, _signed=signed_in):
                if not _signed[0]:
                    request = httpx.Request("GET", "https://example.com/models")
                    raise httpx.HTTPStatusError(
                        "revoked", request=request, response=httpx.Response(401)
                    )
                return (ProviderModelSpec(id="provider/new-model"),)

            catalog = OAuthModelCatalog(fallback_models=(), fetch=fetch)
            module = f"nanobot.providers.{provider}_provider"
            mp.setattr(f"{module}._{provider.upper()}_MODEL_CATALOG", catalog)
            mp.setattr(
                "nanobot.webui.settings_models.get_oauth_model_catalog",
                lambda *_args, _cat=catalog, **_kwargs: _cat.get(cache_key="same-account"),
            )
            mp.setattr("nanobot.webui.settings_api.settings_payload", lambda **_: {"ready": True})

            class Flow:
                expired = False
                has_pending_work = False

                def cancel(self):
                    pass

                def wait_closed(self):
                    pass

                def complete(self, _response=None, _signed=signed_in):
                    _signed[0] = True
                    return SimpleNamespace(access="fixture")

            oauth_flows.register(provider, f"flow-{provider}", Flow())
            before = provider_models_payload({"provider": [provider]})
            assert before["error_kind"] == "auth_required", provider
            assert complete_oauth_provider(
                {"provider": [provider], "flow_id": [f"flow-{provider}"]},
                "synthetic-callback",
                oauth_flows=oauth_flows,
            ) == {"ready": True}
            after = provider_models_payload({"provider": [provider]})
            assert after["source"] == "remote", provider
            assert after["error_kind"] is None, provider
            assert after["models"][0]["id"] == "provider/new-model", provider


def test_provider_models_payload_http_endpoints_and_filtering(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # OpenAI-compatible provider (deepseek)
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.deepseek.api_key = "sk-test"
        _use_config(tmp_path, mp, "deepseek_models", config)

        def fake_deepseek(url: str, **kwargs):
            assert url == "https://api.deepseek.com/models"
            assert kwargs["headers"]["Authorization"] == "Bearer sk-test"
            return httpx.Response(
                200,
                json={
                    "data": [
                        {"id": "deepseek-chat", "owned_by": "deepseek"},
                        {"id": "deepseek-reasoner", "context_window": 65536},
                    ]
                },
                request=httpx.Request("GET", url),
            )

        mp.setattr("nanobot.webui.settings_api.httpx.get", fake_deepseek)
        payload = provider_models_payload({"provider": ["deepseek"]})
        assert payload["status"] == "available"
        assert payload["catalog_kind"] == "official"
        assert payload["model_count"] == 2
        assert payload["models"][0]["id"] == "deepseek-chat"
        assert payload["models"][1]["context_window"] == 65536

    # OpenAI omits models past or on shutdown_date
    with monkeypatch.context() as mp:
        config = Config()
        config.providers.openai.api_key = "sk-test"
        _use_config(tmp_path, mp, "openai_shutdown", config)

        def fake_openai(url: str, **kwargs):
            assert url == "https://api.openai.com/v1/models"
            return httpx.Response(
                200,
                json={
                    "data": [
                        {"id": "gpt-5-nano", "owned_by": "system", "shutdown_date": None},
                        {"id": "gpt-5-chat-latest", "owned_by": "system", "shutdown_date": "2026-07-23"},
                        {"id": "ends-today", "shutdown_date": "2026-09-29"},
                        {"id": "ends-tomorrow", "shutdown_date": "2026-09-30"},
                        {"id": "chat-latest", "shutdown_date": None},
                    ]
                },
                request=httpx.Request("GET", url),
            )

        mp.setattr("nanobot.webui.settings_api.httpx.get", fake_openai)
        clock = Mock()
        clock.now.return_value = datetime(2026, 9, 29, tzinfo=timezone.utc)
        mp.setattr("nanobot.webui.settings_models.datetime", clock)
        payload = provider_models_payload({"provider": ["openai"]})
        assert payload["status"] == "available"
        assert payload["model_count"] == 3
        assert [row["id"] for row in payload["models"]] == [
            "gpt-5-nano",
            "ends-tomorrow",
            "chat-latest",
        ]

    # Dynamic custom provider (no Authorization header when no api_key)
    with monkeypatch.context() as mp:
        _use_config(tmp_path, mp, "dynamic_models", _dynamic_provider_config())

        def fake_dynamic(url: str, **kwargs):
            assert url == f"{DYNAMIC_PROVIDER_API_BASE}/models"
            assert "Authorization" not in kwargs["headers"]
            return httpx.Response(
                200,
                json={"data": [{"id": "custom-gpt", "owned_by": "example"}]},
                request=httpx.Request("GET", url),
            )

        mp.setattr("nanobot.webui.settings_api.httpx.get", fake_dynamic)
        payload = provider_models_payload({"provider": [DYNAMIC_PROVIDER_NAME]})
        assert payload["provider"] == DYNAMIC_PROVIDER_NAME
        assert payload["status"] == "available"
        assert payload["catalog_kind"] == "custom"
        assert payload["models"][0]["id"] == "custom-gpt"

    # MiniMax Anthropic endpoint normalization + X-Api-Key header
    for i, (api_base, expected_url) in enumerate(
        (
            ("https://api.minimax.cn/anthropic", "https://api.minimax.cn/anthropic/v1/models"),
            ("https://api.minimax.io/anthropic", "https://api.minimax.io/anthropic/v1/models"),
            ("https://api.minimaxi.com/anthropic", "https://api.minimaxi.com/anthropic/v1/models"),
            ("https://api.minimaxi.com/anthropic/v1", "https://api.minimaxi.com/anthropic/v1/models"),
        )
    ):
        with monkeypatch.context() as mp:
            config = Config()
            config.providers.minimax_anthropic.api_key = "sk-test"
            config.providers.minimax_anthropic.api_base = api_base
            _use_config(tmp_path, mp, f"minimax_{i}", config)

            def fake_minimax(url: str, _expected=expected_url, **kwargs):
                assert url == _expected
                assert kwargs["headers"]["X-Api-Key"] == "sk-test"
                assert "Authorization" not in kwargs["headers"]
                return httpx.Response(
                    200,
                    json={"data": [{"id": "MiniMax-M2.7-highspeed"}]},
                    request=httpx.Request("GET", url),
                )

            mp.setattr("nanobot.webui.settings_api.httpx.get", fake_minimax)
            payload = provider_models_payload({"provider": ["minimax_anthropic"]})
            assert payload["status"] == "available"
            assert payload["catalog_kind"] == "official"
            assert payload["models"] == [
                {
                    "id": "MiniMax-M2.7-highspeed",
                    "label": None,
                    "owned_by": None,
                    "context_window": None,
                }
            ]

    # Unconfigured gateway returns not_configured
    with monkeypatch.context() as mp:
        _use_config(tmp_path, mp, "openrouter_unconfigured")
        payload = provider_models_payload({"provider": ["openrouter"]})
        assert payload["status"] == "not_configured"
        assert payload["catalog_kind"] == "catalog"
        assert payload["models"] == []

    # Router catalogs (orcarouter & shengsuanyun)
    for provider, api_base, models in (
        ("orcarouter", "https://api.orcarouter.ai/v1", ["orcarouter/auto", "anthropic/claude-sonnet-4.6"]),
        ("shengsuanyun", "https://router.shengsuanyun.com/api/v1", ["deepseek/deepseek-v4-flash"]),
    ):
        with monkeypatch.context() as mp:
            config = Config()
            getattr(config.providers, provider).api_key = "router-test-key"
            _use_config(tmp_path, mp, f"router_{provider}", config)

            def fake_router(url: str, _base=api_base, _models=models, **kwargs):
                assert url == f"{_base}/models"
                assert kwargs["headers"]["Authorization"] == "Bearer router-test-key"
                return httpx.Response(
                    200,
                    json={"data": [{"id": m} for m in _models]},
                    request=httpx.Request("GET", url),
                )

            mp.setattr("nanobot.webui.settings_api.httpx.get", fake_router)
            payload = provider_models_payload({"provider": [provider]})
            assert payload["status"] == "available"
            assert payload["catalog_kind"] == "catalog"
            assert [m["id"] for m in payload["models"]] == models


def test_codex_draft_and_preset_capabilities_share_cache_only_catalog(monkeypatch):
    from nanobot.webui.settings_models import model_settings_payload

    model = "catalog-only-model"
    snapshot = OAuthModelCatalogSnapshot(models=(
        ProviderModelSpec(id=f"openai-codex/{model}", supports_ultrafast=True, reasoning_efforts=("deep",)),
        ProviderModelSpec(id="openai-codex/gpt-6.2-sol", supports_ultrafast=False),
    ), source="cache", fetched_at=123)
    peek = Mock(return_value=snapshot)
    monkeypatch.setattr("nanobot.providers.openai_codex_provider.peek_openai_codex_model_catalog", peek)
    monkeypatch.setattr("nanobot.webui.settings_models.get_oauth_model_catalog", lambda *a, **kw: pytest.fail("discovery"))
    config = Config.model_validate({
        "network": {"proxy": "http://proxy.test"}, "providers": {"openai_codex": {"use_proxy": True}},
        "model_presets": {
            "novel": {"provider": "openai_codex", "model": model},
            "denied": {"provider": "openai_codex", "model": "openai_codex/gpt-6.2-sol"},
            "other": {"provider": "openai", "model": model},
        },
    })
    payload = model_settings_payload(config, oauth_status=lambda _: {
        "configured": True, "account": None, "expires_at": None, "login_supported": True,
    })
    peek.assert_called_once_with("http://proxy.test")
    provider = next(row for row in payload["providers"] if row["name"] == "openai_codex")
    assert model in provider["codex_ultrafast_models"]
    assert "gpt-6.2-sol" not in provider["codex_ultrafast_models"]
    assert "gpt-6.2-astra" in provider["codex_ultrafast_models"]
    options = {row["name"]: row["model_options"] for row in payload["model_presets"]}
    assert options["novel"]["codex_fast_mode"]["ultrafast_supported"]
    assert options["novel"]["reasoning_effort"]["values"] == ["deep"]
    assert not options["denied"]["codex_fast_mode"].get("ultrafast_supported")
    assert "codex_fast_mode" not in options["other"]
    assert "deep" not in options["other"]["reasoning_effort"]["values"]

    peek.reset_mock()
    peek.side_effect = PermissionError("unreadable credentials")
    for configured in (False, True):
        fallback = model_settings_payload(config, oauth_status=lambda _: {
            "configured": configured, "account": None, "expires_at": None, "login_supported": True,
        })
        assert peek.call_count == int(configured)
        row = next(row for row in fallback["providers"] if row["name"] == "openai_codex")
        assert model not in row["codex_ultrafast_models"]
        assert "gpt-6.2-sol" in row["codex_ultrafast_models"]


def test_provider_models_payload_oauth_hybrid_catalogs_and_fallbacks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Online OpenAI Codex models
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.webui.settings_models.get_oauth_model_catalog",
            lambda *_args, **_kwargs: OAuthModelCatalogSnapshot(
                models=(
                    ProviderModelSpec(
                        id="openai-codex/catalog-only-model",
                        supports_ultrafast=True,
                        label="Catalog only",
                        description="Latest frontier agentic coding model.",
                        owned_by="OpenAI Codex",
                        context_window=272_000,
                        reasoning_efforts=("low", "medium", "high", "xhigh", "max", "ultra"),
                    ),
                ),
                source="remote",
                fetched_at=123,
            ),
        )
        payload = provider_models_payload({"provider": ["openai_codex"]})
        assert payload["status"] == "available"
        assert payload["catalog_kind"] == "hybrid"
        assert payload["source"] == "remote"
        assert payload["model_count"] == 1
        assert payload["models"][0] == {
            "id": "openai-codex/catalog-only-model",
            "supports_ultrafast": True,
            "label": "Catalog only",
            "description": "Latest frontier agentic coding model.",
            "owned_by": "OpenAI Codex",
            "context_window": 272000,
            "reasoning_efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
            "supports_backend_search": False,
        }

    # Catalog failure (stale/fallback x auth_required/unavailable) still exposes usable models
    for source in ("stale", "fallback"):
        for error_kind in ("auth_required", "unavailable"):
            with monkeypatch.context() as mp:
                mp.setattr(
                    "nanobot.webui.settings_models.get_oauth_model_catalog",
                    lambda *_args, _src=source, _err=error_kind, **_kwargs: OAuthModelCatalogSnapshot(
                        models=(ProviderModelSpec(id="openai-codex/offline-model"),),
                        source=_src,
                        fetched_at=123,
                        error_kind=_err,
                    ),
                )
                payload = provider_models_payload({"provider": ["openai_codex"]})
                assert payload["status"] == "available"
                assert payload["source"] == source
                assert payload["error_kind"] == error_kind
                assert payload["models"][0]["id"] == "openai-codex/offline-model"

    # Online GitHub Copilot models
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.webui.settings_models.get_oauth_model_catalog",
            lambda *_args, **_kwargs: OAuthModelCatalogSnapshot(
                models=(
                    ProviderModelSpec(
                        id="github-copilot/claude-sonnet",
                        label="Claude Sonnet",
                        owned_by="GitHub Copilot",
                        context_window=200_000,
                    ),
                ),
                source="remote",
                fetched_at=123,
            ),
        )
        payload = provider_models_payload({"provider": ["github_copilot"]})
        assert payload["status"] == "available"
        assert payload["catalog_kind"] == "hybrid"
        assert payload["source"] == "remote"
        assert payload["models"][0]["id"] == "github-copilot/claude-sonnet"

    # Online xAI Grok models
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.webui.settings_models.get_oauth_model_catalog",
            lambda *_args, **_kwargs: OAuthModelCatalogSnapshot(
                models=(
                    ProviderModelSpec(
                        id="xai-grok/grok-4.6",
                        label="Grok 4.6",
                        description="Latest frontier model",
                        owned_by="xAI",
                        context_window=500_000,
                        reasoning_efforts=("xhigh", "high", "medium", "low"),
                        supports_backend_search=True,
                    ),
                    ProviderModelSpec(
                        id="xai-grok/grok-4.5",
                        label="Grok 4.5",
                        owned_by="xAI",
                        context_window=500_000,
                        reasoning_efforts=("high", "medium", "low"),
                        supports_backend_search=True,
                    ),
                ),
                source="remote",
                fetched_at=123,
            ),
        )
        payload = provider_models_payload({"provider": ["xai_grok"]})
        assert payload["status"] == "available"
        assert payload["catalog_kind"] == "hybrid"
        assert payload["source"] == "remote"
        assert payload["fetched_at"] == 123
        assert payload["models"] == [
            {
                "id": "xai-grok/grok-4.6",
                "label": "Grok 4.6",
                "description": "Latest frontier model",
                "owned_by": "xAI",
                "context_window": 500000,
                "reasoning_efforts": ["xhigh", "high", "medium", "low"],
                "supports_backend_search": True,
            },
            {
                "id": "xai-grok/grok-4.5",
                "label": "Grok 4.5",
                "description": None,
                "owned_by": "xAI",
                "context_window": 500000,
                "reasoning_efforts": ["high", "medium", "low"],
                "supports_backend_search": True,
            },
        ]


@pytest.mark.parametrize(("base", "url"), [
    (None, "https://api.anthropic.com/v1/models"),
    ("https://proxy.example/claude/v1/", "https://proxy.example/claude/v1/models"),
])
def test_anthropic_models_use_versioned_messages_endpoint(tmp_path, monkeypatch, base, url):
    config = Config()
    config.providers.anthropic.api_key = "test-key"
    config.providers.anthropic.api_base = base
    save_config(config, tmp_path / "config.json")

    def fake_get(request_url, **kwargs):
        assert request_url == url
        headers = httpx.Headers(kwargs["headers"])
        assert headers["authorization"] == "Bearer test-key"
        assert headers["anthropic-version"]
        return httpx.Response(
            200, json={"data": [{"id": "claude-test"}]}, request=httpx.Request("GET", url),
        )

    monkeypatch.setattr("nanobot.webui.settings_api.httpx.get", fake_get)
    payload = provider_models_payload({"provider": ["anthropic"]})
    assert payload["status"] == "available"
    assert payload["models"][0]["id"] == "claude-test"


def _connection_check(query):
    return provider_connection_test_payload({"provider": ["custom"], **query}).get("verification")


@pytest.mark.parametrize(("provider", "base", "path", "auth", "value"), [
    ("minimax", "https://api.minimax.cn/v1", "/models", "Authorization", "Bearer draft"),
    ("minimax_anthropic", "https://api.minimax.io/anthropic", "/v1/models", "X-Api-Key", "draft"),
    ("minimax_anthropic", "https://api.minimax.cn/anthropic/v1", "/models", "X-Api-Key", "draft"),
    ("azure_openai", "https://example.azure.com", "/openai/v1/models", "Authorization", "Bearer draft"),
    ("opencode_go", "https://proxy.test/openai/v1", "/models", "Authorization", "Bearer draft"),
])
def test_provider_connection_test_checks_only_selected_endpoint(
    tmp_path, monkeypatch, provider, base, path, auth, value,
):
    config_path = tmp_path / "config.json"
    save_config(Config(), config_path)
    before = config_path.read_bytes()
    get = Mock(side_effect=[httpx.Response(200, json={"data": [{"id": "example"}]}), httpx.Response(401)])
    monkeypatch.setattr("nanobot.webui.settings_api.httpx.get", get)
    result = _connection_check({"provider": [provider], "apiKey": ["draft"], "apiBase": [base]})
    assert result == "verified"
    first, anonymous = get.call_args_list
    assert first.args == anonymous.args == (base + path,)
    assert first.kwargs["headers"][auth] == value
    assert auth not in anonymous.kwargs["headers"]
    assert not first.kwargs["follow_redirects"] and not anonymous.kwargs["follow_redirects"]
    assert config_path.read_bytes() == before


@pytest.mark.parametrize(("provider", "url", "payload"), [
    ("opencode_go", "https://opencode.ai/inference/go/v1/usage", {"usage": {"rolling": "ok"}}),
    ("openrouter", "https://openrouter.ai/api/v1/key", {"data": {"label": "private key label"}}),
])
def test_provider_connection_test_uses_authenticated_metadata_only_for_official_base(
    tmp_path, monkeypatch, provider, url, payload,
):
    save_config(Config(), tmp_path / "config.json")
    get = Mock(return_value=httpx.Response(200, json=payload))
    monkeypatch.setattr("nanobot.webui.settings_api.httpx.get", get)
    result = _connection_check({"provider": [provider], "apiKey": ["draft"]})
    assert result == "verified"
    assert get.call_count == 1
    assert get.call_args.args == (url,)
    assert get.call_args.kwargs["headers"]["Authorization"] == "Bearer draft"


def test_provider_connection_test_requires_new_minimax_region(tmp_path, monkeypatch):
    save_config(Config(), tmp_path / "config.json")
    get = Mock()
    monkeypatch.setattr("nanobot.webui.settings_api.httpx.get", get)
    assert _connection_check({"provider": ["minimax"], "apiKey": ["draft"]}) == "invalid"
    get.assert_not_called()


@pytest.mark.parametrize(("response", "expected"), [
    (httpx.Response(200, json={"data": []}), "reachable"),
    (httpx.Response(200, json={"base_resp": {"status_code": 1004}}), "unauthorized"),
    (httpx.Response(200, json={"error": {"message": "contains secret"}, "data": []}), "failed"),
    (httpx.Response(200, text="<html>Login</html>"), "unsupported"),
    (httpx.Response(403), "forbidden"),
    (httpx.Response(404), "unsupported"),
    (httpx.Response(429), "rateLimited"),
    (httpx.Response(500, text="contains secret"), "failed"),
    (httpx.ReadTimeout("contains secret"), "timeout"),
    (httpx.ConnectError("contains secret"), "networkError"),
])
def test_provider_connection_test_does_not_expose_errors_or_trust_public_lists(
    tmp_path, monkeypatch, response, expected,
):
    save_config(Config(), tmp_path / "config.json")
    get = Mock(side_effect=[response, response])
    monkeypatch.setattr("nanobot.webui.settings_api.httpx.get", get)
    assert _connection_check({
        "provider": ["minimax"], "apiBase": ["https://api.minimax.cn/v1"], "apiKey": ["secret"],
    }) == expected


def test_provider_save_does_not_move_saved_credentials_to_another_endpoint(tmp_path):
    config = Config()
    config.providers.minimax.api_key = "stored-key"
    path = tmp_path / "config.json"
    save_config(config, path)
    query = {"provider": ["minimax"]}
    update_provider_settings({**query, "apiBase": ["https://api.minimax.io/v1/"]})
    before = path.read_bytes()
    switch = {**query, "apiBase": ["https://api.minimax.cn/v1"]}
    for fields in ({}, {"apiKey": ["stor••••-key"]}):
        with pytest.raises(WebUISettingsError, match="Re-enter"):
            update_provider_settings({**switch, **fields})
        assert path.read_bytes() == before
    update_provider_settings({**switch, "apiKey": ["new-key"]})
    saved = load_config(path).providers.minimax
    assert saved.api_key == "new-key"
    assert saved.api_base == "https://api.minimax.cn/v1"


def test_optional_key_provider_can_test_and_save_keyless_endpoint_without_reusing_old_key(tmp_path, monkeypatch):
    config = Config()
    config.providers.ollama.api_key = "old-remote-key"
    config.providers.ollama.api_base = "https://remote-ollama.example/v1"
    path = tmp_path / "config.json"
    save_config(config, path)

    get = Mock(return_value=httpx.Response(200, json={"data": [{"id": "llama3"}]}))
    monkeypatch.setattr("nanobot.webui.settings_api.httpx.get", get)

    test_res = provider_connection_test_payload(
        {"provider": ["ollama"], "apiBase": ["http://localhost:11434/v1"], "apiKey": [""]},
    )
    assert test_res["ok"] is True
    assert "Authorization" not in (get.call_args.kwargs.get("headers") or {})

    update_provider_settings({"provider": ["ollama"], "apiBase": ["http://localhost:11434/v1"], "apiKey": [""]})
    saved = load_config(path).providers.ollama
    assert saved.api_base == "http://localhost:11434/v1"
    assert saved.api_key is None


@pytest.mark.parametrize("field", ["extra_headers", "extra_query", "extra_body"])
def test_provider_save_cannot_restore_masked_secrets_across_plans(tmp_path, field):
    path = tmp_path / "config.json"
    config = Config()
    config.providers.byteplus_coding_plan.api_key = "coding-key"
    setattr(config.providers.byteplus_coding_plan, field, {"api_key": "stored-secret"})
    save_config(config, path)
    before = path.read_bytes()
    query = {
        "provider": ["byteplus_coding_plan"], "apiKey": ["agent-key"],
        "apiBase": ["https://ark.ap-southeast.bytepluses.com/api/plan/v3"],
    }
    for fields in ({}, {field: [json.dumps({"api_key": "••••••••"})]}):
        with pytest.raises(WebUISettingsError, match="Re-enter"):
            update_provider_settings({**query, **fields})
        assert path.read_bytes() == before
    update_provider_settings({**query, field: [""]})
    assert getattr(load_config(path).providers.byteplus_coding_plan, field) is None


def test_provider_connection_test_saved_credential_stays_with_original_endpoint(tmp_path, monkeypatch):
    config = Config()
    config.providers.openai.api_key = "stored-key"
    config.providers.openai.extra_headers = {"X-Api-Key": "stored-header"}
    save_config(config, tmp_path / "config.json")
    get = Mock(return_value=httpx.Response(401))
    monkeypatch.setattr("nanobot.webui.settings_api.httpx.get", get)
    new_base = {"apiBase": ["https://elsewhere.test/v1"]}
    assert _connection_check({"provider": ["openai"], **new_base}) == "reenter"
    assert _connection_check({
        "provider": ["openai"], "apiKey": ["draft"], "extraHeaders": ['{"X-Api-Key":"••••••••"}'], **new_base,
    }) == "reenter"
    assert _connection_check({"apiKey": ["${PRIVATE_VAR}"], **new_base}) == "invalid"
    assert _connection_check({"apiBase": ["file:///tmp/"]}) == "invalid"
    get.assert_not_called()
    assert _connection_check({"provider": ["openai"]}) == "unauthorized"
    headers = get.call_args.kwargs["headers"]
    assert headers["Authorization"] == "Bearer stored-key"
    assert headers["X-Api-Key"] == "stored-header"


def test_provider_connection_test_new_custom_has_no_saved_secrets_and_uses_draft(tmp_path, monkeypatch):
    config = Config()
    config.providers.custom.api_key = "unrelated"
    save_config(config, tmp_path / "config.json")
    get = Mock(return_value=httpx.Response(200, json={"data": [{"id": "local"}]}))
    monkeypatch.setattr("nanobot.webui.settings_api.httpx.get", get)
    result = _connection_check({
        "apiBase": ["http://localhost:8080"], "extraHeaders": ['{"X-Client":"draft"}'],
        "extraQuery": ['{"api-version":"1"}'], "api": ['{"supported_apis":["anthropic_messages"]}'],
    })
    assert result is None
    assert get.call_args.args == ("http://localhost:8080/v1/models",)
    assert "unrelated" not in str(get.call_args)
    assert get.call_args.kwargs["headers"]["X-Client"] == "draft"
    assert get.call_args.kwargs["params"] == {"api-version": "1"}


def test_provider_connection_test_resolves_saved_settings_without_exposing_them(tmp_path, monkeypatch):
    config = Config()
    config.providers.deepseek.api_key = "${SAVED_TEST_KEY}"
    config.network.proxy = "http://127.0.0.1:8181"
    save_config(config, tmp_path / "config.json")
    monkeypatch.setenv("SAVED_TEST_KEY", "test-key")
    get = Mock(side_effect=[httpx.Response(200, json={"data": [{"id": "model"}]}), httpx.ReadTimeout("secret")])
    monkeypatch.setattr("nanobot.webui.settings_api.httpx.get", get)
    params = {"provider": ["deepseek"], "use_proxy": ["true"]}
    assert _connection_check({**params, "apiKey": ["••••"]}) == "invalid"
    assert _connection_check({
        **params, "apiKey": ["${SAVED_TEST_KEY}"], "apiBase": ["https://other.example/v1"],
    }) == "reenter"
    get.assert_not_called()
    assert _connection_check(params) == "reachable"
    first, second = get.call_args_list
    assert first.kwargs["headers"]["Authorization"] == "Bearer test-key"
    assert "Authorization" not in second.kwargs["headers"]
    assert first.kwargs["proxy"] == second.kwargs["proxy"] == "http://127.0.0.1:8181"
