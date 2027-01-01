from __future__ import annotations

import platform
from pathlib import Path
from typing import Any

import pytest
import yaml

from nanobot.channels.contracts import channel_default_config, channel_instance_specs
from nanobot.channels.manager import ChannelManager
from nanobot.channels.registry import load_channel_plugin
from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config
from nanobot.webui.settings_capabilities import (
    capability_settings_payload,
    update_image_generation_settings,
    update_network_safety_settings,
    update_transcription_settings,
    update_web_search_settings,
)
from nanobot.webui.settings_contracts import (
    MutationParams,
    WebUISettingsError,
    bounded_float_param,
    bounded_int,
    parse_bool,
    positive_int_param_alias,
    query_first,
)
from nanobot.webui.settings_models import create_provider_settings, update_provider_settings
from nanobot.webui.settings_system import (
    coerce_channel_value,
    pairing_payload,
    save_channel_config_values,
    system_settings_payload,
    update_agent_system_settings,
)


def test_dynamic_image_provider_selection_and_private_overrides():
    config = Config()
    name = create_provider_settings(config, {
        "name": ["SenseNova"], "apiBase": ["https://images.test/v1"],
    })
    assert update_image_generation_settings(config, {
        "provider": [name], "model": ["image-model"], "enabled": ["true"],
        "extraHeaders": ['{"X-Api-Key":"private-key"}'],
        "extraBody": ['{"watermark":false}'],
    }, oauth_status=_oauth_status)
    payload = capability_settings_payload(config, oauth_status=_oauth_status)["image_generation"]
    assert payload["provider"] == name
    assert payload["extra_headers"] == {"X-Api-Key": "••••••••"}
    assert "private-key" not in str(payload)
    row = next(row for row in payload["providers"] if row["name"] == name)
    assert row["label"] == "SenseNova" and row["configured"] and row["uses_images_api"]
    changed, reload_needed = update_provider_settings(config, {
        "provider": [name], "apiBase": ["https://updated.test/v1"],
    })
    assert changed and reload_needed
    update_image_generation_settings(config, {
        "extra_headers": ['{"X-Api-Key":"••••••••","X-Route":"images"}'],
    }, oauth_status=_oauth_status)
    assert config.tools.image_generation.extra_headers["X-Api-Key"] == "private-key"
    with pytest.raises(WebUISettingsError, match="JSON object"):
        update_image_generation_settings(config, {"extra_body": ["[]"]}, oauth_status=_oauth_status)
    config.providers.openai.api_key = "fixture"
    update_image_generation_settings(config, {"provider": ["openai"]}, oauth_status=_oauth_status)
    assert config.tools.image_generation.extra_headers is None
    assert config.tools.image_generation.extra_body is None


def test_image_provider_keeps_dynamic_id_case_and_rejects_missing_connection():
    config = Config.model_validate({"providers": {"CompanyGateway": {"apiBase": "https://images.test/v1"}}})
    update_image_generation_settings(config, {
        "provider": ["CompanyGateway"], "model": ["image"], "enabled": ["true"],
    }, oauth_status=_oauth_status)
    assert config.tools.image_generation.provider == "CompanyGateway"
    with pytest.raises(WebUISettingsError, match="unknown image generation provider"):
        update_image_generation_settings(config, {"provider": ["missing"]}, oauth_status=_oauth_status)


def _oauth_status(_spec: Any) -> dict[str, Any]:
    return {"configured": False}


def test_capability_domain_updates_representative_settings() -> None:
    config = Config()
    config.providers.openrouter.api_key = "sk-test"

    web_changed, web_restart = update_web_search_settings(
        config,
        {
            "provider": ["duckduckgo"],
            "max_results": ["7"],
            "use_jina_reader": ["false"],
        },
    )
    image_changed = update_image_generation_settings(
        config,
        {"enabled": ["true"], "provider": ["openrouter"]},
        oauth_status=_oauth_status,
    )
    transcription_changed = update_transcription_settings(
        config,
        {"provider": ["openrouter"], "model": ["openai/whisper-large-v3"]},
    )
    network_changed, access_mode = update_network_safety_settings(
        config,
        {
            "webui_allow_local_service_access": ["false"],
            "webui_default_access_mode": ["restricted"],
        },
    )
    payload = capability_settings_payload(config, oauth_status=_oauth_status)

    assert (web_changed, web_restart) == (True, True)
    assert image_changed is True
    assert transcription_changed is True
    assert (network_changed, access_mode) == (True, "default")
    assert payload["web_search"]["max_results"] == 7
    assert payload["image_generation"]["enabled"] is True
    assert payload["transcription"]["provider"] == "openrouter"


