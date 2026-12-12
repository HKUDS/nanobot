"""Model and provider settings domain logic.

This module owns model/provider DTO construction, validation, configuration
updates, model discovery, and OAuth workflows. It deliberately has no
dependency on the WebSocket transport.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import re
import time
from dataclasses import dataclass
from datetime import date, datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, NotRequired, TypedDict, cast

import httpx

from nanobot.config.loader import resolve_config_env_vars
from nanobot.config.schema import (
    AgentDefaults,
    Config,
    FallbackCandidate,
    ModelAPIConfig,
    ModelPresetConfig,
    ProviderConfig,
)
from nanobot.providers.endpoints import PROVIDER_ENDPOINTS, ProviderEndpoint
from nanobot.providers.image_generation import get_image_gen_provider
from nanobot.providers.model_options import (
    CODEX_ULTRAFAST_MODELS,
    CodexFastMode,
    codex_supports_ultrafast,
)
from nanobot.providers.oauth_model_catalog import (
    get_oauth_model_catalog,
    invalidate_oauth_model_catalog,
)
from nanobot.providers.registry import (
    KIMI_K3_MODELS,
    PROVIDERS,
    ProviderModelSpec,
    ProviderSpec,
    create_dynamic_spec,
    find_by_name,
)
from nanobot.providers.request_overrides import apply_request_overrides, isolate_request_overrides
from nanobot.providers.routing import resolve_automatic_model_api, resolve_model_api
from nanobot.runtime_admission import RuntimeAdmission
from nanobot.security.network import pin_resolved_url_dns, resolve_url_target
from nanobot.webui import provider_connection, request_settings
from nanobot.webui.settings_contracts import (
    QueryParams,
    SettingsRequest,
    SettingsRouteResult,
    WebUISettingsError,
    parameter_json,
    parameter_value,
    parse_bool,
    query_first,
    query_first_alias,
    query_has_alias,
)
from nanobot.webui.settings_model_oauth import (
    OAuthProviderAdapter,
    oauth_provider_adapter,
)
from nanobot.webui.settings_model_oauth import (
    oauth_provider_status as oauth_provider_status,
)

if TYPE_CHECKING:
    from nanobot.webui.settings_services import (
        WebUIOAuthFlowRegistry,
        WebUISettingsServices,
    )

OAuthStatusReader = Callable[[Any], dict[str, Any]]
SettingsPayloadBuilder = Callable[..., dict[str, Any]]
HttpGet = Callable[..., httpx.Response]
SettingsOperation = Callable[..., dict[str, Any]]


@dataclass(frozen=True)
class ModelSettingsOperations:
    update_agent: SettingsOperation
    create_model: SettingsOperation
    update_model: SettingsOperation
    delete_model: SettingsOperation
    migrate_models: SettingsOperation
    update_call_order: SettingsOperation
    update_provider: SettingsOperation
    create_provider: SettingsOperation
    test_provider: SettingsOperation
    provider_models: SettingsOperation
    model_api: SettingsOperation
    oauth_login: SettingsOperation
    oauth_complete: SettingsOperation
    oauth_logout: SettingsOperation


class ModelSettingsPayload(TypedDict):
    agent: dict[str, Any]
    model_presets: list[dict[str, Any]]
    model_call_order: list[str]
    model_call_order_editable: bool
    image_fallback_configured: bool
    model_configuration_migratable: bool
    model_api_resolution_supported: bool
    provider_api_configuration_supported: bool
    model_request_overrides_supported: bool
    providers: list[dict[str, Any]]


class ProviderModelMetadataPayload(TypedDict, total=False):
    max_output_tokens: int
    input_modalities: list[str]
    output_modalities: list[str]
    reasoning_efforts: list[str]
    default_reasoning_effort: str


class ProviderModelRowPayload(ProviderModelMetadataPayload):
    id: str
    label: str | None
    owned_by: str | None
    context_window: int | None
    description: NotRequired[str]


_MODEL_CONFIGURATION_SLUG_RE = re.compile(r"[^a-z0-9_-]+")
_ENV_REF_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")
_PROVIDER_STRUCTURED_FIELDS = ("extra_headers", "extra_body", "extra_query")


def _provider_config_updates(
    query: QueryParams, *, ignore_retired_api_type: bool = False,
) -> dict[str, Any]:
    if not ignore_retired_api_type and query_has_alias(query, "api_type", "apiType"):
        raise WebUISettingsError(
            "This client sent the retired apiType setting. Update the client or use the WebUI "
            "served by the gateway to save the provider settings."
        )
    updates: dict[str, Any] = {}
    string_fields = (
        ("api_key", "apiKey"),
        ("api_base", "apiBase"),
        ("thinking_style", "thinkingStyle"),
        ("region", "region"),
        ("profile", "profile"),
        ("display_name", "displayName"),
    )
    for snake, camel in string_fields:
        if query_has_alias(query, snake, camel):
            value = (query_first_alias(query, snake, camel) or "").strip()
            updates[snake] = value or None

    if query_has_alias(query, "use_proxy", "useProxy"):
        updates["use_proxy"] = parse_bool(query_first_alias(query, "use_proxy", "useProxy") or "", "use_proxy")

    for snake, camel in (
        ("extra_headers", "extraHeaders"),
        ("extra_body", "extraBody"),
        ("extra_query", "extraQuery"),
    ):
        if query_has_alias(query, snake, camel):
            updates[snake] = request_settings.parse_request_object(query, snake, camel)
    if query_has_alias(query, "api", "api"):
        try:
            updates["api"] = parameter_json(query, "api")
        except ValueError as exc:
            raise WebUISettingsError("api must declare supportedApis and a preferredApi from that list") from exc
    return updates


def mask_secret_hint(secret: str | None) -> str | None:
    if not secret:
        return None
    if len(secret) <= 8:
        return "••••"
    return f"{secret[:4]}••••{secret[-4:]}"


class _UnresolvedEnvError(ValueError):
    """Raised when a persisted setting contains an unset or empty ${VAR} reference."""


def _resolve_env_placeholders(value: str | None) -> str | None:
    if not value:
        return None
    missing = tuple(
        dict.fromkeys(
            name for name in _ENV_REF_RE.findall(value) if name not in os.environ
        )
    )
    if missing:
        joined = ", ".join(missing)
        label = "Environment variable" if len(missing) == 1 else "Environment variables"
        verb = "is" if len(missing) == 1 else "are"
        raise _UnresolvedEnvError(f"{label} {joined} {verb} not set.")
    resolved = _ENV_REF_RE.sub(lambda match: os.environ[match.group(1)], value).strip()
    return resolved or None


def provider_requires_api_key(spec: Any) -> bool:
    if spec.name == "azure_openai":
        return False
    if spec.is_oauth:
        return False
    if spec.is_local or spec.is_direct:
        return False
    return True


def provider_requires_api_base(spec: Any) -> bool:
    if spec.name == "azure_openai":
        return True
    return bool(spec.backend == "openai_compat" and spec.is_direct and not spec.default_api_base)


def provider_configured_for_settings(
    spec: Any,
    provider_config: Any,
    oauth_status: OAuthStatusReader,
) -> bool:
    if spec.is_oauth:
        return bool(oauth_status(spec)["configured"])
    if provider_requires_api_base(spec):
        return bool(provider_config.api_base)
    if provider_requires_api_key(spec):
        return bool(provider_config.api_key)
    return bool(
        provider_config.api_key
        or provider_config.api_base
        or getattr(provider_config, "region", None)
        or getattr(provider_config, "profile", None)
    )


def _dynamic_provider_items(config: Config) -> list[tuple[str, ProviderConfig]]:
    model_extra = config.providers.model_extra or {}
    return [
        (name, provider_config)
        for name, provider_config in model_extra.items()
        if isinstance(provider_config, ProviderConfig)
    ]


def resolve_settings_provider(
    config: Config,
    provider_name: str,
) -> tuple[ProviderSpec, str, ProviderConfig] | None:
    spec = find_by_name(provider_name)
    if spec is not None:
        provider_config = getattr(config.providers, spec.name, None)
        if isinstance(provider_config, ProviderConfig):
            return spec.for_connection(provider_config), spec.name, provider_config
        return None

    normalized = provider_name.replace("-", "_")
    for extra_name, provider_config in _dynamic_provider_items(config):
        if provider_name == extra_name or normalized == extra_name.replace("-", "_"):
            return (
                create_dynamic_spec(
                    extra_name,
                    display_name=provider_config.display_name or "",
                    thinking_style=provider_config.thinking_style or "",
                ),
                extra_name,
                provider_config,
            )
    return None


def _provider_advanced_field_names(spec: ProviderSpec) -> list[str]:
    fields: list[str] = []
    if spec.backend in {"openai_compat", "anthropic"}:
        fields.append("extra_headers")
    if spec.backend in {"openai_compat", "anthropic", "bedrock", "openai_codex", "xai_grok"}:
        fields.append("extra_body")
    if spec.backend in {"openai_compat", "anthropic"}:
        fields.extend(("extra_query", "use_proxy"))
    adapter = oauth_provider_adapter(spec)
    if adapter is not None and adapter.supports_proxy and "use_proxy" not in fields:
        fields.append("use_proxy")
    if spec.backend == "bedrock":
        fields.extend(("region", "profile"))
    if spec.is_named_custom:
        fields.append("thinking_style")
    return fields


# A shared picker entry can address several independently stored connections.
_PLAN_FAMILIES = {
    "opencode": ("OpenCode", "Zen"),
    "opencode_go": ("OpenCode", "Go"),
    "byteplus": ("BytePlus", ""),
    "byteplus_coding_plan": ("BytePlus", ""),
    "volcengine": ("VolcEngine", ""),
    "volcengine_coding_plan": ("VolcEngine", ""),
}


def _requires_endpoint_selection(spec: ProviderSpec) -> bool:
    return spec.name in PROVIDER_ENDPOINTS and spec.name not in {"mistral", "assemblyai"}


def _provider_settings_row(
    name: str,
    spec: ProviderSpec,
    provider_config: ProviderConfig,
    oauth_status_reader: OAuthStatusReader,
) -> dict[str, Any]:
    oauth_status = oauth_status_reader(spec) if spec.is_oauth else None
    request_apis = (
        provider_config.api.supported_apis
        if provider_config.api is not None and spec.is_direct else spec.request_apis
    )
    row = {
        "name": name,
        "label": spec.label,
        "is_custom": spec.is_named_custom,
        "configured": (
            bool(oauth_status["configured"])
            if oauth_status is not None
            else provider_configured_for_settings(spec, provider_config, oauth_status_reader)
        ),
        "auth_type": "oauth" if spec.is_oauth else "api_key",
        "is_inference_platform": spec.is_inference_platform,
        "api_key_required": provider_requires_api_key(spec),
        "connection_test_supported": provider_connection.supports_connection_test(spec),
        "api_key_hint": mask_secret_hint(provider_config.api_key),
        "api_base": provider_config.api_base,
        "default_api_base": spec.default_api_base or None,
        "model_selectable": not spec.is_transcription_only,
        "model_catalog": model_catalog_kind(spec),
        "request_apis": list(request_apis),
        "adapter_request_apis": list(spec.request_apis),
        "api": provider_config.api.model_dump(mode="json") if provider_config.api else None,
        "provider_api_configurable": spec.provider_api_configurable,
        "model_api_configurable": len(request_apis) > 1,
        "codex_fast_mode_supported": spec.backend == "openai_codex",
        "advanced_fields": _provider_advanced_field_names(spec),
        "extra_headers": request_settings.redact_request_secrets(provider_config.extra_headers),
        "extra_body": request_settings.redact_request_secrets(provider_config.extra_body),
        "extra_query": request_settings.redact_request_secrets(provider_config.extra_query),
        "thinking_style": provider_config.thinking_style,
        "region": getattr(provider_config, "region", None),
        "profile": getattr(provider_config, "profile", None),
        "use_proxy": provider_config.use_proxy,
    }
    family = _PLAN_FAMILIES.get(spec.settings_alias_for or spec.name)
    endpoints = PROVIDER_ENDPOINTS.get(spec.name)
    if family and not endpoints:
        endpoints = (ProviderEndpoint("", spec.default_api_base, family[1]),)
    if endpoints:
        choices: list[dict[str, Any]] = []
        for endpoint in endpoints:
            aliases = list(endpoint.aliases)
            if spec.backend == "anthropic":
                # The SDK strips /v1 before adding /v1/messages. Recognize both saved forms.
                aliases.extend(f"{base}/v1" for base in (endpoint.api_base, *endpoint.aliases))
            choices.append({
                "region": endpoint.region,
                "plan": endpoint.plan,
                "api_base": endpoint.api_base,
                "aliases": aliases,
            })
        presets: dict[str, Any] = {
            "choices": choices,
            "require_selection": _requires_endpoint_selection(spec),
        }
        if family:
            presets["family"] = family[0]
        elif spec.name in {"minimax", "minimax_anthropic"}:
            presets.update(
                family="MiniMax",
                protocol="Anthropic" if spec.backend == "anthropic" else "OpenAI",
                recommended=spec.backend == "anthropic",
            )
        row["endpoint_presets"] = presets
    if spec.backend == "openai_codex":
        row["codex_ultrafast_models"] = list(CODEX_ULTRAFAST_MODELS)
    if oauth_status is not None:
        row["oauth_account"] = oauth_status["account"]
        row["oauth_expires_at"] = oauth_status["expires_at"]
        row["oauth_login_supported"] = oauth_status["login_supported"]
    return row


def _provider_settings_rows(
    config: Config,
    selected_provider: str | None,
    oauth_status: OAuthStatusReader,
) -> list[dict[str, Any]]:
    aliases: dict[str, list[Any]] = {}
    for spec in PROVIDERS:
        if spec.settings_alias_for:
            aliases.setdefault(spec.settings_alias_for, []).append(spec)

    rows: list[dict[str, Any]] = []
    for canonical in PROVIDERS:
        if canonical.settings_alias_for:
            continue
        candidates = [canonical, *aliases.get(canonical.name, [])]
        chosen = next((spec for spec in candidates if spec.name == selected_provider), None)
        if chosen is None:
            chosen = next(
                (
                    spec
                    for spec in candidates
                    if (provider_config := getattr(config.providers, spec.name, None)) is not None
                    and provider_configured_for_settings(spec, provider_config, oauth_status)
                ),
                canonical,
            )
        provider_config = getattr(config.providers, chosen.name, None)
        if provider_config is None:
            continue
        spec = chosen.for_connection(provider_config)
        row = _provider_settings_row(chosen.name, spec, provider_config, oauth_status)
        if spec.name == "minimax":
            row["label"] = "MiniMax (OpenAI)"
        elif not spec.is_named_custom:
            row["label"] = canonical.label
        rows.append(row)
    return rows


def model_catalog_kind(spec: Any) -> str:
    catalog = getattr(spec, "model_catalog", "auto")
    if catalog != "auto":
        return catalog
    if spec.is_transcription_only or spec.is_oauth:
        return "unsupported"
    if spec.backend != "openai_compat":
        return "unsupported"
    if spec.is_local:
        return "local"
    if spec.is_direct:
        return "custom"
    if spec.is_gateway:
        return "catalog"
    return "official"


def _model_id_from_row(row: object) -> str | None:
    if isinstance(row, str):
        return row.strip() or None
    if not isinstance(row, dict):
        return None
    row_mapping = cast(dict[str, object], row)
    for key in ("id", "name", "model"):
        value = row_mapping.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _model_positive_int(value: object) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    return None


def _model_string_values(value: object) -> list[str] | None:
    if not isinstance(value, list):
        return None
    values: list[str] = []
    seen: set[str] = set()
    for item in cast(list[object], value):
        if not isinstance(item, str):
            return None
        normalized = item.strip()
        if normalized and normalized not in seen:
            seen.add(normalized)
            values.append(normalized)
    return values


def _model_context_window(row: object) -> int | None:
    if not isinstance(row, dict):
        return None
    row_mapping = cast(dict[str, object], row)
    for key in (
        "context_window",
        "context_length",
        "max_context_length",
        "max_model_len",
        "max_input_tokens",
    ):
        value = row_mapping.get(key)
        parsed = _model_positive_int(value)
        if parsed is not None:
            return parsed
        if isinstance(value, float) and math.isfinite(value) and value > 0:
            parsed = _model_positive_int(int(value))
            if parsed is not None:
                return parsed
    return None


def _model_shutdown_date(row: object) -> date | None:
    if not isinstance(row, dict):
        return None
    row_mapping = cast(dict[str, object], row)
    raw = row_mapping.get("shutdown_date")
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        return date.fromisoformat(raw.strip())
    except ValueError:
        return None


def _model_catalog_row_active(row: object) -> bool:
    shutdown = _model_shutdown_date(row)
    return shutdown is None or shutdown > datetime.now(timezone.utc).date()


def _model_metadata_payload(
    row: object,
    metadata: ProviderModelSpec | None,
) -> ProviderModelMetadataPayload:
    row_mapping = cast(dict[str, object], row) if isinstance(row, dict) else {}
    effort = row_mapping.get("effort")
    effort_mapping = cast(dict[str, object], effort) if isinstance(effort, dict) else {}
    max_output_tokens = _model_positive_int(row_mapping.get("max_output_tokens"))
    input_modalities = _model_string_values(row_mapping.get("input_modalities"))
    output_modalities = _model_string_values(row_mapping.get("output_modalities"))
    reasoning_efforts = _model_string_values(effort_mapping.get("supported_levels"))
    raw_default = effort_mapping.get("default_level")
    default_effort = raw_default.strip() if isinstance(raw_default, str) else None

    if metadata is not None:
        if max_output_tokens is None:
            max_output_tokens = metadata.max_output_tokens
        if input_modalities is None and metadata.input_modalities:
            input_modalities = list(metadata.input_modalities)
        if output_modalities is None and metadata.output_modalities:
            output_modalities = list(metadata.output_modalities)
        if reasoning_efforts is None and metadata.reasoning_efforts:
            reasoning_efforts = list(metadata.reasoning_efforts)
        elif (
            reasoning_efforts is not None
            and "none" in metadata.reasoning_efforts
            and "none" not in reasoning_efforts
        ):
            # Catalogs may list only enabled thinking levels, not the explicit off control.
            reasoning_efforts = ["none", *reasoning_efforts]
        if default_effort not in (reasoning_efforts or []):
            default_effort = metadata.default_reasoning_effort

    payload: ProviderModelMetadataPayload = {}
    if max_output_tokens is not None:
        payload["max_output_tokens"] = max_output_tokens
    if input_modalities is not None:
        payload["input_modalities"] = input_modalities
    if output_modalities is not None:
        payload["output_modalities"] = output_modalities
    if reasoning_efforts is not None:
        payload["reasoning_efforts"] = reasoning_efforts
        if default_effort and default_effort in reasoning_efforts:
            payload["default_reasoning_effort"] = default_effort
    return payload


def _model_row_payload(
    row: object,
    *,
    spec: ProviderSpec | None = None,
) -> ProviderModelRowPayload | None:
    model_id = _model_id_from_row(row)
    if not model_id:
        return None
    normalized_row: object = row
    if spec is not None and spec.name == "aimlapi_gateway" and isinstance(row, dict):
        row_mapping = cast(dict[str, object], row)
        info = row_mapping.get("info")
        if isinstance(info, dict):
            info_mapping = cast(dict[str, object], info)
            row_mapping = dict(row_mapping)
            if _model_context_window(row_mapping) is None:
                row_mapping["context_window"] = info_mapping.get("contextLength")
            if _model_positive_int(row_mapping.get("max_output_tokens")) is None:
                row_mapping["max_output_tokens"] = info_mapping.get("outputMax")
            if not row_mapping.get("name"):
                row_mapping["name"] = info_mapping.get("name")
            normalized_row = row_mapping
    metadata = spec.model_metadata(model_id) if spec is not None else None
    context_window = _model_context_window(normalized_row)
    if context_window is None and metadata is not None:
        context_window = metadata.context_window
    metadata_payload = _model_metadata_payload(normalized_row, metadata)
    label: str | None = None
    description: str | None = None
    owned_by: str | None = None
    if isinstance(normalized_row, dict):
        row_mapping = cast(dict[str, object], normalized_row)
        raw_label = row_mapping.get("display_name") or row_mapping.get("label") or row_mapping.get("name")
        if isinstance(raw_label, str) and raw_label.strip() and raw_label.strip() != model_id:
            label = raw_label.strip()
        raw_description = row_mapping.get("description")
        if isinstance(raw_description, str) and raw_description.strip():
            description = raw_description.strip()
        raw_owner = row_mapping.get("owned_by") or row_mapping.get("owner") or row_mapping.get("organization")
        if isinstance(raw_owner, str) and raw_owner.strip():
            owned_by = raw_owner.strip()
    payload: ProviderModelRowPayload = {
        "id": model_id,
        "label": label,
        "owned_by": owned_by,
        "context_window": context_window,
        **metadata_payload,
    }
    if description:
        payload["description"] = description
    return payload


def _extract_model_rows(
    body: object,
    *,
    spec: ProviderSpec | None = None,
) -> list[ProviderModelRowPayload]:
    raw_rows = cast(dict[str, object], body).get("data") if isinstance(body, dict) else body
    if not isinstance(raw_rows, list):
        return []
    rows: list[ProviderModelRowPayload] = []
    seen: set[str] = set()
    allowed_types = spec.model_catalog_types if spec is not None else ()
    for raw_row in cast(list[object], raw_rows):
        if not _model_catalog_row_active(raw_row):
            continue
        if allowed_types and isinstance(raw_row, dict):
            model_type = cast(dict[str, object], raw_row).get("type")
            if model_type is not None and model_type not in allowed_types:
                continue
        row = _model_row_payload(cast(object, raw_row), spec=spec)
        if row is None or row["id"] in seen:
            continue
        seen.add(row["id"])
        rows.append(row)
    return rows


def _resolved_provider_api_base(spec: ProviderSpec, raw_api_base: str | None) -> str:
    resolved = _resolve_env_placeholders(raw_api_base)
    if raw_api_base and not resolved:
        raise _UnresolvedEnvError("Configured API base URL resolved to an empty value.")
    return provider_connection.catalog_base(spec, resolved)


def _probe_provider_models_http(
    config: Config,
    spec: ProviderSpec,
    *,
    api_base: str,
    api_key: str | None,
    use_proxy: bool,
    http_get: HttpGet,
    http_error_label: str,
    network_error_label: str,
) -> tuple[str, list[ProviderModelRowPayload], str | None]:
    models_url, headers = provider_connection.models_request(spec, api_base, api_key)

    try:
        proxy = config.network.resolve_proxy(use_proxy)
    except ValueError as exc:
        return "error", [], f"{network_error_label}: {exc}"

    ok, error, resolved_ips = resolve_url_target(
        models_url,
        allow_loopback=config.tools.webui_allow_local_service_access,
        trust_remote_dns=bool(proxy),
    )
    if not ok:
        return "error", [], f"{network_error_label}: {error}"

    try:
        request_kwargs: dict[str, Any] = {
            "headers": headers,
            "timeout": 10.0,
            "follow_redirects": False,
        }
        if proxy:
            request_kwargs.update(proxy=proxy, trust_env=False)
            response = http_get(models_url, **request_kwargs)
        elif resolved_ips:
            with pin_resolved_url_dns(models_url, resolved_ips):
                response = http_get(models_url, **request_kwargs)
        else:
            response = http_get(models_url, **request_kwargs)
        response.raise_for_status()
        return "ok", _extract_model_rows(response.json(), spec=spec), None
    except httpx.HTTPStatusError as exc:
        status = exc.response.status_code
        if status in {401, 403}:
            return (
                "auth_error",
                [],
                f"The provider rejected the configured credential (HTTP {status}).",
            )
        return "error", [], f"{http_error_label} with HTTP {status}."
    except httpx.TimeoutException:
        return "error", [], f"{network_error_label}: request timed out."
    except httpx.ProxyError:
        return "error", [], f"{network_error_label}: proxy connection failed."
    except httpx.HTTPError:
        return "error", [], f"{network_error_label}: network request failed."
    except ValueError:
        return "error", [], f"{network_error_label}: invalid response from provider."


def provider_models_payload(
    config: Config,
    query: QueryParams,
    *,
    http_get: HttpGet,
) -> dict[str, Any]:
    """Fetch an advisory model list without mutating configuration."""
    provider_name = (query_first(query, "provider") or "").strip()
    if not provider_name:
        raise WebUISettingsError("provider is required")

    resolved_provider = resolve_settings_provider(config, provider_name)
    if resolved_provider is None:
        raise WebUISettingsError("unknown provider")
    spec, provider_key, provider_config = resolved_provider

    catalog_kind = model_catalog_kind(spec)
    base_payload: dict[str, Any] = {
        "provider": provider_key,
        "label": spec.label,
        "catalog_kind": catalog_kind,
        "models": [],
        "model_count": 0,
        "message": None,
        "fetched_at": time.time(),
    }
    if catalog_kind == "unsupported":
        return {
            **base_payload,
            "status": "unsupported",
            "message": "Model list is not available for this provider. Type a model ID manually.",
        }
    if catalog_kind == "builtin":
        rows = [
            {
                "id": model.id,
                "label": model.label or None,
                "description": model.description or None,
                "owned_by": spec.label,
                "context_window": model.context_window,
            }
            for model in spec.builtin_models
        ]
        return {
            **base_payload,
            "status": "available",
            "models": rows,
            "model_count": len(rows),
        }
    if catalog_kind == "hybrid":
        proxy = config.network.resolve_proxy(provider_config.use_proxy)
        catalog = get_oauth_model_catalog(
            spec.name, proxy=proxy, refresh=query_first(query, "refresh") == "1",
        )
        rows = [
            {
                "id": model.id,
                "label": model.label or None,
                "description": model.description or None,
                "owned_by": model.owned_by or spec.label,
                "context_window": model.context_window,
                "reasoning_efforts": list(model.reasoning_efforts),
                "supports_backend_search": model.supports_backend_search,
                **({
                    "api": {
                        "supported_apis": list(model.api.supported_apis),
                        "preferred_api": model.api.preferred_api,
                    },
                } if model.api is not None else {}),
            }
            for model in catalog.models
        ]
        return {
            **base_payload,
            "status": "available",
            "source": catalog.source,
            "error_kind": catalog.error_kind,
            "models": rows,
            "model_count": len(rows),
            "message": catalog.message,
            "fetched_at": catalog.fetched_at,
        }

    try:
        api_base = _resolved_provider_api_base(spec, provider_config.api_base)
    except _UnresolvedEnvError as exc:
        return {**base_payload, "status": "error", "message": str(exc)}
    if not api_base:
        return {
            **base_payload,
            "status": "missing_api_base",
            "message": "Configure an API base URL to load models.",
        }

    try:
        api_key = _resolve_env_placeholders(provider_config.api_key)
    except _UnresolvedEnvError as exc:
        return {**base_payload, "status": "error", "message": str(exc)}
    if provider_requires_api_key(spec) and not api_key:
        return {
            **base_payload,
            "status": "not_configured",
            "message": "Configure this provider before loading models.",
        }

    probe_status, rows, message = _probe_provider_models_http(
        config,
        spec,
        api_base=api_base,
        api_key=api_key,
        use_proxy=provider_config.use_proxy,
        http_get=http_get,
        http_error_label="Model list request failed",
        network_error_label="Could not load models",
    )
    if probe_status != "ok":
        return {**base_payload, "status": probe_status, "message": message}
    return {
        **base_payload,
        "status": "available",
        "models": rows,
        "model_count": len(rows),
    }


def _reuses_endpoint_credentials(
    spec: ProviderSpec,
    saved: ProviderConfig,
    draft: ProviderConfig,
    submitted: dict[str, Any],
    *,
    testing: bool = False,
) -> bool:
    """A different destination must not inherit credentials from the old one."""
    if "api_base" not in submitted:
        return False
    current_base = provider_connection.catalog_base(spec, saved.api_base)
    if provider_connection.catalog_base(spec, draft.api_base) == current_base:
        return False
    if draft.api_key and (
        draft.api_key != submitted.get("api_key")
        or "••••" in draft.api_key
        or (draft.api_key == saved.api_key and _ENV_REF_RE.search(draft.api_key))
    ):
        return True
    # A read-only probe sends headers and query parameters but no request body.
    fields = ("extra_headers", "extra_query") if testing else _PROVIDER_STRUCTURED_FIELDS
    for field in fields:
        value = getattr(draft, field)
        if not value:
            continue
        if getattr(saved, field) and _ENV_REF_RE.search(str(value)):
            return True
        if value != submitted.get(field) and (testing or request_settings.redact_request_secrets(value) != value):
            return True
    return False


def provider_connection_test_payload(
    config: Config,
    query: QueryParams,
    *,
    http_get: HttpGet,
) -> dict[str, Any]:
    """Probe a provider's models endpoint using draft or saved settings without mutating config."""
    provider_name = (query_first(query, "provider") or "").strip()
    if not provider_name:
        raise WebUISettingsError("provider is required")

    if provider_name == "custom":
        spec, provider_key, provider_config = create_dynamic_spec("custom"), "custom", ProviderConfig()
    else:
        resolved_provider = resolve_settings_provider(config, provider_name)
        if resolved_provider is None:
            raise WebUISettingsError("unknown provider")
        spec, provider_key, provider_config = resolved_provider

    base_payload: dict[str, Any] = {
        "provider": provider_key,
        "ok": False,
        "model_count": 0,
        "message": None,
    }
    if not provider_connection.supports_connection_test(spec):
        return {**base_payload, "status": "unsupported", "message": "Connection test is not available for this provider."}

    saved = provider_config
    try:
        updates = _provider_config_updates(query)
        if not updates.get("api_key"):
            updates.pop("api_key", None)
        if updates.keys() - {"api_key", "api_base", "api", "extra_headers", "extra_query", "use_proxy"}:
            return {**base_payload, "status": "error", "verification": "invalid"}
        if "••••" in (updates.get("api_key") or ""):
            return {**base_payload, "status": "error", "verification": "invalid"}
        if any(_ENV_REF_RE.search(str(value)) and value != getattr(saved, field) for field, value in updates.items()):
            return {**base_payload, "status": "error", "verification": "invalid"}
        draft = request_settings.validate_request_config(saved, updates.copy())
        resolve_model_api(spec, draft, None)
        proxy = config.network.resolve_proxy(draft.use_proxy)
    except (WebUISettingsError, ValueError):
        return {**base_payload, "status": "error", "verification": "invalid"}

    if not draft.api_base and not saved.api_key and _requires_endpoint_selection(spec):
        return {**base_payload, "status": "error", "verification": "invalid"}
    if _reuses_endpoint_credentials(spec, saved, draft, updates, testing=True):
        return {**base_payload, "status": "error", "verification": "reenter"}
    try:
        base = _resolved_provider_api_base(spec, draft.api_base)
        # Resolve saved credentials only; a key supplied by the client is literal.
        api_key = updates.get("api_key") or _resolve_env_placeholders(draft.api_key)
        draft = resolve_config_env_vars(draft.model_copy(update={"api_key": None, "api_base": None}))
        draft.api_key = api_key
    except _UnresolvedEnvError as exc:
        return {**base_payload, "status": "error", "verification": "invalid", "message": str(exc)}
    except ValueError:
        return {**base_payload, "status": "error", "verification": "invalid"}
    if not base:
        return {**base_payload, "status": "missing_api_base", "message": "Configure an API base URL."}
    if provider_requires_api_key(spec) and not draft.api_key:
        return {**base_payload, "status": "not_configured", "message": "Enter an API key."}
    if spec.backend == "azure_openai" and not draft.api_key:
        return {**base_payload, "status": "unsupported", "verification": "unsupported"}
    check = provider_connection.check_connection(
        spec, base, draft, proxy=proxy, allow_loopback=config.tools.webui_allow_local_service_access, http_get=http_get,
    )
    if check.result in {"verified", "reachable"}:
        return {
            **base_payload,
            "status": "ok",
            "ok": True,
            "verification": check.result if draft.api_key else None,
            "model_count": check.model_count,
            "message": "Connected.",
        }
    return {
        **base_payload,
        "status": "auth_error" if check.result in {"unauthorized", "forbidden"} else "error",
        "verification": check.result,
        "message": f"Connection test failed with HTTP {check.http_status}." if check.http_status else "Connection test failed.",
    }


