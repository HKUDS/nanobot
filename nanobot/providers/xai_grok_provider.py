from __future__ import annotations

import asyncio
import base64
import json
import re
import uuid
from collections.abc import Awaitable, Callable
from typing import Any, cast

import httpx
from loguru import logger

from nanobot import __version__
from nanobot.providers import oauth_catalog_parsing as catalog
from nanobot.providers.base import LLMProvider, LLMResponse, LLMUsage, ToolCallRequest
from nanobot.providers.oauth_catalog_cache import (
    OAuthCatalogAuthRequiredError,
    OAuthModelCatalog,
    OAuthModelCatalogSnapshot,
    catalog_account_key,
)
from nanobot.providers.openai_responses import ResponsesBackend
from nanobot.providers.registry import ProviderModelSpec
from nanobot.providers.xai_oauth import (
    XAI_CLIENT_VERSION,
    XAIOAuthReauthRequiredError,
    get_xai_oauth_login_status,
    get_xai_oauth_storage_path,
    get_xai_oauth_token,
)

DEFAULT_XAI_GROK_MODEL = "xai-grok/grok-4.6"
DEFAULT_XAI_GROK_URL = "https://cli-chat-proxy.grok.com/v1/responses"
DEFAULT_XAI_GROK_MODELS_URL = "https://cli-chat-proxy.grok.com/v1/models"
# xAI leaves the default unspecified. Its balanced setting allows follow-up searches after a miss.
_HOSTED_SEARCH_MAX_TURNS = 5
_MAX_ERROR_BODY_CHARS = 1000
_SENSITIVE_ERROR_KEYS = {"accesstoken", "apikey", "authorization", "idtoken", "refreshtoken"}