def test_native_json_mutation_params_fast_path_and_strict_type_rejection() -> None:
    params = MutationParams({
        "enabled": True,
        "count": 5,
        "ratio": 0.5,
        "cleared": None,
        "label": "gpt-5",
    })
    assert query_first(params, "enabled") is None
    assert query_first(params, "count") is None
    assert query_first(params, "ratio") is None
    assert query_first(params, "cleared") == ""
    assert query_first(params, "label") == "gpt-5"
    assert query_first(params, "missing") is None

    assert parse_bool(True, "enabled") is True
    assert parse_bool(False, "enabled") is False
    assert parse_bool("yes", "enabled") is True
    assert parse_bool("0", "enabled") is False
    for invalid_bool in (1, 0, None, "", [], {}):
        with pytest.raises(WebUISettingsError, match="enabled must be boolean"):
            parse_bool(invalid_bool, "enabled")

    assert bounded_int(7, "max_results", 1, 10) == 7
    assert bounded_int("7", "max_results", 1, 10) == 7
    for invalid_int in (True, False, 3.5, None, "", [], {}):
        with pytest.raises(WebUISettingsError, match="max_results must be an integer"):
            bounded_int(invalid_int, "max_results", 1, 10)
    with pytest.raises(WebUISettingsError, match="max_tokens must be an integer"):
        positive_int_param_alias(MutationParams({"max_tokens": True}), "max_tokens", "maxTokens")
    with pytest.raises(WebUISettingsError, match="temperature must be a number"):
        bounded_float_param(MutationParams({"temperature": False}), "temperature", 0, 2)

    config = Config()
    config.providers.openrouter.api_key = "sk-test"
    config.tools.webui_allow_local_service_access = True

    web_changed, web_restart = update_web_search_settings(
        config,
        MutationParams({
            "provider": "duckduckgo",
            "maxResults": 6,
            "timeout": 45,
            "useJinaReader": False,
        }),
    )
    assert (web_changed, web_restart) == (True, True)
    assert config.tools.web.search.max_results == 6
    assert config.tools.web.search.timeout == 45
    assert config.tools.web.fetch.use_jina_reader is False

    image_changed = update_image_generation_settings(
        config,
        MutationParams({
            "enabled": True,
            "provider": "openrouter",
            "maxImagesPerTurn": 4,
        }),
        oauth_status=_oauth_status,
    )
    assert image_changed is True
    assert config.tools.image_generation.enabled is True
    assert config.tools.image_generation.max_images_per_turn == 4

    transcription_changed = update_transcription_settings(
        config,
        MutationParams({
            "enabled": False,
            "provider": "openrouter",
        }),
    )
    assert transcription_changed is True
    assert config.transcription.enabled is False
    assert config.transcription.provider == "openrouter"
    assert not update_transcription_settings(
        config, MutationParams({"maxDurationSec": 180, "maxUploadMb": 12}),
    )

    net_changed, access_mode = update_network_safety_settings(
        config,
        MutationParams({"webuiAllowLocalServiceAccess": False}),
    )
    assert (net_changed, access_mode) == (True, None)
    assert config.tools.webui_allow_local_service_access is False

    with pytest.raises(WebUISettingsError, match="max_results must be an integer"):
        update_web_search_settings(
            config,
            MutationParams({"provider": "duckduckgo", "max_results": True}),
        )


@pytest.mark.parametrize("status", [None, "sending", "sent", "failed", "unknown", []])
def test_pairing_payload_preserves_optional_delivery_state(status):
    item = {"code": "ABCD-EFGH", "channel": "feishu", "sender_id": "alice",
            "created_at": 1000, "expires_at": 1600}
    if status is not None:
        item["delivery_status"] = status
    [request] = pairing_payload(lambda: [item], now=1100)["requests"]
    assert request["code"] == "ABCD-EFGH"
    assert request["expires_in_seconds"] == 500
    if isinstance(status, str) and status in {"sending", "sent", "failed"}:
        assert request["delivery_status"] == status
    else:
        assert "delivery_status" not in request