def _parse_positive_int(value: str | None, field: str) -> int | None:
    if value is None:
        return None
    try:
        parsed = int(value)
    except ValueError:
        raise WebUISettingsError(f"{field} must be an integer") from None
    if parsed <= 0:
        raise WebUISettingsError(f"{field} must be greater than zero")
    return parsed


def _parse_temperature(value: str | None) -> float | None:
    if value is None:
        return None
    try:
        parsed = float(value)
    except ValueError:
        raise WebUISettingsError("temperature must be a number") from None
    if not math.isfinite(parsed) or parsed < 0 or parsed > 2:
        raise WebUISettingsError("temperature must be between 0 and 2")
    return parsed


def _model_configuration_slug(label: str) -> str:
    normalized = _MODEL_CONFIGURATION_SLUG_RE.sub("-", label.strip().lower())
    normalized = normalized.strip("-_")
    if not normalized:
        raise WebUISettingsError("configuration name is required")
    if normalized == "default":
        raise WebUISettingsError("configuration name is reserved")
    if len(normalized) > 48:
        normalized = normalized[:48].rstrip("-_")
    return normalized


def _model_configuration_name(value: str) -> str:
    name = value.strip()
    if not name:
        raise WebUISettingsError("configuration name is required")
    if name.casefold() == "default":
        raise WebUISettingsError("configuration name is reserved")
    if len(name) > 48:
        raise WebUISettingsError("configuration name must be 48 characters or fewer")
    if not name.isprintable():
        raise WebUISettingsError("configuration name contains unsupported characters")
    return name


