"""Stable compatibility facade for WebUI settings.

The gateway owns serialization and the explicit config path. Business DTOs,
validation, and updates live in the model/provider, capability, and system
domains; this module preserves the established Python and HTTP-facing seams.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast

import httpx
from pydantic import ValidationError

from nanobot import __version__
from nanobot.config.loader import get_config_path, load_config, save_config
from nanobot.config.schema import Config
from nanobot.webui import settings_capabilities as capabilities
from nanobot.webui import settings_contracts as contracts
from nanobot.webui import settings_models as models
from nanobot.webui import settings_runtime as runtime
from nanobot.webui import settings_system as system
from nanobot.webui.settings_contracts import QueryParams, WebUISettingsError
from nanobot.webui.workspaces import write_webui_default_access_mode

if TYPE_CHECKING:
    from nanobot.webui.settings_services import WebUIOAuthFlowRegistry

RuntimeSurface = Literal["browser", "native"]

# Preserve established direct imports of focused helpers.
_query_first = contracts.query_first
_oauth_provider_status = models.oauth_provider_status


_NATIVE_CAPABILITIES = ("can_restart_engine", "can_open_logs", "can_export_diagnostics")
_RESTART_BEHAVIOR_BY_SECTION = {
    "appearance": "none",
    "models": "none",
    "providers": "none",
    "runtime": "engineRestart",
    "browser": "engineRestart",
    "image": "engineRestart",
    "apps": "engineRestart",
    "advanced": "appRestart",
}


def _load_settings_config(config_path: Path | None) -> Config:
    return load_config(config_path) if config_path is not None else load_config()


def _save_settings_config(config: Config, config_path: Path | None) -> None:
    try:
        Config.model_validate(config.model_dump(mode="json", by_alias=True))
    except ValidationError as exc:
        error = exc.errors(include_input=False, include_url=False)[0]
        location = ".".join(str(part) for part in error["loc"])
        detail = f"{location}: {error['msg']}" if location else error["msg"]
        raise WebUISettingsError(detail) from None
    if config_path is None:
        save_config(config)
    else:
        save_config(config, config_path)


def _settings_config_path(config_path: Path | None) -> Path:
    return config_path if config_path is not None else get_config_path()


def _normalize_surface(surface: str | None) -> RuntimeSurface:
    return "native" if surface in {"native", "desktop"} else "browser"


def runtime_capabilities(
    surface: str | None = "browser",
    overrides: dict[str, Any] | None = None,
) -> dict[str, bool]:
    native = _normalize_surface(surface) == "native"
    result: dict[str, bool] = {key: native for key in _NATIVE_CAPABILITIES}
    for key, value in (overrides or {}).items():
        if key in result:
            result[key] = bool(value)
    return result


def restart_behavior_by_section() -> dict[str, str]:
    return dict(_RESTART_BEHAVIOR_BY_SECTION)


def decorate_settings_payload(
    payload: dict[str, Any],
    *,
    surface: str | None = "browser",
    runtime_capability_overrides: dict[str, Any] | None = None,
    restart_required_sections: list[str] | None = None,
    apply_state: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Attach runtime-surface metadata without changing the core settings shape."""
    surface_value = _normalize_surface(surface)
    sections = restart_required_sections
    if sections is None:
        raw_sections: object = payload.get("restart_required_sections") or []
        sections = [
            section
            for section in cast(Iterable[object], raw_sections)
            if isinstance(section, str)
        ]
    sections = sorted(dict.fromkeys(sections))
    result = dict(payload)
    result["surface"] = surface_value
    result["runtime_surface"] = surface_value
    result["runtime_capabilities"] = runtime_capabilities(
        surface_value,
        runtime_capability_overrides,
    )
    result["restart_behavior_by_section"] = restart_behavior_by_section()
    result["restart_required_sections"] = sections
    if sections:
        result["requires_restart"] = True
    else:
        result["requires_restart"] = bool(result.get("requires_restart", False))
    result["apply_state"] = apply_state or {
        "status": "pending" if result["requires_restart"] else "idle",
        "sections": sections,
    }
    return result