def test_system_domain_owns_runtime_dto_and_agent_updates(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr("nanobot.webui.settings_system.COMMIT", "a" * 40)
    config = Config()

    changed, restart_required = update_agent_system_settings(
        config,
        {
            "timezone": ["Asia/Shanghai"],
            "tool_hint_max_length": ["120"],
        },
    )
    payload = system_settings_payload(
        config,
        config_path=tmp_path / "config.json",
        version="0.3.0",
    )

    assert changed is True
    assert restart_required is True
    assert config.agents.defaults.timezone == "Asia/Shanghai"
    assert config.agents.defaults.timezone_mode == "manual"
    assert config.agents.defaults.tool_hint_max_length == 120
    assert set(payload["runtime"]) == {"config_path", "workspace_path", "gateway_host", "gateway_port", "dream"}
    assert payload["runtime"]["config_path"] == str(tmp_path / "config.json")
    assert payload["version"] == {"current": "0.3.0", "commit": "a" * 40}
    assert payload["environment"] == {
        "python_version": platform.python_version(),
        "os": platform.system(),
        "os_version": platform.release(),
        "architecture": platform.machine(),
    }
    assert payload["docs"]["version"] == "0.3.0"
    assert set(payload) == {"runtime", "runtime_config", "usage", "advanced", "version", "environment", "docs"}


def test_system_domain_validates_channel_field_values() -> None:
    assert coerce_channel_value("allow_from", "alice, bob", "list") == [
        "alice",
        "bob",
    ]
    assert coerce_channel_value("enabled", "yes", "bool") is True
    assert coerce_channel_value("port", "8765", "int") == 8765
    assert coerce_channel_value("delay", "0.6", "float") == 0.6
    assert coerce_channel_value("overrides", '{"123": "open"}', "json") == {
        "123": "open"
    }
    assert coerce_channel_value("token", None, "secret") == ""


def test_telegram_language_can_be_set_and_cleared_but_not_saved_unsupported() -> None:
    config = Config()

    def save(language: str) -> None:
        save_channel_config_values(
            config, "telegram", {"channels.telegram.language": language},
            load_channel_plugin=load_channel_plugin,
        )

    save("zh-TW")
    with pytest.raises(WebUISettingsError, match="language"):
        save("de")
    assert config.channels.telegram["language"] == "zh-TW"
    save("")
    assert "language" not in config.channels.telegram


def test_channel_secret_is_cleared_only_by_explicit_null() -> None:
    config = Config.model_validate({
        "channels": {"matrix": {"password": "saved-password"}},
    })

    saved = save_channel_config_values(
        config,
        "matrix",
        {"channels.matrix.password": None},
        load_channel_plugin=load_channel_plugin,
    )

    assert saved == ["channels.matrix.password"]
    assert config.channels.matrix["password"] == ""


@pytest.mark.parametrize("existing_key", ["showCompactionNotices", "show_compaction_notices"])
def test_compaction_notice_webui_contract_and_config_round_trip(existing_key, tmp_path):
    name = "qq"
    plugin = load_channel_plugin(name)
    spec = plugin.setup
    field = next(item for item in spec.to_public_dict(name)["fields"]
                 if item["field"] == "showCompactionNotices")
    assert field["kind"] == "bool"
    assert field["inheritable"] is True
    assert "default_value" not in field
    assert channel_default_config(plugin).get("showCompactionNotices") is None
    config = Config.model_validate({
        "channels": {"showCompactionNotices": True, name: {existing_key: False}},
    })
    key = f"channels.{name}.showCompactionNotices"
    manager = ChannelManager.__new__(ChannelManager)
    for submitted, expected in [("false", False), ("true", True), ("", None), (None, None)]:
        save_channel_config_values(
            config, name, {key: submitted}, load_channel_plugin=load_channel_plugin,
        )
        config_path = tmp_path / "config.json"
        save_config(config, config_path)
        config = load_config(config_path)
        assert config.channels.show_compaction_notices is True
        section = getattr(config.channels, name)
        [instance] = channel_instance_specs(plugin, section, enabled_only=False)
        assert instance.config.get("showCompactionNotices") is expected
        assert "show_compaction_notices" not in instance.config
        if expected is None:
            assert "showCompactionNotices" not in instance.config
        assert manager._resolve_bool_override(
            instance.config, "show_compaction_notices", True,
        ) is (True if expected is None else expected)


def test_saving_other_qq_settings_does_not_pin_the_global_notice_policy():
    config = Config.model_validate({"channels": {"showCompactionNotices": True}})
    save_channel_config_values(
        config, "qq", {"appId": "a", "secret": "s"}, load_channel_plugin=load_channel_plugin,
    )
    assert config.channels.qq.get("showCompactionNotices") is None


def test_feedback_template_accepts_environment_prefills() -> None:
    root = Path(__file__).resolve().parents[2]
    template = yaml.safe_load((root / ".github/ISSUE_TEMPLATE/bug_report.yml").read_text())
    fields = {field["id"]: field for field in template["body"] if "id" in field}
    for field_id in ("version", "python_version", "os", "channel", "llm_provider"):
        assert fields[field_id]["type"] == "input"
        assert fields[field_id]["validations"]["required"] is True
    for field_id in ("model", "browser", "connection"):
        assert fields[field_id]["type"] == "input"
    assert fields["additional"]["type"] == "textarea"