def _model_configuration_name_exists(
    config: Config,
    name: str,
    *,
    exclude: str | None = None,
) -> bool:
    normalized = name.casefold()
    return any(
        existing != exclude and existing.casefold() == normalized
        for existing in config.model_presets
    )


def _rename_model_configuration(config: Config, old_name: str, new_name: str) -> bool:
    if old_name == new_name:
        return False
    if _model_configuration_name_exists(config, new_name, exclude=old_name):
        raise WebUISettingsError("configuration already exists", status=409)

    config.model_presets = {
        (new_name if name == old_name else name): preset
        for name, preset in config.model_presets.items()
    }
    defaults = config.agents.defaults
    if defaults.model_preset == old_name:
        defaults.model_preset = new_name
    defaults.fallback_models = [
        new_name if fallback == old_name else fallback
        for fallback in defaults.fallback_models
    ]
    if defaults.dream.model_override == old_name:
        defaults.dream.model_override = new_name
    return True


def _custom_provider_key(config: Config, display_name: str) -> str:
    slug = _MODEL_CONFIGURATION_SLUG_RE.sub("-", display_name.strip().lower()).strip("-_")
    base = f"custom-{slug or 'provider'}"
    if len(base) > 56:
        base = base[:56].rstrip("-_")
    existing = {
        name.replace("_", "-").lower()
        for name, _provider_config in _dynamic_provider_items(config)
    }
    candidate = base
    suffix = 2
    while candidate.replace("_", "-").lower() in existing or find_by_name(candidate):
        candidate = f"{base}-{suffix}"
        suffix += 1
    return candidate