class XAIGrokProvider(LLMProvider):
    supports_stream_recover_callback = True

    def __init__(self, default_model: str = DEFAULT_XAI_GROK_MODEL, proxy: str | None = None,
        extra_body: dict[str, Any] | None = None, *, provider_name: str = "xai_grok"):
        super().__init__(api_key=None, api_base=None, provider_name=provider_name)
        self.default_model = default_model
        self.proxy = proxy or None
        self._extra_body = dict(extra_body or {})
        self._responses = ResponsesBackend()

    async def aclose(self) -> None: await self._responses.aclose()

    async def _call_xai(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None, model: str | None,
        max_tokens: int, temperature: float, reasoning_effort: str | None, tool_choice: str | dict[str, Any] | None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None, on_thinking_delta: Callable[[str],
        Awaitable[None]] | None = None, on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_stream_recover: Callable[[], Awaitable[None]] | None = None) -> LLMResponse:
        wire_model = _strip_model_prefix(model or self.default_model)
        body = self._responses.prepare(messages, provider=f"xai_grok:{DEFAULT_XAI_GROK_URL.rstrip('/')}",
            model=wire_model, tools=tools, tool_choice=tool_choice).body
        stage = "oauth_token"
        try:
            token = await asyncio.to_thread(get_xai_oauth_token, proxy=self.proxy)
            configured_tools = self._extra_body.get("tools")
            tools_are_explicit = "tools" in self._extra_body
            configured_hosted_search = isinstance(configured_tools, list) and any(
                isinstance(t, dict) and cast(dict[object, object], t).get("type") == "x_search"
                for t in cast(list[object], configured_tools))
            supports_backend_search = False
            if not tools_are_explicit:
                stage = "model_capabilities"
                cat = await asyncio.to_thread(get_xai_grok_model_catalog, self.proxy)
                if cat.message:
                    logger.warning("xAI model catalog unavailable; hosted X Search disabled unless cached: {}", cat.message)
                info = cat.find(wire_model)
                supports_backend_search = bool(info and info.supports_backend_search)
            converted_tools = cast(list[dict[str, Any]], body.get("tools", []))
            if isinstance(configured_tools, list):
                converted_tools.extend(cast(list[dict[str, Any]], configured_tools))
            if supports_backend_search or configured_hosted_search:
                converted_tools = [t for t in converted_tools if not (isinstance(cast(object, t), dict) and t.get("type") == "function" and t.get("name") == "x_search")]
            if supports_backend_search:
                converted_tools.append({"type": "x_search"})
            body.update({"stream": True, "instructions": body["instructions"] or "", "include": ["reasoning.encrypted_content"],
                "tools": converted_tools, "tool_choice": tool_choice or "auto", "parallel_tool_calls": True,
                "stream_tool_calls": True, "max_output_tokens": max_tokens, "temperature": temperature,
                "reasoning": _build_reasoning_options(reasoning_effort)})
            if supports_backend_search or configured_hosted_search:
                body["max_turns"] = _HOSTED_SEARCH_MAX_TURNS
            if self._extra_body:
                body.update({k: v for k, v in self._extra_body.items() if k != "tools"})
                if tools_are_explicit and not isinstance(configured_tools, list):
                    body["tools"] = configured_tools
            headers = _build_headers(token.access, wire_model)
            stage = "xai_request"
            auth_retried = hosted_tool_retried = False
            retry_usage: LLMUsage | None = None
            while True:
                try:
                    content, tool_calls, finish_reason, usage, reasoning_content = await _request_xai(
                        DEFAULT_XAI_GROK_URL, headers, body, proxy=self.proxy,
                        on_content_delta=on_content_delta, on_thinking_delta=on_thinking_delta, on_tool_call_delta=on_tool_call_delta)
                    break
                except _XAIHTTPError as exc:
                    if exc.status_code != 401 or auth_retried:
                        raise
                    auth_retried, stage = True, "oauth_refresh"
                    token = await asyncio.to_thread(get_xai_oauth_token, proxy=self.proxy, force_refresh=True)
                    headers, stage = _build_headers(token.access, wire_model), "xai_request_after_oauth_refresh"
                except _XAIIncompleteHostedToolError as exc:
                    retry_usage = LLMUsage.combine(retry_usage, exc.usage)
                    if hosted_tool_retried or (exc.stream_output_emitted and on_stream_recover is None):
                        exc.usage = retry_usage
                        raise
                    hosted_tool_retried, stage = True, "hosted_tool_recovery"
                    logger.warning("xAI response ended with unfinished hosted tool(s): {}; retrying once", ", ".join(exc.tool_names))
                    if on_stream_recover is not None:
                        await on_stream_recover()
                    headers = _build_headers(token.access, wire_model)
            return LLMResponse(content=content, tool_calls=tool_calls, finish_reason=finish_reason,
                usage=LLMUsage.combine(retry_usage, usage), reasoning_content=reasoning_content)
        except Exception as exc:
            response = _xai_error_response(exc)
            logger.warning("xAI subscription request failed: stage={} type={} retryable={} status={} error_type={} error_code={} response_body={}",
                stage, type(exc).__name__, response.error_should_retry, response.error_status_code,
                response.error_type, response.error_code, getattr(exc, "response_body", None))
            return response

    async def chat(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None,
        model: str | None = None, max_tokens: int = 4096, temperature: float = 0.7,
        reasoning_effort: str | None = None, tool_choice: str | dict[str, Any] | None = None) -> LLMResponse:
        return await self._call_xai(messages, tools, model, max_tokens, temperature, reasoning_effort, tool_choice)

    async def chat_stream(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None,
        model: str | None = None, max_tokens: int = 4096, temperature: float = 0.7,
        reasoning_effort: str | None = None, tool_choice: str | dict[str, Any] | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None, on_thinking_delta: Callable[[str],
        Awaitable[None]] | None = None, on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_stream_recover: Callable[[], Awaitable[None]] | None = None) -> LLMResponse:
        return await self._call_xai(messages, tools, model, max_tokens, temperature, reasoning_effort,
            tool_choice, on_content_delta, on_thinking_delta, on_tool_call_delta, on_stream_recover)

    def get_default_model(self) -> str: return self.default_model

def _strip_model_prefix(model: str) -> str:
    return model.split("/", 1)[1] if model.startswith(("xai-grok/", "xai_grok/")) else model

def _build_reasoning_options(reasoning_effort: str | None) -> dict[str, str]:
    return {"summary": "concise", **({"effort": reasoning_effort} if reasoning_effort and reasoning_effort.lower() != "none" else {})}

def _build_headers(token: str, model: str) -> dict[str, str]:
    conv_id = str(uuid.uuid4())
    return {"Authorization": f"Bearer {token}", "X-XAI-Token-Auth": "xai-grok-cli",
        "x-authenticateresponse": "authenticate-response", "x-grok-client-version": XAI_CLIENT_VERSION,
        "x-grok-client-identifier": "nanobot", "x-grok-client-mode": "headless",
        "x-grok-conv-id": conv_id, "x-grok-req-id": str(uuid.uuid4()), "x-grok-model-override": model,
        "x-grok-session-id": conv_id, "x-grok-agent-id": str(uuid.uuid4()),
        "User-Agent": f"nanobot/{__version__} (python)", "accept": "text/event-stream", "content-type": "application/json"}

