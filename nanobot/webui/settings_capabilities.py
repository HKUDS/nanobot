from __future__ import annotations

import asyncio
import json
import math
import os
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Callable, TypedDict, cast

from nanobot.agent.tools.web import SEARCH_PROVIDER_OPTIONS
from nanobot.audio.transcription import resolve_transcription_config
from nanobot.audio.transcription_registry import (
    resolve_transcription_provider,
    transcription_provider_names,
)
from nanobot.config.schema import Config
from nanobot.providers.image_generation import (
    get_image_gen_provider,
    image_gen_provider_names,
)
from nanobot.providers.registry import find_by_name
from nanobot.webui.request_settings import (
    parse_request_object,
    redact_request_secrets,
    restore_request_secrets,
    validate_request_config,
)
from nanobot.webui.settings_contracts import (
    QueryParams,
    SettingsRequest,
    SettingsRouteResult,
    WebUISettingsError,
    bounded_int,
    parse_bool,
    query_first,
    query_first_alias,
    query_has_alias,
)
from nanobot.webui.settings_models import (
    OAuthStatusReader,
    mask_secret_hint,
    provider_configured_for_settings,
)
from nanobot.webui.workspaces import (
    read_webui_default_access_mode,
)

if TYPE_CHECKING:
    from nanobot.webui.settings_services import WebUISettingsServices

SettingsOperation = Callable[..., dict[str, Any]]


@dataclass(frozen=True)
class CapabilitySettingsOperations:
    update_web_search: SettingsOperation
    update_image: SettingsOperation
    update_transcription: SettingsOperation
    update_network: SettingsOperation


class CapabilitySettingsPayload(TypedDict):
    web_search: dict[str, Any]
    web: dict[str, Any]
    observability: dict[str, Any]
    image_generation: dict[str, Any]
    transcription: dict[str, Any]


_WEB_SEARCH_PROVIDER_OPTIONS = SEARCH_PROVIDER_OPTIONS
_WEB_SEARCH_PROVIDER_BY_NAME = {
    provider["name"]: provider for provider in _WEB_SEARCH_PROVIDER_OPTIONS
}
_IMAGE_GENERATION_ASPECT_RATIOS = {
    "1:1",
    "3:4",
    "9:16",
    "4:3",
    "16:9",
    "3:2",
    "2:3",
    "21:9",
}