def _provider_display_name_exists(
    config: Config,
    display_name: str,
    *,
    exclude_key: str | None = None,
) -> bool:
    normalized = display_name.strip().casefold()
    for base_spec in PROVIDERS:
        if base_spec.name == exclude_key:
            continue
        provider_config = getattr(config.providers, base_spec.name)
        if base_spec.for_connection(provider_config).label.strip().casefold() == normalized:
            return True
    for provider_key, provider_config in _dynamic_provider_items(config):
        if provider_key == exclude_key:
            continue
        label = (
            provider_config.display_name
            or provider_key.replace("-", " ").replace("_", " ").title()
        )
        if label.strip().casefold() == normalized:
            return True
    return False


def _unique_model_configuration_name(config: Config, label: str) -> str:
    try:
        base = _model_configuration_slug(label)
    except WebUISettingsError:
        base = "model"
    candidate = base
    suffix = 2
    while _model_configuration_name_exists(config, candidate):
        candidate = f"{base}-{suffix}"
        suffix += 1
    return candidate


def _model_configuration_label(model: str) -> str:
    return model.rsplit("/", 1)[-1] or model


def _model_call_order_state(config: Config) -> tuple[list[str], bool]:
    defaults = config.agents.defaults
    primary = defaults.model_preset
    if not primary or primary == "default" or primary not in config.model_presets:
        return [], False
    order = [primary]
    for fallback in defaults.fallback_models:
        if not isinstance(fallback, str):
            return [], False
        order.append(fallback)
    return order, True


