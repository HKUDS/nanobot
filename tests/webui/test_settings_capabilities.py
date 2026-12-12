from __future__ import annotations

from typing import Any

import pytest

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
    # query_first no longer coerces native bool/int/float through strings, while preserving explicit null -> "".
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

    # parse_bool and bounded_int handle native JSON primitives directly and reject bool-as-int.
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

    # Domain mutation handlers consume native JSON types directly, including False and camelCase aliases.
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
            "maxDurationSec": 180,
            "maxUploadMb": 25,
        }),
    )
    assert transcription_changed is True
    assert config.transcription.enabled is False
    assert config.transcription.max_duration_sec == 180
    assert config.transcription.max_upload_mb == 25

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