def _image_generation_provider_rows(
    config: Config,
    *,
    oauth_status: OAuthStatusReader,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for name in image_gen_provider_names(config.providers):
        spec = find_by_name(name)
        provider_config = getattr(config.providers, name, None)
        image_provider = get_image_gen_provider(name, provider_config)
        configured = (
            provider_configured_for_settings(spec, provider_config, oauth_status)
            if spec is not None and provider_config is not None
            else bool(provider_config and provider_config.api_base)
        )
        rows.append(
            {
                "name": name,
                "label": spec.label if spec is not None else getattr(provider_config, "display_name", None) or name,
                "uses_images_api": spec is None or name == "custom",
                "configured": configured,
                "auth_type": "oauth" if spec is not None and spec.is_oauth else "api_key",
                "api_key_hint": mask_secret_hint(getattr(provider_config, "api_key", None)),
                "api_base": getattr(provider_config, "api_base", None),
                "default_api_base": (
                    spec.default_api_base if spec and spec.default_api_base else None
                ),
                "models": list(image_provider.model_options) if image_provider else [],
                "default_model": (
                    image_provider.model_options[0]
                    if image_provider and image_provider.model_options
                    else None
                ),
            }
        )
    return rows


def _transcription_provider_rows(config: Config) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for name in transcription_provider_names():
        spec = find_by_name(name)
        provider_config = getattr(config.providers, name, None)
        rows.append(
            {
                "name": name,
                "label": spec.label if spec is not None else name,
                "configured": bool(getattr(provider_config, "api_key", None)),
                "api_key_hint": mask_secret_hint(getattr(provider_config, "api_key", None)),
                "api_base": getattr(provider_config, "api_base", None),
                "default_api_base": (
                    spec.default_api_base if spec and spec.default_api_base else None
                ),
            }
        )
    return rows


def capability_settings_payload(
    config: Config,
    *,
    oauth_status: OAuthStatusReader,
) -> CapabilitySettingsPayload:
    search_config = config.tools.web.search
    image_config = config.tools.image_generation
    transcription = resolve_transcription_config(config)
    search_provider = (
        search_config.provider
        if search_config.provider in _WEB_SEARCH_PROVIDER_BY_NAME
        else "duckduckgo"
    )
    image_providers = _image_generation_provider_rows(config, oauth_status=oauth_status)
    selected_image_provider = next(
        (
            provider
            for provider in image_providers
            if provider["name"] == image_config.provider
        ),
        None,
    )
    return {
        "web_search": {
            "provider": search_provider,
            "api_key_hint": mask_secret_hint(search_config.api_key),
            "base_url": search_config.base_url or None,
            "max_results": search_config.max_results,
            "timeout": search_config.timeout,
            "providers": list(_WEB_SEARCH_PROVIDER_OPTIONS),
        },
        "web": {
            "enable": config.tools.web.enable,
            "use_proxy": config.tools.web.use_proxy,
            "user_agent": config.tools.web.user_agent,
            "search": {
                "max_results": search_config.max_results,
                "timeout": search_config.timeout,
            },
            "fetch": {
                "use_jina_reader": config.tools.web.fetch.use_jina_reader,
            },
        },
        "observability": {
            "provider": "langfuse",
            "configured": bool(
                os.environ.get("LANGFUSE_SECRET_KEY")
                and os.environ.get("LANGFUSE_PUBLIC_KEY")
            ),
            "base_url": os.environ.get("LANGFUSE_BASE_URL")
            or "https://cloud.langfuse.com",
        },
        "image_generation": {
            "enabled": image_config.enabled,
            "provider": image_config.provider,
            "provider_configured": bool(
                selected_image_provider and selected_image_provider["configured"]
            ),
            "model": image_config.model,
            "default_aspect_ratio": image_config.default_aspect_ratio,
            "default_image_size": image_config.default_image_size,
            "max_images_per_turn": image_config.max_images_per_turn,
            "save_dir": image_config.save_dir,
            "request_overrides_supported": True,
            "extra_headers": redact_request_secrets(image_config.extra_headers),
            "extra_body": redact_request_secrets(image_config.extra_body),
            "providers": image_providers,
        },
        "transcription": {
            "enabled": transcription.enabled,
            "provider": transcription.provider,
            "provider_configured": transcription.configured,
            "model": transcription.model,
            "language": transcription.language,
            "max_duration_sec": transcription.max_duration_sec,
            "max_upload_mb": transcription.max_upload_mb,
            "providers": _transcription_provider_rows(config),
        },
    }


def update_network_safety_settings(
    config: Config,
    query: QueryParams,
) -> tuple[bool, str | None]:
    raw_allow = (
        query_first_alias(
            query,
            "webui_allow_local_service_access",
            "webuiAllowLocalServiceAccess",
        )
        or query_first_alias(
            query,
            "allow_local_preview_access",
            "allowLocalPreviewAccess",
        )
    )
    raw_default_access_mode = query_first_alias(
        query,
        "webui_default_access_mode",
        "webuiDefaultAccessMode",
    )
    if raw_allow is None and raw_default_access_mode is None:
        raise WebUISettingsError(
            "webui_allow_local_service_access or webui_default_access_mode is required"
        )

    changed = False
    if raw_allow is not None:
        allow_local = parse_bool(raw_allow, "webui_allow_local_service_access")
        if config.tools.webui_allow_local_service_access != allow_local:
            config.tools.webui_allow_local_service_access = allow_local
            changed = True

    default_access_mode: str | None = None
    if raw_default_access_mode is not None:
        default_access_mode = raw_default_access_mode.strip().lower()
        if default_access_mode == "restricted":
            default_access_mode = "default"
        if default_access_mode not in {"default", "full"}:
            raise WebUISettingsError(
                "webui_default_access_mode must be default or full"
            )
    return changed, default_access_mode


def update_web_search_settings(config: Config, query: QueryParams) -> tuple[bool, bool]:
    provider_name = (query_first(query, "provider") or "").strip().lower()
    provider_option = _WEB_SEARCH_PROVIDER_BY_NAME.get(provider_name)
    if provider_option is None:
        raise WebUISettingsError("unknown web search provider")

    web = config.tools.web
    before = web.model_copy(deep=True)
    search = web.search
    search.provider = provider_name

    credential = provider_option["credential"]
    if credential == "none":
        search.api_key = search.base_url = ""
    elif credential == "base_url":
        base_url = query_first_alias(query, "base_url", "baseUrl")
        base_url = base_url.strip() if base_url is not None else None
        if not base_url and before.search.provider == provider_name:
            base_url = before.search.base_url
        if not base_url:
            raise WebUISettingsError("base_url is required")
        search.base_url = base_url
        search.api_key = ""
    elif credential in {"api_key", "optional_api_key"}:
        raw_api_key = query_first_alias(query, "api_key", "apiKey")
        api_key = raw_api_key.strip() if raw_api_key is not None else None
        if api_key is None and before.search.provider == provider_name:
            api_key = before.search.api_key
        if credential == "api_key" and not api_key:
            raise WebUISettingsError("api_key is required")
        search.api_key = api_key or ""
        search.base_url = ""
    else:
        raise WebUISettingsError("unknown web search credential type")

    max_results = query_first_alias(query, "max_results", "maxResults")
    if max_results is not None:
        search.max_results = bounded_int(max_results, "max_results", 1, 10)

    timeout = query_first(query, "timeout")
    if timeout is not None:
        search.timeout = bounded_int(timeout, "timeout", 1, 120)

    use_jina_reader = query_first_alias(query, "use_jina_reader", "useJinaReader")
    if use_jina_reader is not None:
        web.fetch.use_jina_reader = parse_bool(use_jina_reader, "use_jina_reader")

    # MST-specific fields: mstEngines and mstWeights
    if provider_name == "mst":
        raw_engines = query_first_alias(query, "mst_engines", "mstEngines")
        if raw_engines is not None:
            try:
                parsed_engines: object = json.loads(raw_engines)
            except json.JSONDecodeError as exc:
                raise WebUISettingsError(f"Invalid mst_engines JSON: {exc}") from None
            if not isinstance(parsed_engines, list):
                raise WebUISettingsError("mst_engines must be a JSON array of strings")
            engines: list[str] = []
            for item in cast(list[object], parsed_engines):
                if not isinstance(item, str) or not item.strip():
                    raise WebUISettingsError("mst_engines must be a JSON array of non-empty strings")
                engines.append(item.strip())
            search.mst_engines = engines

        raw_weights = query_first_alias(query, "mst_weights", "mstWeights")
        if raw_weights is not None:
            try:
                parsed_weights: object = json.loads(raw_weights)
            except json.JSONDecodeError as exc:
                raise WebUISettingsError(f"Invalid mst_weights JSON: {exc}") from None
            if not isinstance(parsed_weights, dict):
                raise WebUISettingsError("mst_weights must be a JSON object with numeric values")
            weights: dict[str, float] = {}
            for key, value in cast(dict[object, object], parsed_weights).items():
                if (
                    not isinstance(value, (int, float))
                    or isinstance(value, bool)
                    or not math.isfinite(value)
                ):
                    raise WebUISettingsError("mst_weights must be a JSON object with numeric values")
                weights[str(key)] = float(value)
            search.mst_weights = weights
    return web != before, web.fetch != before.fetch


def update_image_generation_settings(
    config: Config,
    query: QueryParams,
    *,
    oauth_status: OAuthStatusReader,
) -> bool:
    image_config = config.tools.image_generation
    before = image_config.model_copy(deep=True)

    provider_name = query_first(query, "provider")
    if provider_name is not None:
        provider_name = provider_name.strip()
        if provider_name.lower() in image_gen_provider_names():
            provider_name = provider_name.lower()
        if not provider_name:
            raise WebUISettingsError("image generation provider is required")
        if get_image_gen_provider(provider_name, getattr(config.providers, provider_name, None)) is None:
            raise WebUISettingsError("unknown image generation provider")
        if image_config.provider != provider_name:
            image_config.provider = provider_name
            image_config.extra_headers = None
            image_config.extra_body = None

    overrides = {
        snake: restore_request_secrets(
            parse_request_object(query, snake, camel), getattr(image_config, snake),
        )
        for snake, camel in (("extra_headers", "extraHeaders"), ("extra_body", "extraBody"))
        if query_has_alias(query, snake, camel)
    }
    validated = validate_request_config(None, overrides)
    for field in overrides:
        setattr(image_config, field, getattr(validated, field))

    enabled = query_first(query, "enabled")
    if enabled is not None:
        image_config.enabled = parse_bool(enabled, "enabled")

    model = query_first(query, "model")
    if model is not None:
        model = model.strip()
        if not model:
            raise WebUISettingsError("image generation model is required")
        if len(model) > 200:
            raise WebUISettingsError("image generation model is too long")
        image_config.model = model

    default_aspect_ratio = query_first_alias(
        query,
        "default_aspect_ratio",
        "defaultAspectRatio",
    )
    if default_aspect_ratio is not None:
        default_aspect_ratio = default_aspect_ratio.strip()
        if default_aspect_ratio not in _IMAGE_GENERATION_ASPECT_RATIOS:
            raise WebUISettingsError("unsupported image generation aspect ratio")
        image_config.default_aspect_ratio = default_aspect_ratio

    default_image_size = query_first_alias(
        query,
        "default_image_size",
        "defaultImageSize",
    )
    if default_image_size is not None:
        default_image_size = default_image_size.strip()
        if not default_image_size:
            raise WebUISettingsError("default image size is required")
        if len(default_image_size) > 32 or not all(
            char.isascii() and (char.isalnum() or char in {"x", "X", ":", "-", "_"})
            for char in default_image_size
        ):
            raise WebUISettingsError("unsupported image generation size")
        image_config.default_image_size = default_image_size

    max_images_per_turn = query_first_alias(
        query,
        "max_images_per_turn",
        "maxImagesPerTurn",
    )
    if max_images_per_turn is not None:
        image_config.max_images_per_turn = bounded_int(max_images_per_turn, "max_images_per_turn", 1, 8)

    if image_config.enabled:
        selected_provider = next(
            (
                provider
                for provider in _image_generation_provider_rows(
                    config,
                    oauth_status=oauth_status,
                )
                if provider["name"] == image_config.provider
            ),
            None,
        )
        if not selected_provider or not selected_provider["configured"]:
            raise WebUISettingsError("image generation provider is not configured")
    return image_config != before


def update_transcription_settings(config: Config, query: QueryParams) -> bool:
    transcription = config.transcription
    before = transcription.model_copy()

    enabled = query_first(query, "enabled")
    if enabled is not None:
        transcription.enabled = parse_bool(enabled, "enabled")

    provider = query_first(query, "provider")
    if provider is not None:
        provider = provider.strip().lower()
        provider_spec = resolve_transcription_provider(provider)
        if provider_spec is None:
            raise WebUISettingsError("unknown transcription provider")
        transcription.provider = provider_spec.name

    model = query_first(query, "model")
    if model is not None:
        model = model.strip() or None
        if model is not None and len(model) > 200:
            raise WebUISettingsError("transcription model is too long")
        transcription.model = model

    language = query_first(query, "language")
    if language is not None:
        language = language.strip().lower() or None
        if language is not None and not re.fullmatch(r"[a-z]{2,3}", language):
            raise WebUISettingsError(
                "transcription language must be 2-3 lowercase letters"
            )
        transcription.language = language

    max_duration_sec = query_first_alias(query, "max_duration_sec", "maxDurationSec")
    if max_duration_sec is not None:
        transcription.max_duration_sec = bounded_int(max_duration_sec, "max_duration_sec", 1, 600)

    max_upload_mb = query_first_alias(query, "max_upload_mb", "maxUploadMb")
    if max_upload_mb is not None:
        transcription.max_upload_mb = bounded_int(max_upload_mb, "max_upload_mb", 1, 100)
    return transcription != before


def network_safety_payload(config: Config) -> dict[str, Any]:
    """Return the network-related fields embedded in the advanced DTO."""
    return {
        "webui_allow_local_service_access": config.tools.webui_allow_local_service_access,
        "allow_local_preview_access": config.tools.webui_allow_local_service_access,
        "webui_default_access_mode": read_webui_default_access_mode(),
        "private_service_protection_enabled": True,
        "ssrf_whitelist_count": len(config.tools.ssrf_whitelist),
    }


class CapabilitySettingsHandler:
    """Handle capability commands after transport authentication and decoding."""

    def __init__(self, settings: WebUISettingsServices) -> None:
        self.settings = settings

    async def handle(
        self,
        action: str,
        request: SettingsRequest,
        operations: CapabilitySettingsOperations,
    ) -> SettingsRouteResult:
        mutation = {
            "web-search-update": operations.update_web_search,
            "transcription-update": operations.update_transcription,
            "network-update": operations.update_network,
            "image-update": operations.update_image,
        }.get(action)
        if mutation is None:
            return SettingsRouteResult.failure(404, "unknown settings action")

        try:
            payload = await asyncio.to_thread(self.settings.mutate, mutation, request.query)
        except WebUISettingsError as exc:
            return SettingsRouteResult.failure(exc.status, exc.message)
        return SettingsRouteResult.success(payload, decorate_restart=True)