def _legacy_model_configuration_migratable(
    config: Config,
    oauth_status: OAuthStatusReader,
) -> bool:
    """Return whether the implicit default represents usable legacy configuration.

    A pristine config still carries schema defaults for backwards compatibility.
    Those defaults are not user configuration and must not be materialized as a
    preset. Inline fallbacks, or a default whose matching provider is configured,
    are evidence that there is real legacy state to preserve.
    """
    _, editable = _model_call_order_state(config)
    if editable:
        return False

    defaults = config.agents.defaults
    if defaults.fallback_models:
        return True

    provider_name = defaults.provider
    if provider_name == "auto":
        model_prefix = defaults.model.split("/", 1)[0] if "/" in defaults.model else ""
        if model_prefix and resolve_settings_provider(config, model_prefix) is not None:
            provider_name = model_prefix
        else:
            provider_name = (
                config.get_provider_name(
                    defaults.model,
                    preset=config.resolve_default_preset(),
                )
                or ""
            )
    if not provider_name or provider_name == "auto":
        return False

    resolved_provider = resolve_settings_provider(config, provider_name)
    if resolved_provider is None:
        return False
    spec, _, provider_config = resolved_provider
    return provider_configured_for_settings(spec, provider_config, oauth_status)


def _validate_configured_provider(
    config: Config,
    provider: str,
    oauth_status: OAuthStatusReader,
) -> None:
    if provider == "auto":
        return
    resolved_provider = resolve_settings_provider(config, provider)
    if resolved_provider is None:
        raise WebUISettingsError("unknown provider")
    spec, _, provider_config = resolved_provider
    if spec.is_transcription_only:
        raise WebUISettingsError("provider does not support chat models")
    if not provider_configured_for_settings(spec, provider_config, oauth_status):
        raise WebUISettingsError("provider is not configured")


_DEFAULT_REASONING_EFFORT_VALUES: tuple[str, ...] = ("", "low", "medium", "high")


def reasoning_effort_values_for(provider_name: str, model: str) -> list[str]:
    """Return user-facing reasoning_effort options for this provider+model."""
    spec = find_by_name(provider_name) if provider_name else None
    if spec is None:
        return list(_DEFAULT_REASONING_EFFORT_VALUES)

    model_lower = (model or "").lower()
    if model_lower.rsplit("/", 1)[-1] in KIMI_K3_MODELS:
        return ["", "low", "high", "max"]

    implicit = getattr(spec, "implicit_reasoning_models", ())
    if implicit and any(pattern in model_lower for pattern in implicit):
        return [""]

    metadata = spec.model_metadata(model)
    if metadata is not None and metadata.reasoning_efforts:
        return ["", *metadata.reasoning_efforts]

    remap = getattr(spec, "reasoning_effort_remap", ())
    if remap:
        wire_values: list[str] = []
        for _user_value, wire_value in remap:
            if wire_value and wire_value != "none" and wire_value not in wire_values:
                wire_values.append(wire_value)
        return ["", *wire_values]

    return list(_DEFAULT_REASONING_EFFORT_VALUES)


class ReasoningOption(TypedDict):
    default: str | None
    values: list[str]


class FastModeOption(TypedDict):
    default: CodexFastMode
    ultrafast_supported: NotRequired[bool]


class ModelOptionsCapabilities(TypedDict):
    reasoning_effort: ReasoningOption
    codex_fast_mode: NotRequired[FastModeOption]


def model_options_capabilities(config: Config, preset: ModelPresetConfig) -> ModelOptionsCapabilities:
    provider_name = config.get_provider_name(preset.model, preset=preset) or preset.provider
    options: ModelOptionsCapabilities = {
        "reasoning_effort": {
            "default": preset.reasoning_effort,
            "values": [value for value in reasoning_effort_values_for(provider_name, preset.model) if value],
        },
    }
    spec = find_by_name(provider_name)
    if spec is not None and spec.backend == "openai_codex":
        connection = apply_request_overrides(config.get_provider(preset.model, preset=preset), preset)
        tier = (connection.extra_body or {}).get("service_tier") if connection else None
        inherited = "ultrafast" if tier == "ultrafast" else tier == "priority"
        fast: FastModeOption = {
            "default": inherited if preset.codex_fast_mode is None else preset.codex_fast_mode,
        }
        if codex_supports_ultrafast(preset.model):
            fast["ultrafast_supported"] = True
        options["codex_fast_mode"] = fast
    return options


def model_api_resolution_payload(config: Config, query: QueryParams) -> dict[str, Any]:
    """Resolve a draft's automatic API using provider-owned routing rules."""
    model = (query_first(query, "model") or "").strip()
    if not model:
        raise WebUISettingsError("model is required")
    preset = ModelPresetConfig(
        model=model,
        provider=(query_first(query, "provider") or "auto").strip(),
        reasoning_effort=(query_first(query, "reasoning_effort") or "").strip() or None,
    )
    try:
        provider, api = resolve_automatic_model_api(
            resolve_config_env_vars(config.model_copy(deep=True)), preset=preset,
        )
    except ValueError as exc:
        raise WebUISettingsError(str(exc)) from exc
    return {"provider": provider, "api": api}


def _generation_fields(preset: ModelPresetConfig) -> dict[str, Any]:
    return {
        "model": preset.model,
        "max_tokens": preset.max_tokens,
        "context_window_tokens": preset.context_window_tokens,
        "temperature": preset.temperature,
        "supports_images": preset.supports_images,
        "reasoning_effort": preset.reasoning_effort,
        "api": preset.api.model_dump(mode="json") if preset.api is not None else None,
    }


def _preset_settings_row(
    config: Config, preset: ModelPresetConfig, active: str, *, name: str | None = None,
) -> dict[str, Any]:
    resolved = config.get_provider_name(preset.model, preset=preset)
    provider = resolved or preset.provider
    key = "default" if name is None else name
    row = {
        **_generation_fields(preset),
        "name": key,
        "label": "Default" if name is None else name,  # Kept for older WebUI clients.
        "active": active == key,
        "is_default": name is None,
        "provider": preset.provider,
        "resolved_provider": resolved if name is None else provider,
        "model_options": model_options_capabilities(config, preset),
        "reasoning_effort_values": reasoning_effort_values_for(provider, preset.model),
    }
    if name is not None:
        row["codex_fast_mode"] = preset.codex_fast_mode
        row.update({
            field: request_settings.redact_request_secrets(getattr(preset, field))
            for field in _PROVIDER_STRUCTURED_FIELDS
        })
    return row