def settings_payload(
    *,
    requires_restart: bool = False,
    surface: str | None = "browser",
    runtime_capability_overrides: dict[str, Any] | None = None,
    restart_required_sections: list[str] | None = None,
    apply_state: dict[str, Any] | None = None,
    config_path: Path | None = None,
    include_usage: bool = False,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    payload: dict[str, Any] = {
        **models.model_settings_payload(
            config,
            oauth_status=_oauth_provider_status,
        ),
        **capabilities.capability_settings_payload(
            config,
            oauth_status=_oauth_provider_status,
        ),
        **system.system_settings_payload(
            config,
            config_path=_settings_config_path(config_path),
            version=__version__,
            include_usage=include_usage,
        ),
        "requires_restart": requires_restart,
    }
    return decorate_settings_payload(
        payload,
        surface=surface,
        runtime_capability_overrides=runtime_capability_overrides,
        restart_required_sections=restart_required_sections,
        apply_state=apply_state,
    )


def settings_usage_payload(
    *, config_path: Path | None = None, details: bool = False,
) -> dict[str, Any]:
    return system.settings_usage_payload(_load_settings_config(config_path), details=details)


def _updated_settings(
    config: Config, config_path: Path | None, changed: bool, *, requires_restart: bool | None = None,
) -> dict[str, Any]:
    if changed:
        _save_settings_config(config, config_path)
    if requires_restart is None:
        return settings_payload(config_path=config_path)
    return settings_payload(requires_restart=requires_restart, config_path=config_path)


def update_agent_settings(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    model_changed = models.update_agent_model_settings(
        config,
        query,
        oauth_status=_oauth_provider_status,
    )
    system_changed, restart_required = system.update_agent_system_settings(config, query)
    return _updated_settings(config, config_path, model_changed or system_changed, requires_restart=restart_required)


def create_model_configuration(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    name = models.create_model_configuration(
        config,
        query,
        oauth_status=_oauth_provider_status,
    )
    if _query_first(query, "append_to_order") == "true":
        models.append_model_call_order(config, name, oauth_status=_oauth_provider_status)
    _save_settings_config(config, config_path)
    payload = settings_payload(
        config_path=config_path, include_usage=_query_first(query, "include_usage") != "false",
    )
    payload["created_model_preset"] = name
    return payload


def update_model_configuration(
    query: QueryParams,
    *,
    config_path: Path | None = None,
    rename_model_preset: Callable[[str, str], int] | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    names_before = set(config.model_presets)
    changed = models.update_model_configuration(
        config,
        query,
        oauth_status=_oauth_provider_status,
    )
    if changed:
        removed = names_before - set(config.model_presets)
        added = set(config.model_presets) - names_before
        rename = (
            (next(iter(removed)), next(iter(added)))
            if len(removed) == len(added) == 1
            else None
        )
        if rename is not None and rename_model_preset is not None:
            rename_model_preset(*rename)
            try:
                _save_settings_config(config, config_path)
            except BaseException:
                rename_model_preset(rename[1], rename[0])
                raise
        else:
            _save_settings_config(config, config_path)
    return settings_payload(
        config_path=config_path, include_usage=_query_first(query, "include_usage") != "false",
    )


def update_model_call_order(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    changed = models.update_model_call_order(config, query, oauth_status=_oauth_provider_status)
    return _updated_settings(config, config_path, changed)


def migrate_model_configurations(
    _query: QueryParams | None = None,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    changed = models.migrate_model_configurations(config, oauth_status=_oauth_provider_status)
    return _updated_settings(config, config_path, changed)


def delete_model_configuration(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    models.delete_model_configuration(config, query)
    _save_settings_config(config, config_path)
    return settings_payload(config_path=config_path)


def create_provider_settings(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    provider_key = models.create_provider_settings(config, query)
    _save_settings_config(config, config_path)
    payload = settings_payload(config_path=config_path)
    payload["created_provider"] = provider_key
    return payload


def update_provider_settings(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    changed, restart_required = models.update_provider_settings(config, query)
    return _updated_settings(config, config_path, changed, requires_restart=restart_required)


def model_api_resolution_payload(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    return models.model_api_resolution_payload(_load_settings_config(config_path), query)


def provider_models_payload(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    return models.provider_models_payload(
        _load_settings_config(config_path),
        query,
        http_get=httpx.get,
    )


def provider_connection_test_payload(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    return models.provider_connection_test_payload(
        _load_settings_config(config_path),
        query,
        http_get=httpx.get,
    )


def login_oauth_provider(
    query: QueryParams,
    *,
    oauth_flows: WebUIOAuthFlowRegistry,
    config_path: Path | None = None,
) -> dict[str, Any]:
    return models.login_oauth_provider(
        _load_settings_config(config_path),
        query,
        oauth_flows=oauth_flows,
        config_path=config_path,
    )


def complete_oauth_provider(
    query: QueryParams,
    authorization_response: str | None = None,
    *,
    oauth_flows: WebUIOAuthFlowRegistry,
    config_path: Path | None = None,
) -> dict[str, Any]:
    return models.complete_oauth_provider(
        query,
        authorization_response,
        oauth_flows=oauth_flows,
        config_path=config_path,
        settings_payload=settings_payload,
    )


def logout_oauth_provider(
    query: QueryParams,
    *,
    oauth_flows: WebUIOAuthFlowRegistry,
    config_path: Path | None = None,
) -> dict[str, Any]:
    return models.logout_oauth_provider(
        query,
        oauth_flows=oauth_flows,
        config_path=config_path,
        settings_payload=settings_payload,
    )


def update_network_safety_settings(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    changed, default_access_mode = capabilities.update_network_safety_settings(
        config,
        query,
    )
    if changed:
        _save_settings_config(config, config_path)
    if default_access_mode is not None:
        try:
            write_webui_default_access_mode(default_access_mode)
        except ValueError as exc:
            raise WebUISettingsError(str(exc)) from exc
    return settings_payload(requires_restart=changed, config_path=config_path)


def update_web_search_settings(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    changed, restart_required = capabilities.update_web_search_settings(config, query)
    return _updated_settings(config, config_path, changed, requires_restart=restart_required)


def update_image_generation_settings(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    changed = capabilities.update_image_generation_settings(
        config,
        query,
        oauth_status=_oauth_provider_status,
    )
    return _updated_settings(config, config_path, changed, requires_restart=changed)


def update_transcription_settings(
    query: QueryParams,
    *,
    config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    changed = capabilities.update_transcription_settings(config, query)
    return _updated_settings(config, config_path, changed)


def update_runtime_config_settings(
    values: dict[str, Any], *, local_browser: bool = False, config_path: Path | None = None,
) -> dict[str, Any]:
    config = _load_settings_config(config_path)
    changed = runtime.update_runtime_config(config, values, local_browser=local_browser)
    return _updated_settings(config, config_path, changed, requires_restart=changed)