class _XAIHTTPError(RuntimeError):
    def __init__(self, message: str, *, status_code: int, retry_after: float | None = None,
        error_type: str | None = None, error_code: str | None = None, should_retry: bool | None = None,
        response_body: str | None = None):
        super().__init__(message)
        self.status_code, self.retry_after = status_code, retry_after
        self.error_type, self.error_code, self.should_retry, self.response_body = error_type, error_code, should_retry, response_body

class _XAIIncompleteHostedToolError(RuntimeError):
    should_retry = False

    def __init__(self, active_tools: list[dict[str, Any]], *, usage: LLMUsage | None, stream_output_emitted: bool = False) -> None:
        names = [str(event.get("name") or "hosted_tool") for event in active_tools]
        super().__init__("xAI ended the response before its hosted tool completed: " + ", ".join(names))
        self.tool_names, self.usage, self.stream_output_emitted = tuple(names), usage, stream_output_emitted

def _xai_hosted_tool_arguments(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return cast(dict[str, Any], value)
    if not isinstance(value, str) or not value.strip():
        return {}
    try:
        parsed = json.loads(value)
    except (TypeError, ValueError):
        return {}
    return cast(dict[str, Any], parsed) if isinstance(parsed, dict) else {}

async def _request_xai(url: str, headers: dict[str, str], body: dict[str, Any], *, proxy: str | None = None,
    on_content_delta: Callable[[str], Awaitable[None]] | None = None, on_thinking_delta: Callable[[str],
    Awaitable[None]] | None = None, on_tool_call_delta: Callable[[dict[str, Any]],
    Awaitable[None]] | None = None) -> tuple[str, list[ToolCallRequest], str, LLMUsage | None, str | None]:
    active_hosted_tools: dict[str, dict[str, Any]] = {}
    stream_output_emitted = False
    def forward_text(cb: Callable[[str], Awaitable[None]] | None) -> Callable[[str], Awaitable[None]] | None:
        if cb is None:
            return None
        async def _forward(delta: str) -> None:
            nonlocal stream_output_emitted
            if delta:
                stream_output_emitted = True
            await cb(delta)
        return _forward
    async def _track_and_forward_tool_event(event: dict[str, Any]) -> None:
        if event.get("kind") == "hosted_tool" and (call_id := event.get("call_id")):
            cid = str(call_id)
            if event.get("phase") == "start":
                active_hosted_tools[cid] = dict(event)
            elif event.get("phase") in {"end", "error"}:
                active_hosted_tools.pop(cid, None)
        if on_tool_call_delta is not None:
            await on_tool_call_delta(event)
    async def _on_response_event(event: dict[str, Any]) -> None:
        et = event.get("type")
        hosted: dict[str, Any] | None = None
        if et == "response.custom_tool_call_input.done":
            if cid := (event.get("item_id") or event.get("call_id") or event.get("id")):
                hosted = {"kind": "hosted_tool", "phase": "start", "call_id": str(cid), "name": "x_search",
                    "arguments": _xai_hosted_tool_arguments(event.get("input", event.get("arguments"))), "result": None}
        elif et in {"response.output_item.added", "response.output_item.done"} and isinstance((raw_item := event.get("item")), dict):
            item = cast(dict[str, Any], raw_item)
            cid = item.get("id") or item.get("call_id") or event.get("item_id")
            if cid and item.get("type") == "x_search_call":
                phase = "start" if et == "response.output_item.added" else "end"
                hosted = {"kind": "hosted_tool", "phase": phase, "call_id": str(cid), "name": "x_search",
                    "arguments": _xai_hosted_tool_arguments(item.get("action")),
                    "result": {"status": str(item.get("status") or "completed")} if phase == "end" else None}
            elif cid and et == "response.output_item.done" and item.get("type") == "custom_tool_call" and isinstance((tn := item.get("name")), str) and tn.startswith("x_"):
                hosted = {"kind": "hosted_tool", "phase": "end", "call_id": str(cid), "name": "x_search",
                    "arguments": _xai_hosted_tool_arguments(item.get("input", item.get("arguments"))), "result": {"name": tn}}
        if hosted is not None:
            await _track_and_forward_tool_event(hosted)
    result = await ResponsesBackend.sse_request(url, headers, body, proxy=proxy, error_factory=_build_xai_http_error,
        on_content_delta=forward_text(on_content_delta), on_tool_call_delta=_track_and_forward_tool_event,
        on_thinking_delta=forward_text(on_thinking_delta), on_response_event=_on_response_event)
    if result.finish_reason != "error" and active_hosted_tools:
        active = list(active_hosted_tools.values())
        for event in active:
            await _track_and_forward_tool_event({**event, "phase": "error", "result": None, "error": "xAI ended the response before this hosted tool completed."})
        raise _XAIIncompleteHostedToolError(active, usage=result.usage, stream_output_emitted=stream_output_emitted)
    return result.content or "", result.tool_calls, result.finish_reason, result.usage, result.reasoning_content

def _build_xai_http_error(status_code: int, headers: httpx.Headers, raw: str) -> _XAIHTTPError:
    retry_after = LLMProvider._extract_retry_after_from_headers(headers)  # pyright: ignore[reportPrivateUsage]
    error_type, error_code = LLMProvider._extract_error_type_code(raw)  # pyright: ignore[reportPrivateUsage]
    response_body = _bounded_error_body(raw)
    return _XAIHTTPError(_friendly_error(status_code, response_body), status_code=status_code,
        retry_after=retry_after, error_type=error_type, error_code=error_code,
        should_retry=LLMProvider.retryable_http_status(status_code, error_type, error_code, raw), response_body=response_body)

def _bounded_error_body(raw: str) -> str | None:
    if not (text := raw.strip()):
        return None
    try:
        payload = json.loads(text)
    except (TypeError, ValueError):
        pass
    else:
        text = json.dumps(_redact_error_payload(payload), ensure_ascii=False, separators=(",", ":"))
    text = " ".join(re.sub(r"(?i)(bearer\s+)[a-z0-9._~+/=-]+", r"\1[REDACTED]", text).split())
    return f"{text[:_MAX_ERROR_BODY_CHARS]}…" if len(text) > _MAX_ERROR_BODY_CHARS else text

def _redact_error_payload(payload: Any) -> Any:
    if isinstance(payload, dict):
        return {k: ("[REDACTED]" if re.sub("[^a-z0-9]", "", k.casefold()) in _SENSITIVE_ERROR_KEYS else _redact_error_payload(v))
            for k, v in cast(dict[str, Any], payload).items()}
    return [_redact_error_payload(v) for v in cast(list[Any], payload)] if isinstance(payload, list) else payload

def _friendly_error(status_code: int, response_body: str | None = None) -> str:
    message = {401: "xAI rejected the login. Sign in again with `nanobot provider login xai-grok`.",
        403: "This xAI account or subscription cannot access the Grok subscription endpoint.",
        426: "xAI requires a newer Grok client version. Update nanobot and try again.",
        429: "xAI usage quota or rate limit reached. Please try again later."}.get(status_code,
        f"xAI subscription endpoint returned HTTP {status_code}.")
    return f"{message} Response body: {response_body}" if response_body else message

def _xai_error_response(exc: Exception) -> LLMResponse:
    if isinstance(exc, XAIOAuthReauthRequiredError):
        return LLMResponse(content="xAI authorization expired. Please sign in again.",
            finish_reason="error", error_kind="oauth_auth_required", error_should_retry=False)
    status_code, should_retry = getattr(exc, "status_code", None), getattr(exc, "should_retry", None)
    error_kind: str | None = None
    if isinstance(exc, (httpx.TimeoutException, asyncio.TimeoutError)):
        error_kind, should_retry = "timeout", True if should_retry is None else should_retry
    elif isinstance(exc, (ConnectionError, httpx.NetworkError, httpx.TransportError)):
        error_kind, should_retry = "connection", True if should_retry is None else should_retry
    elif isinstance(exc, _XAIHTTPError):
        error_kind = "http"
    elif isinstance(exc, _XAIIncompleteHostedToolError):
        error_kind = "provider"
    if status_code is not None and should_retry is None:
        should_retry = LLMProvider.retryable_http_status(int(status_code), getattr(exc, "error_type", None), getattr(exc, "error_code", None), None)
    retry_after, usage = getattr(exc, "retry_after", None), getattr(exc, "usage", None)
    return LLMResponse(content=f"Error calling xAI ({type(exc).__name__}): {str(exc).strip() or 'unexpected error'}",
        finish_reason="error", usage=usage if isinstance(usage, LLMUsage) else None, retry_after=retry_after,
        error_status_code=int(status_code) if status_code is not None else None, error_kind=error_kind,
        error_type=getattr(exc, "error_type", None), error_code=getattr(exc, "error_code", None),
        error_retry_after_s=retry_after, error_should_retry=should_retry)

def get_xai_grok_model_catalog(proxy: str | None = None, *, refresh: bool = False) -> OAuthModelCatalogSnapshot:
    account_key = catalog_account_key(getattr(get_xai_oauth_login_status(), "account_id", None))
    return _XAI_GROK_MODEL_CATALOG.get(cache_key=f"{get_xai_oauth_storage_path()}\0{account_key}\0{proxy or ''}", proxy=proxy, refresh=refresh)

def invalidate_xai_grok_model_catalog() -> None: _XAI_GROK_MODEL_CATALOG.invalidate()

def _fetch_xai_grok_models(proxy: str | None) -> tuple[ProviderModelSpec, ...]:
    try:
        token = get_xai_oauth_token(proxy=proxy)
    except XAIOAuthReauthRequiredError:
        raise OAuthCatalogAuthRequiredError() from None
    headers = {"Authorization": f"Bearer {token.access}", "X-XAI-Token-Auth": "xai-grok-cli",
        "x-grok-client-version": XAI_CLIENT_VERSION, "x-grok-client-identifier": "nanobot",
        "x-grok-client-mode": "headless", "User-Agent": f"nanobot/{__version__} (python)", "accept": "application/json"}
    claims: dict[str, Any] = {}
    if len(parts := token.access.split(".")) >= 2 and parts[1]:
        try:
            decoded = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
            if isinstance(decoded, dict):
                claims = cast(dict[str, Any], decoded)
        except (ValueError, TypeError):
            pass
    user_id = (claims.get("principal_id") or claims.get("sub")) if claims.get("principal_type") == "Team" else claims.get("sub")
    if isinstance(user_id, str) and user_id:
        headers["x-userid"] = user_id
    email = claims.get("email")
    if not isinstance(email, str) or "@" not in email:
        email = token.account_id if token.account_id and "@" in token.account_id else None
    if email:
        headers["x-email"] = email
    client_kwargs: dict[str, Any] = {"timeout": 10.0, "follow_redirects": False, **({"proxy": proxy, "trust_env": False} if proxy else {})}
    with httpx.Client(**client_kwargs) as client:
        response = client.get(DEFAULT_XAI_GROK_MODELS_URL, headers=headers)
    response.raise_for_status()
    payload: Any = response.json()
    if isinstance(payload, dict):
        pm = cast(dict[str, Any], payload)
        rows: Any = pm["data"] if isinstance(pm.get("data"), list) else pm.get("models")
    else:
        rows = payload
    fallback_by_id = catalog.fallback_by_wire_id("xai_grok")
    models: list[ProviderModelSpec] = []
    seen: set[str] = set()
    for row in catalog.model_rows(rows):
        meta = catalog.mapping(row.get("_meta"))
        if not (raw_id := (catalog.first_text(row, "id", "model", "modelId", "name") or catalog.first_text(meta, "id", "model", "modelId"))):
            continue
        if (wire_id := raw_id.split("/", 1)[-1]) in seen:
            continue
        seen.add(wire_id)
        fb = fallback_by_id.get(wire_id)
        label = catalog.first_text(row, "display_name", "label", "name") or catalog.first_text(meta, "display_name", "label", "name")
        if not label or label == raw_id:
            label = fb.label if fb is not None else wire_id
        cur, supports_search = row, False
        while cur:
            if (val := next((cur.get(k) for k in ("supports_backend_search", "supportsBackendSearch") if isinstance(cur.get(k), bool)), None)) is not None:
                supports_search = val
                break
            cur = catalog.mapping(cur.get("_meta"))
        models.append(ProviderModelSpec(id=f"xai-grok/{wire_id}", label=label,
            description=catalog.first_text(row, "description") or catalog.first_text(meta, "description") or (fb.description if fb is not None else ""),
            owned_by=catalog.first_text(row, "owned_by", "owner", "organization") or catalog.first_text(meta, "owned_by", "owner", "organization") or (fb.owned_by if fb is not None else "xAI"),
            context_window=catalog.positive_int(row, "context_window", "context_length") or catalog.positive_int(meta, "context_window", "context_length") or (fb.context_window if fb is not None else None),
            reasoning_efforts=catalog.text_values(row.get("reasoning_efforts", meta.get("reasoning_efforts")), "effort", "value", "id"),
            supports_backend_search=supports_search))
    return tuple(models)
_XAI_GROK_MODEL_CATALOG = OAuthModelCatalog(fallback_models=catalog.fallback_models("xai_grok"), fetch=_fetch_xai_grok_models)