def model_settings_payload(
    config: Config,
    *,
    oauth_status: OAuthStatusReader,
) -> ModelSettingsPayload:
    defaults = config.agents.defaults
    active_preset_name = defaults.model_preset or "default"
    effective_preset = config.resolve_preset()
    provider_name = (
        config.get_provider_name(effective_preset.model, preset=effective_preset)
        or effective_preset.provider
    )
    provider = config.get_provider(effective_preset.model, preset=effective_preset)
    selected_provider = provider_name
    if effective_preset.provider != "auto":
        spec = find_by_name(effective_preset.provider)
        selected_provider = spec.name if spec else provider_name

    providers = _provider_settings_rows(config, selected_provider, oauth_status)
    for provider_key, provider_config in _dynamic_provider_items(config):
        providers.append(
            _provider_settings_row(
                provider_key,
                create_dynamic_spec(
                    provider_key,
                    display_name=provider_config.display_name or "",
                    thinking_style=provider_config.thinking_style or "",
                ),
                provider_config,
                oauth_status,
            )
        )

    model_presets = [_preset_settings_row(config, config.resolve_default_preset(), active_preset_name)]
    model_presets.extend(
        _preset_settings_row(config, preset, active_preset_name, name=name)
        for name, preset in config.model_presets.items()
    )

    model_call_order, model_call_order_editable = _model_call_order_state(config)
    return {
        "model_api_resolution_supported": True,
        "provider_api_configuration_supported": True,
        "agent": {
            **_generation_fields(effective_preset),
            "provider": selected_provider,
            "resolved_provider": provider_name,
            "has_api_key": bool(provider and provider.api_key),
            "model_preset": active_preset_name,
            "timezone": defaults.timezone,
            "tool_hint_max_length": defaults.tool_hint_max_length,
        },
        "model_presets": model_presets,
        "model_request_overrides_supported": True,
        "model_call_order": model_call_order,
        "model_call_order_editable": model_call_order_editable,
        "image_fallback_configured": any(
            (config.model_presets[fallback] if isinstance(fallback, str) else fallback).supports_images
            for fallback in defaults.fallback_models
        ),
        "model_configuration_migratable": _legacy_model_configuration_migratable(
            config,
            oauth_status,
        ),
        "providers": providers,
    }


def _preset_with_request_updates(
    config: Config, preset: ModelPresetConfig, query: QueryParams,
) -> ModelPresetConfig:
    from nanobot.providers.routing import resolve_provider_route

    updates = {
        snake: request_settings.restore_request_secrets(
            request_settings.parse_request_object(query, snake, camel), getattr(preset, snake),
        )
        for snake, camel in (
            ("extra_headers", "extraHeaders"),
            ("extra_query", "extraQuery"),
            ("extra_body", "extraBody"),
        )
        if query_has_alias(query, snake, camel)
    }
    # The provider validator already owns structured JSON validation and safe errors.
    validated = request_settings.validate_request_config(None, updates)
    candidate = preset.model_copy(update={key: getattr(validated, key) for key in updates})
    if query_has_alias(query, "codex_fast_mode", "codexFastMode"):
        value = query_first_alias(query, "codex_fast_mode", "codexFastMode")
        if value == "ultrafast":
            candidate.codex_fast_mode = "ultrafast"
        else:
            candidate.codex_fast_mode = parse_bool(value, "codex_fast_mode") if value else None
    if candidate.codex_fast_mode is not None or any(getattr(candidate, key) for key in _PROVIDER_STRUCTURED_FIELDS):
        try:
            resolve_provider_route(config, preset=candidate)
        except ValueError as exc:
            raise WebUISettingsError(str(exc)) from None
    return candidate


def _update_model_selection(
    config: Config, target: AgentDefaults | ModelPresetConfig, query: QueryParams, oauth_status: OAuthStatusReader,
) -> None:
    previous = (target.model, target.provider)
    model = query_first(query, "model")
    if model is not None:
        if not model.strip():
            raise WebUISettingsError("model is required")
        target.model = model.strip()
    provider = query_first(query, "provider")
    if provider is not None:
        if not provider.strip():
            raise WebUISettingsError("provider is required")
        _validate_configured_provider(config, provider.strip(), oauth_status)
        target.provider = provider.strip()
    window = _parse_positive_int(
        query_first_alias(query, "context_window_tokens", "contextWindowTokens"), "context_window_tokens",
    )
    if window is not None:
        target.context_window_tokens = window
    if "api" in query:
        target.api = _parse_preset_api(config, target.model, target.provider, query)
    elif previous != (target.model, target.provider):
        target.api = None


def update_agent_model_settings(
    config: Config,
    query: QueryParams,
    *,
    oauth_status: OAuthStatusReader,
) -> bool:
    defaults = config.agents.defaults
    before = defaults.model_copy()

    if "model_preset" in query or "modelPreset" in query:
        preset = (query_first_alias(query, "model_preset", "modelPreset") or "").strip()
        preset_value = None if not preset or preset == "default" else preset
        if preset_value is not None and preset_value not in config.model_presets:
            raise WebUISettingsError("unknown model preset")
        defaults.model_preset = preset_value
    _update_model_selection(config, defaults, query, oauth_status)
    return defaults != before


def _parse_preset_api(
    config: Config, model: str, provider: str, query: QueryParams,
) -> ModelAPIConfig | None:
    try:
        value: object = parameter_json(query, "api")
        api = ModelAPIConfig.model_validate(value) if value is not None else None
    except ValueError:
        raise WebUISettingsError(
            "api must declare supportedApis and a preferredApi from that list",
        ) from None
    if api is None:
        return None
    preset = ModelPresetConfig(model=model, provider=provider)
    provider_name = config.get_provider_name(model, preset=preset) or provider
    entry = resolve_settings_provider(config, provider_name)
    if entry is None:
        raise WebUISettingsError("unknown provider")
    spec, _, provider_config = entry
    try:
        resolve_model_api(spec, provider_config, api)
    except ValueError as exc:
        raise WebUISettingsError(str(exc)) from None
    return api


def create_model_configuration(
    config: Config,
    query: QueryParams,
    *,
    oauth_status: OAuthStatusReader,
) -> str:
    raw_name = query_first(query, "name")
    legacy_label = query_first_alias(query, "label", "displayName")
    model = (query_first(query, "model") or "").strip()
    provider = (query_first(query, "provider") or "").strip()

    if not model:
        raise WebUISettingsError("model is required")
    if not provider:
        raise WebUISettingsError("provider is required")

    # Old clients only sent `label`; preserve their slugging behaviour while
    # new clients provide the one canonical, user-visible name directly.
    name = (
        _model_configuration_name(raw_name)
        if raw_name is not None
        else _model_configuration_slug(legacy_label or "")
    )
    if _model_configuration_name_exists(config, name):
        raise WebUISettingsError("configuration already exists", status=409)
    _validate_configured_provider(config, provider, oauth_status)

    activate_as_primary = not config.model_presets and not _legacy_model_configuration_migratable(
        config, oauth_status
    )

    base = config.resolve_preset()
    max_tokens = _parse_positive_int(
        query_first_alias(query, "max_tokens", "maxTokens"),
        "max_tokens",
    )
    context_window_tokens = _parse_positive_int(
        query_first_alias(query, "context_window_tokens", "contextWindowTokens"),
        "context_window_tokens",
    )
    temperature = _parse_temperature(query_first(query, "temperature"))
    reasoning_effort = base.reasoning_effort
    if "reasoning_effort" in query or "reasoningEffort" in query:
        reasoning_effort = (
            query_first_alias(query, "reasoning_effort", "reasoningEffort") or ""
        ).strip() or None
    candidate = ModelPresetConfig(
        model=model,
        provider=provider,
        max_tokens=max_tokens if max_tokens is not None else base.max_tokens,
        context_window_tokens=(
            context_window_tokens
            if context_window_tokens is not None
            else base.context_window_tokens
        ),
        temperature=temperature if temperature is not None else base.temperature,
        reasoning_effort=reasoning_effort,
        supports_images=parse_bool(
            query_first_alias(query, "supports_images", "supportsImages") or "true", "supports_images",
        ),
        api=_parse_preset_api(config, model, provider, query),
    )
    config.model_presets[name] = _preset_with_request_updates(config, candidate, query)
    if activate_as_primary:
        config.agents.defaults.model_preset = name
        config.agents.defaults.fallback_models = []
    return name


