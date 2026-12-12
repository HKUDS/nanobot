"""Read-only provider checks shared with WebUI model discovery."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import cast

import httpx

from nanobot.config.schema import ProviderConfig
from nanobot.providers.registry import ProviderSpec
from nanobot.security.network import pin_resolved_url_dns, resolve_url_target


def supports_connection_test(spec: ProviderSpec) -> bool:
    return not spec.is_oauth and not spec.is_transcription_only and spec.backend in {
        "openai_compat", "anthropic", "azure_openai",
    }


def catalog_base(spec: ProviderSpec, api_base: str | None) -> str:
    defaults = {"openai": "https://api.openai.com/v1", "anthropic": "https://api.anthropic.com"}
    return (api_base or spec.default_api_base or defaults.get(spec.name, "")).rstrip("/")


def models_request(
    spec: ProviderSpec, base: str, api_key: str | None, *, messages: bool = False,
) -> tuple[str, dict[str, str]]:
    headers = {"Accept": "application/json", **dict(spec.default_extra_headers)}
    messages = messages or spec.backend == "anthropic"
    if api_key:
        if messages and spec.name != "anthropic":
            headers["X-Api-Key"] = api_key
        else:
            headers["Authorization"] = f"Bearer {api_key}"
    if messages:
        headers["anthropic-version"] = "2026-10-21" if spec.name == "anthropic" else "2023-06-01"
        if not base.endswith("/v1"):
            base += "/v1"
    if spec.backend == "azure_openai" and not base.endswith("/openai/v1"):
        base += "/openai/v1"
    return f"{base}/models", headers


@dataclass(frozen=True)
class ConnectionCheck:
    result: str
    model_count: int = 0
    http_status: int | None = None


def _response_status(response: httpx.Response, *, metadata: str) -> ConnectionCheck:
    if response.status_code != 200:
        reason = {
            401: "unauthorized", 403: "forbidden", 404: "unsupported", 405: "unsupported",
            408: "timeout", 429: "rateLimited", 504: "timeout",
        }.get(response.status_code, "failed")
        return ConnectionCheck(reason, http_status=response.status_code)
    try:
        body = response.json()
    except ValueError:
        return ConnectionCheck("unsupported")
    if isinstance(body, dict):
        envelope = cast(dict[str, object], body)
        meta = envelope.get("base_resp")
        if isinstance(meta, dict):
            code = cast(dict[str, object], meta).get("status_code")
            if code not in (None, 0, "0"):
                return ConnectionCheck({"1004": "unauthorized", "1002": "rateLimited"}.get(str(code), "failed"))
        if envelope.get("error") or envelope.get("type") == "error":
            return ConnectionCheck("failed")
        if metadata == "opencode_go":
            return ConnectionCheck("verified" if isinstance(envelope.get("usage"), dict) else "unsupported")
        body = envelope.get("data")
    if metadata == "openrouter":
        return ConnectionCheck("verified" if isinstance(body, dict) and "label" in body else "unsupported")
    if metadata or not isinstance(body, list):
        return ConnectionCheck("unsupported")
    rows = cast(list[object], body)
    if rows and not any(
        isinstance(row, str) or isinstance(row, dict) and "id" in row for row in rows
    ):
        return ConnectionCheck("unsupported")
    return ConnectionCheck("reachable", len(rows))


def check_connection(
    spec: ProviderSpec,
    base: str,
    draft: ProviderConfig,
    *,
    proxy: str | None,
    allow_loopback: bool,
    http_get: Callable[..., httpx.Response],
) -> ConnectionCheck:
    """Never follow redirects, try other regions, or send a completion."""
    try:
        url = httpx.URL(base)
        if url.scheme not in {"http", "https"} or not url.host or url.userinfo or url.query or url.fragment:
            return ConnectionCheck("invalid")
        messages = draft.api is not None and draft.api.to_capabilities().preferred_api == "anthropic_messages"
        # Public catalogs are inconclusive. Use authenticated metadata on the official service only.
        metadata = spec.name if base == spec.default_api_base and spec.name in {"openrouter", "opencode_go"} else ""

        def fetch(key: str | None) -> ConnectionCheck:
            target, headers = models_request(spec, base, key, messages=messages)
            if metadata == "openrouter":
                target = f"{base}/key"
            elif metadata == "opencode_go":
                target = "https://opencode.ai/inference/go/v1/usage"
            request_headers = httpx.Headers(headers)
            request_headers.update(draft.extra_headers or {})
            if "host" in request_headers or (metadata and request_headers.get("Authorization") != f"Bearer {key}"):
                return ConnectionCheck("invalid")
            ok, _, ips = resolve_url_target(target, allow_loopback=allow_loopback, trust_remote_dns=bool(proxy))
            if not ok:
                return ConnectionCheck("invalid")
            with pin_resolved_url_dns(target, () if proxy else ips):
                response = http_get(
                    target, headers=request_headers if draft.extra_headers else headers,
                    params=draft.extra_query, proxy=proxy,
                    trust_env=False, timeout=6.0, follow_redirects=False,
                )
            return _response_status(response, metadata=metadata)

        status = fetch(draft.api_key)
        if status.result != "reachable" or not draft.api_key:
            return status
        # A public catalog can accept any string. Change only the API key for the control request.
        try:
            anonymous = fetch(None)
        except httpx.HTTPError:
            return status
        if anonymous.result in {"unauthorized", "forbidden"}:
            return ConnectionCheck("verified", status.model_count)
        return status
    except httpx.TimeoutException:
        return ConnectionCheck("timeout")
    except (httpx.InvalidURL, httpx.LocalProtocolError, ValueError):
        return ConnectionCheck("invalid")
    except httpx.HTTPError:
        return ConnectionCheck("networkError")