def update_model_configuration(
    config: Config,
    query: QueryParams,
    *,
    oauth_status: OAuthStatusReader,
) -> bool:
    name = (query_first(query, "name") or "").strip()
    if not name or name == "default":
        raise WebUISettingsError("model configuration is required")

    preset = config.model_presets.get(name)
    if preset is None:
        raise WebUISettingsError("unknown model configuration")

    has_request_settings = preset.codex_fast_mode is not None or any(
        (preset.extra_headers, preset.extra_query, preset.extra_body),
    )
    previous_provider = None
    if has_request_settings:
        resolved_config = resolve_config_env_vars(config)
        previous_provider = resolved_config.get_provider_name(preset=resolved_config.model_presets[name])
    before = preset.model_copy(deep=True)
    renamed = False
    new_name_value = query_first_alias(query, "new_name", "newName")
    if new_name_value is not None:
        new_name = _model_configuration_name(new_name_value)
        renamed = _rename_model_configuration(config, name, new_name)
        name = new_name
        preset = config.model_presets[name]

    _update_model_selection(config, preset, query, oauth_status)

    max_tokens = _parse_positive_int(
        query_first_alias(query, "max_tokens", "maxTokens"),
        "max_tokens",
    )
    if max_tokens is not None:
        preset.max_tokens = max_tokens

    temperature = _parse_temperature(query_first(query, "temperature"))
    if temperature is not None:
        preset.temperature = temperature

    if "reasoning_effort" in query or "reasoningEffort" in query:
        preset.reasoning_effort = (query_first_alias(query, "reasoning_effort", "reasoningEffort") or "").strip() or None
    if "supports_images" in query or "supportsImages" in query:
        preset.supports_images = parse_bool(
            query_first_alias(query, "supports_images", "supportsImages") or "", "supports_images",
        )
    candidate = preset
    if has_request_settings:
        resolved_config = resolve_config_env_vars(config)
        candidate = isolate_request_overrides(
            preset, previous_provider=previous_provider,
            provider=resolved_config.get_provider_name(preset=resolved_config.model_presets[name]),
        )
    candidate = _preset_with_request_updates(config, candidate, query)
    config.model_presets[name] = candidate
    return renamed or candidate != before


@dataclass(frozen=True)
class _ModelCallOrderRequest:
    order: tuple[str, ...]

    @classmethod
    def from_query(cls, query: QueryParams) -> _ModelCallOrderRequest:
        key = "order"
        if parameter_value(query, key) is None and query_first(query, key) is None:
            key = "presetNames"
        raw = parameter_value(query, key)
        if raw is None and query_first(query, key) is None:
            raise WebUISettingsError("model call order is required")
        if raw is None or raw == "":
            # Explicit null and empty text were both blank on the scalar wire.
            raise WebUISettingsError("model call order must be a JSON array")
        try:
            order: object = parameter_json(query, key)
        except json.JSONDecodeError:
            raise WebUISettingsError("model call order must be a JSON array") from None
        error = "model call order must contain at least one preset"
        if not isinstance(order, list) or not order:
            raise WebUISettingsError(error)
        names: list[str] = []
        for name in cast(list[object], order):
            if not isinstance(name, str) or not (clean := name.strip()):
                raise WebUISettingsError(error)
            names.append(clean)
        return cls(tuple(names))


def update_model_call_order(
    config: Config,
    query: QueryParams,
    *,
    oauth_status: OAuthStatusReader,
) -> bool:
    request = _ModelCallOrderRequest.from_query(query)
    return _set_model_call_order(config, list(request.order), oauth_status=oauth_status)


def append_model_call_order(config: Config, name: str, *, oauth_status: OAuthStatusReader) -> None:
    order, _ = _model_call_order_state(config)
    if name not in order:
        order.append(name)
    _set_model_call_order(config, order, oauth_status=oauth_status)


def _set_model_call_order(
    config: Config, normalized_order: list[str], *, oauth_status: OAuthStatusReader,
) -> bool:
    unknown = [name for name in normalized_order if name not in config.model_presets]
    if unknown:
        raise WebUISettingsError(f"unknown model preset: {unknown[0]}")

    _, editable = _model_call_order_state(config)
    if not editable and _legacy_model_configuration_migratable(config, oauth_status):
        raise WebUISettingsError(
            "convert the existing model configuration to presets first",
            status=409,
        )

    defaults = config.agents.defaults
    fallback_models: list[FallbackCandidate] = list(normalized_order[1:])
    changed = (
        defaults.model_preset != normalized_order[0]
        or defaults.fallback_models != fallback_models
    )
    if changed:
        defaults.model_preset = normalized_order[0]
        defaults.fallback_models = fallback_models
    return changed


def migrate_model_configurations(
    config: Config,
    *,
    oauth_status: OAuthStatusReader,
) -> bool:
    """Materialize legacy primary/inline model settings as named presets."""
    _, editable = _model_call_order_state(config)
    if editable:
        return False
    if not _legacy_model_configuration_migratable(config, oauth_status):
        raise WebUISettingsError("there is no legacy model configuration to convert", status=409)

    defaults = config.agents.defaults
    primary = config.resolve_preset()
    created: list[str] = []

    if not defaults.model_preset or defaults.model_preset == "default":
        label = _model_configuration_label(primary.model)
        name = _unique_model_configuration_name(config, label)
        config.model_presets[name] = primary
        defaults.model_preset = name
        created.append(name)

    fallback_models: list[FallbackCandidate] = []
    for fallback in defaults.fallback_models:
        if isinstance(fallback, str):
            fallback_models.append(fallback)
            continue
        label = _model_configuration_label(fallback.model)
        name = _unique_model_configuration_name(config, label)
        config.model_presets[name] = fallback.to_preset(primary)
        fallback_models.append(name)
        created.append(name)

    if created:
        defaults.fallback_models = fallback_models
    return bool(created)


def delete_model_configuration(config: Config, query: QueryParams) -> None:
    name = (query_first(query, "name") or "").strip()
    if not name or name == "default":
        raise WebUISettingsError("model configuration is required")
    if name not in config.model_presets:
        raise WebUISettingsError("unknown model configuration")
    defaults = config.agents.defaults
    if defaults.model_preset == name:
        raise WebUISettingsError(
            "the primary model preset cannot be deleted",
            status=409,
        )
    defaults.fallback_models = [fallback for fallback in defaults.fallback_models if fallback != name]
    del config.model_presets[name]


def create_provider_settings(config: Config, query: QueryParams) -> str:
    display_name = (query_first_alias(query, "name", "displayName") or "").strip()
    if not display_name:
        raise WebUISettingsError("provider name is required")
    if len(display_name) > 80:
        raise WebUISettingsError("provider name must be 80 characters or fewer")
    updates = _provider_config_updates(query)
    if updates.get("use_proxy"):
        try:
            config.network.resolve_proxy(True)
        except ValueError as exc:
            raise WebUISettingsError(str(exc)) from None
    allowed = {
        "api_key",
        "api_base",
        "use_proxy",
        "extra_headers",
        "extra_body",
        "extra_query",
        "thinking_style",
        "display_name",
        "api",
    }
    unsupported = set(updates) - allowed
    if unsupported:
        field = sorted(unsupported)[0]
        raise WebUISettingsError(f"{field} is not supported for a custom provider")
    api_base = str(updates.get("api_base") or "")
    if not api_base:
        raise WebUISettingsError("API base is required")
    if _provider_display_name_exists(config, display_name):
        raise WebUISettingsError("provider already exists", status=409)

    provider_key = _custom_provider_key(config, display_name)
    updates["display_name"] = display_name
    provider_config = request_settings.validate_request_config(None, updates)
    setattr(config.providers, provider_key, provider_config)
    return provider_key


def update_provider_settings(
    config: Config,
    query: QueryParams,
) -> tuple[bool, bool]:
    provider_name = (query_first(query, "provider") or "").strip()
    if not provider_name:
        raise WebUISettingsError("provider is required")

    resolved_provider = resolve_settings_provider(config, provider_name)
    if resolved_provider is None:
        raise WebUISettingsError("unknown provider")
    spec, provider_key, provider_config = resolved_provider
    # Keep the current declaration authoritative and preserve saves from old
    # clients that also sent this irrelevant field for other providers.
    updates = _provider_config_updates(
        query, ignore_retired_api_type="api" in query or (not spec.is_oauth and spec.name != "openai"),
    )
    if updates.get("use_proxy"):
        try:
            config.network.resolve_proxy(True)
        except ValueError as exc:
            raise WebUISettingsError(str(exc)) from None
    if spec.is_oauth:
        adapter = oauth_provider_adapter(spec)
        if adapter is None or not adapter.supports_proxy:
            raise WebUISettingsError("unknown provider")
        unsupported = set(updates) - {"use_proxy", "extra_body"}
        if unsupported:
            raise WebUISettingsError(
                "OAuth provider only supports use_proxy and extra_body settings"
            )
    else:
        allowed = {
            "api_key",
            "api_base",
            *_provider_advanced_field_names(spec),
        }
        if spec.is_named_custom:
            allowed.add("display_name")
        if spec.provider_api_configurable:
            allowed.add("api")
        unsupported = set(updates) - allowed
        if unsupported:
            field = sorted(unsupported)[0]
            raise WebUISettingsError(f"{field} is not supported for this provider")

    if "display_name" in updates:
        display_name = str(updates["display_name"] or "")
        if not display_name:
            raise WebUISettingsError("provider name is required")
        if len(display_name) > 80:
            raise WebUISettingsError("provider name must be 80 characters or fewer")
        if _provider_display_name_exists(config, display_name, exclude_key=provider_key):
            raise WebUISettingsError("provider already exists", status=409)

    updated_provider_config = request_settings.validate_request_config(provider_config, updates.copy())
    if _reuses_endpoint_credentials(spec, provider_config, updated_provider_config, updates):
        raise WebUISettingsError("The URL changed. Re-enter the key and any other saved secrets.")
    if updated_provider_config.api != provider_config.api:
        candidates = [
            *config.model_presets.values(), config.agents.defaults,
            *(fallback for fallback in config.agents.defaults.fallback_models if not isinstance(fallback, str)),
        ]
        try:
            resolve_model_api(spec, updated_provider_config, None)
            for candidate in candidates:
                preset = ModelPresetConfig(model=candidate.model, provider=candidate.provider, api=candidate.api)
                if config.get_provider_name(preset.model, preset=preset) == provider_key:
                    resolve_model_api(spec, updated_provider_config, preset.api)
        except ValueError as exc:
            raise WebUISettingsError(str(exc)) from None
    changed = updated_provider_config != provider_config
    if changed:
        setattr(config.providers, provider_key, updated_provider_config)
    image_config = config.tools.image_generation
    restart_required = (
        changed
        and image_config.enabled
        and image_config.provider == provider_key
        and get_image_gen_provider(provider_key, updated_provider_config) is not None
    )
    return changed, restart_required


def _requested_oauth_provider(
    query: QueryParams, operation: str,
) -> tuple[ProviderSpec, OAuthProviderAdapter]:
    provider_name = (query_first(query, "provider") or "").strip()
    if not provider_name and operation != "completion":
        raise WebUISettingsError("provider is required")
    spec = find_by_name(provider_name)
    if spec is None or not spec.is_oauth:
        if operation != "completion":
            raise WebUISettingsError("unknown OAuth provider")
    elif (adapter := oauth_provider_adapter(spec)) is not None:
        return spec, adapter
    raise WebUISettingsError(f"OAuth {operation} is not supported for this provider")


def login_oauth_provider(
    config: Config,
    query: QueryParams,
    *,
    oauth_flows: WebUIOAuthFlowRegistry,
    config_path: Path | None,
) -> dict[str, Any]:
    spec, adapter = _requested_oauth_provider(query, "login")

    def remote_browser() -> bool:
        value = query_first(query, "remote_browser")
        return parse_bool(value, "remote_browser") if value is not None else False

    return adapter.start_login(spec.name, config, config_path, remote_browser, oauth_flows)


def complete_oauth_provider(
    query: QueryParams,
    authorization_response: str | None = None,
    *,
    oauth_flows: WebUIOAuthFlowRegistry,
    config_path: Path | None,
    settings_payload: SettingsPayloadBuilder,
) -> dict[str, Any]:
    spec, adapter = _requested_oauth_provider(query, "completion")
    flow_id = (query_first(query, "flow_id") or "").strip()
    if not flow_id:
        raise WebUISettingsError("flow_id is required")

    flow = oauth_flows.get(spec.name, flow_id)
    if flow is None:
        raise WebUISettingsError(f"{spec.label} sign-in expired. Start again.", status=410)

    cancel = query_first(query, "cancel")
    if cancel is not None and parse_bool(cancel, "cancel"):
        oauth_flows.remove(spec.name, flow_id, flow)
        return {"status": "cancelled", "provider": spec.name, "flow_id": flow_id}

    try:
        token = adapter.complete(flow, authorization_response)
    except WebUISettingsError:
        raise
    except Exception as exc:
        oauth_flows.remove(spec.name, flow_id, flow)
        raise WebUISettingsError(
            f"{spec.label} OAuth login failed: {exc}",
            status=502,
        ) from exc
    if token is None:
        return {
            "status": "pending",
            "provider": spec.name,
            "flow_id": flow_id,
        }
    oauth_flows.remove(spec.name, flow_id, flow, cancel=False)
    if not token.access:
        raise WebUISettingsError("OAuth login failed", status=401)
    invalidate_oauth_model_catalog(spec.name)
    return settings_payload(config_path=config_path)


def logout_oauth_provider(
    query: QueryParams,
    *,
    oauth_flows: WebUIOAuthFlowRegistry,
    config_path: Path | None,
    settings_payload: SettingsPayloadBuilder,
) -> dict[str, Any]:
    spec, adapter = _requested_oauth_provider(query, "logout")
    adapter.logout(spec.name, oauth_flows)
    invalidate_oauth_model_catalog(spec.name)
    return settings_payload(config_path=config_path)


class ModelSettingsHandler:
    """Handle model/provider commands after transport authentication and decoding."""

    def __init__(
        self, settings: WebUISettingsServices, logger: Any, admission: RuntimeAdmission,
    ) -> None:
        self.settings = settings
        self.logger = logger
        self._admission = admission
        self._remove_pending_work: Callable[[], None] | None = None
        self._close_task: asyncio.Task[None] | None = None

    async def close(self) -> None:
        """Keep the registry owned even if its shutdown awaiter is cancelled."""
        if self._close_task is None or self._close_task.done():
            self._close_task = asyncio.create_task(asyncio.to_thread(self.settings.oauth_flows.close))
            self._close_task.add_done_callback(
                lambda task: task.exception() if not task.cancelled() else None,
            )
        await asyncio.shield(self._close_task)
        if self._remove_pending_work is not None:
            self._remove_pending_work()
            self._remove_pending_work = None

    async def handle(
        self,
        action: str,
        request: SettingsRequest,
        operations: ModelSettingsOperations,
    ) -> SettingsRouteResult:
        if action in {"oauth-login", "oauth-complete", "oauth-logout"}:
            self._admission.check()
            if self._remove_pending_work is None:
                self._remove_pending_work = self._admission.register_pending_work(
                    lambda: self.settings.oauth_flows.has_pending_work,
                )
        try:
            mutation = {
                "agent-update": operations.update_agent,
                "model-update": operations.update_model,
                "provider-update": operations.update_provider,
                "model-create": operations.create_model,
                "model-delete": operations.delete_model,
                "models-migrate": operations.migrate_models,
                "call-order-update": operations.update_call_order,
                "provider-create": operations.create_provider,
            }.get(action)
            if mutation is not None:
                payload = await asyncio.to_thread(
                    self.settings.mutate,
                    mutation,
                    request.query,
                    **({"rename_model_preset": self.settings.rename_model_preset} if action == "model-update" else {}),
                )
                if self.settings.refresh_runtime_config is not None:
                    self.settings.refresh_runtime_config()
                return SettingsRouteResult.success(payload, decorate_restart=True)

            if action == "model-api":
                payload = await asyncio.to_thread(
                    self.settings.read, operations.model_api, request.query,
                )
                return SettingsRouteResult.success(payload)

            if action == "provider-test":
                try:
                    payload = await asyncio.to_thread(
                        self.settings.read,
                        operations.test_provider,
                        request.query,
                    )
                except WebUISettingsError:
                    raise
                except Exception:
                    self.logger.exception("failed to test provider connection")
                    return SettingsRouteResult.failure(
                        500,
                        "failed to test provider connection",
                    )
                return SettingsRouteResult.success(payload)

            if action == "provider-models":
                try:
                    payload = await asyncio.to_thread(
                        self.settings.read,
                        operations.provider_models,
                        request.query,
                    )
                except WebUISettingsError:
                    raise
                except Exception:
                    self.logger.exception("failed to load provider model list")
                    return SettingsRouteResult.failure(
                        500,
                        "failed to load provider model list",
                    )
                return SettingsRouteResult.success(payload)

            if action == "oauth-login":
                payload = await asyncio.to_thread(
                    self.settings.read,
                    operations.oauth_login,
                    request.query,
                    oauth_flows=self.settings.oauth_flows,
                )
            elif action == "oauth-complete":
                raw_response = (request.payload or {}).get("authorization_response")
                if raw_response is not None and not isinstance(raw_response, str):
                    raise WebUISettingsError(
                        "OAuth authorization response must be a string"
                    )
                payload = await asyncio.to_thread(
                    self.settings.read,
                    operations.oauth_complete,
                    request.query,
                    raw_response or None,
                    oauth_flows=self.settings.oauth_flows,
                )
            elif action == "oauth-logout":
                payload = await asyncio.to_thread(
                    self.settings.read,
                    operations.oauth_logout,
                    request.query,
                    oauth_flows=self.settings.oauth_flows,
                )
            else:
                return SettingsRouteResult.failure(404, "unknown settings action")
        except WebUISettingsError as exc:
            return SettingsRouteResult.failure(exc.status, exc.message)

        if payload.get("status") in {"authorization_required", "pending", "cancelled"}:
            return SettingsRouteResult.success(payload)
        return SettingsRouteResult.success(payload, decorate_restart=True)
