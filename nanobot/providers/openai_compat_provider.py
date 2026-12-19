# pyright: reportPrivateImportUsage=false

from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import json
import os
import secrets
import string
import time
import uuid
from collections import deque
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from ipaddress import ip_address
from types import MethodType
from typing import TYPE_CHECKING, Any, TypeVar, cast
from urllib.parse import urlparse
from urllib.request import getproxies, proxy_bypass

from loguru import logger

from nanobot.providers import langfuse as tracing
from nanobot.providers.base import (
    SYNTHETIC_USER_CONTENT,
    LLMProvider,
    LLMResponse,
    LLMUsage,
    ProviderCallContext,
    ProviderConversationState,
    ToolCallRequest,
    parse_tool_arguments,
    resolve_stream_idle_timeout_s,
    tool_arguments_json_for_replay,
)
from nanobot.providers.images import prepare_inline_images
from nanobot.providers.model_api import (
    ModelAPICapabilities,
    ResponsesCapabilities,
    hosted_web_search_enabled,
    is_direct_openai_base,
    is_hosted_web_search_tool,
)
from nanobot.providers.openai_responses import ResponsesBackend, responses_state_matches
from nanobot.providers.openai_responses.errors import (
    RESPONSES_FEATURES,
    is_unsupported_feature_error,
    response_error_details,
)
from nanobot.providers.registry import KIMI_K3_MODELS, MINIMAX_EFFORT_MODELS
from nanobot.providers.request_body import merge_request_body as _deep_merge

if TYPE_CHECKING:
    from openai import AsyncOpenAI as AsyncOpenAIType

    from nanobot.providers.registry import ProviderSpec

# Module-level placeholder — set lazily by _ensure_client on first real
# use, or replaced by tests via ``patch(...)``.  Kept as a plain name so
# that ``unittest.mock.patch`` can find and replace it.
AsyncOpenAI: Any = None

_GEMINI_SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator"
_PROXY_ENV_KEYS = (
    "ALL_PROXY",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "all_proxy",
    "https_proxy",
    "http_proxy",
)


def _normalize_proxy_url(proxy: str) -> str:
    """Normalize proxy URL aliases accepted by common proxy clients."""
    value = proxy.strip()
    scheme, separator, remainder = value.partition("://")
    if separator and scheme.lower() == "socks":
        return f"socks5://{remainder}"
    return value


def _legacy_socks_env_proxy(api_base: str | None) -> tuple[bool, str | None]:
    """Resolve env proxy settings when a legacy ``socks://`` URL is present.

    httpx rejects the generic ``socks://`` alias while many desktop proxy
    applications export it.  Creating an explicit client avoids the SDK
    parsing the invalid alias, while still preferring the scheme-specific
    HTTP(S) proxy and respecting ``NO_PROXY`` for the provider endpoint.
    """
    if not any(
        (value := os.environ.get(key))
        and value.strip().lower().startswith("socks://")
        for key in _PROXY_ENV_KEYS
    ):
        return False, None

    parsed = urlparse(api_base or "https://api.openai.com")
    if parsed.hostname and proxy_bypass(parsed.hostname):
        return True, None

    proxies = getproxies()
    scheme = parsed.scheme.lower() or "https"
    proxy = proxies.get(scheme) or proxies.get("all")
    return True, _normalize_proxy_url(proxy) if proxy else None


def _is_named_function_tool(tool: object, name: str) -> bool:
    if not isinstance(tool, dict):
        return False
    record = cast(dict[object, object], tool)
    if record.get("type") != "function":
        return False
    function = record.get("function")
    if isinstance(function, dict):
        return cast(dict[object, object], function).get("name") == name
    return record.get("name") == name

_ALLOWED_MSG_KEYS = frozenset({
    "role", "content", "tool_calls", "tool_call_id", "name",
    "reasoning_content", "extra_content",
})
_ALNUM = string.ascii_letters + string.digits

_STANDARD_TC_KEYS = frozenset({"id", "type", "index", "function"})
_STANDARD_FN_KEYS = frozenset({"name", "arguments"})
_DEFAULT_OPENROUTER_HEADERS = {
    "HTTP-Referer": "https://github.com/HKUDS/nanobot",
    "X-OpenRouter-Title": "nanobot",
    "X-OpenRouter-Categories": "cli-agent,personal-agent",
}
_KIMI_THINKING_MODELS: frozenset[str] = frozenset({
    "kimi-k2.5",
    "kimi-k2.6",
    "kimi-k2.7",
    "kimi-k2.7-code",
    "kimi-k2.7-code-highspeed",
    "k2.6-code-preview",
})
_KIMI_ALWAYS_THINKING_MODELS: frozenset[str] = frozenset({
    "kimi-k2.7-code",
    "kimi-k2.7-code-highspeed",
})
_KIMI_SERVER_MANAGED_TEMPERATURE_MODELS: frozenset[str] = frozenset({
    "kimi-k2.5",
    "kimi-k2.6",
})
# Thinking-capable MiMo models per Xiaomi docs (see
# tests/providers/test_xiaomi_mimo_thinking.py). mimo-v2-flash is omitted
# because it does not support thinking.
_MIMO_V26_MODELS = frozenset({"mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.6-pro-ultraspeed"})
_MIMO_THINKING_MODELS: frozenset[str] = frozenset({
    *_MIMO_V26_MODELS,
    "mimo-v2.5-pro",
    "mimo-v2.5",
    "mimo-v2-pro",
    "mimo-v2-omni",
})
_OPENAI_COMPAT_REQUEST_TIMEOUT_S = 120.0
_PERSISTENT_REASONING_TIMEOUT_S = 24 * 60 * 60.0


class _ChatStreamCloseError(Exception):
    """A stream finished without a primary error, but its cleanup failed."""


class _ChatStreamCallbackError(Exception):
    def __init__(self, error: Exception) -> None:
        super().__init__(str(error))
        self.error = error


_Delta = TypeVar("_Delta")


async def _emit_chat_delta(callback: Callable[[_Delta], Awaitable[None]], delta: _Delta) -> None:
    try:
        await callback(delta)
    except Exception as error:
        raise _ChatStreamCallbackError(error) from error


@asynccontextmanager
async def _managed_chat_stream(chat_stream: Any) -> AsyncGenerator[Any, None]:
    try:
        yield chat_stream
    except BaseException as primary_error:
        try:
            await chat_stream.close()
        except Exception as close_error:
            logger.warning(
                "OpenAI chat stream cleanup failed after {}: {}",
                type(primary_error).__name__, close_error,
            )
        raise
    else:
        try:
            await chat_stream.close()
        except Exception as close_error:
            raise _ChatStreamCloseError(str(close_error)) from close_error


# Maps ProviderSpec.thinking_style → extra_body builder.
_THINKING_STYLE_MAP: dict[
    str,
    Callable[[bool], dict[str, Any]],
] = {
    "thinking_type": lambda on: {"thinking": {"type": "enabled" if on else "disabled"}},
    "enable_thinking": lambda on: {"enable_thinking": on},
    "reasoning_split": lambda on: {"reasoning_split": on},
}
_GATEWAY_REASONING_STYLE_MAP: dict[
    str,
    Callable[[str], dict[str, Any]],
] = {
    "reasoning_effort": lambda effort: {"reasoning": {"effort": effort}},
}
_QWEN_THINKING_MODELS: frozenset[str] = frozenset({
    "qwen3.7-max",
    "qwen3.7-plus",
    "qwen3.6-max-preview",
    "qwen3.6-plus",
    "qwen3.6-flash",
    "qwen3.5-plus",
    "qwen3.5-flash",
})

_MODEL_THINKING_STYLES: dict[str, str] = {
    **dict.fromkeys(_KIMI_THINKING_MODELS, "thinking_type"),
    **dict.fromkeys(_MIMO_THINKING_MODELS, "thinking_type"),
    **dict.fromkeys(_QWEN_THINKING_MODELS, "enable_thinking"),
}


def _model_slug(model_name: str) -> str:
    return model_name.lower().rsplit("/", 1)[-1]


def _requires_max_completion_tokens(model_name: str) -> bool:
    slug = _model_slug(model_name)
    return slug in KIMI_K3_MODELS or "gpt-5" in slug or any(
        slug == p or slug.startswith((p + "-", p + ".")) for p in ("o1", "o3", "o4")
    )


def _model_thinking_style(model_name: str) -> str:
    return _MODEL_THINKING_STYLES.get(_model_slug(model_name), "")


def _thinking_styles_for(spec: ProviderSpec | None, model_name: str) -> list[str]:
    styles: list[str] = []
    if spec and spec.thinking_style:
        styles.append(spec.thinking_style)
    elif spec and spec.name == "zhipu" and _model_slug(model_name) in {
        "glm-4.6", "glm-4.7", "glm-5", "glm-5.1", "glm-5.2",
    }:
        # Keep this model-specific: GLM-5.3 requires thinking and cannot disable it.
        styles.append("thinking_type")
    model_style = _model_thinking_style(model_name)
    if model_style and model_style not in styles:
        styles.append(model_style)
    return styles


def _thinking_extra_body(style: str, thinking_enabled: bool) -> dict[str, Any] | None:
    builder = _THINKING_STYLE_MAP.get(style)
    return builder(thinking_enabled) if builder else None


def _gateway_reasoning_extra_body(style: str, effort: str | None) -> dict[str, Any] | None:
    if not effort:
        return None
    builder = _GATEWAY_REASONING_STYLE_MAP.get(style)
    return builder(effort) if builder else None


def _openai_compat_timeout_s() -> float:
    return _float_env("NANOBOT_OPENAI_COMPAT_TIMEOUT_S", _OPENAI_COMPAT_REQUEST_TIMEOUT_S)


def _float_env(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = float(raw)
    except (TypeError, ValueError):
        logger.warning("Ignoring invalid {}={!r}; using {}", name, raw, default)
        return default
    if value <= 0:
        logger.warning("Ignoring non-positive {}={!r}; using {}", name, raw, default)
        return default
    return value


def _short_tool_id() -> str:
    """9-char alphanumeric ID compatible with all providers (incl. Mistral)."""
    return "".join(secrets.choice(_ALNUM) for _ in range(9))


def _get(obj: object, key: str) -> Any:
    if isinstance(obj, dict):
        return cast(dict[str, Any], obj).get(key)
    return getattr(obj, key, None)


def _coerce_dict(value: object) -> dict[str, Any] | None:
    if value is None:
        return None
    if isinstance(value, dict):
        return cast(dict[str, Any], value) if value else None
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        dumped: object = model_dump()
        if isinstance(dumped, dict) and dumped:
            return cast(dict[str, Any], dumped)
    return None


def _extract_tc_extras(tc: Any) -> tuple[
    dict[str, Any] | None,
    dict[str, Any] | None,
    dict[str, Any] | None,
]:
    extra_content = _coerce_dict(_get(tc, "extra_content"))

    tc_dict = _coerce_dict(tc)
    prov = None
    fn_prov = None
    if tc_dict is not None:
        leftover = {k: v for k, v in tc_dict.items()
                    if k not in _STANDARD_TC_KEYS and k != "extra_content" and v is not None}
        if leftover:
            prov = leftover
        fn = _coerce_dict(tc_dict.get("function"))
        if fn is not None:
            fn_leftover = {k: v for k, v in fn.items()
                          if k not in _STANDARD_FN_KEYS and v is not None}
            if fn_leftover:
                fn_prov = fn_leftover
    else:
        prov = _coerce_dict(_get(tc, "provider_specific_fields"))
        fn_obj = _get(tc, "function")
        if fn_obj is not None:
            fn_prov = _coerce_dict(_get(fn_obj, "provider_specific_fields"))

    return extra_content, prov, fn_prov


def _uses_openrouter_attribution(spec: "ProviderSpec | None", api_base: str | None) -> bool:
    if spec and spec.name == "openrouter":
        return True
    return bool(api_base and "openrouter" in api_base.lower())


def _uses_opencode_affinity(spec: ProviderSpec | None, api_base: str | None) -> bool:
    if spec and spec.name in {"opencode", "opencode_zen", "opencode_go"}:
        return True
    host = (urlparse(api_base or "").hostname or "").rstrip(".")
    return host == "opencode.ai" or host.endswith(".opencode.ai")


_RESPONSES_FAILURE_THRESHOLD = 3
_RESPONSES_PROBE_INTERVAL_S = 300


def _is_local_endpoint(
    spec: "ProviderSpec | None",
    api_base: str | None,
) -> bool:
    if spec and spec.is_local:
        return True
    if not api_base:
        return False
    raw = api_base.strip().lower()
    parsed = urlparse(raw if "://" in raw else f"//{raw}")
    try:
        host = parsed.hostname
    except ValueError:
        return False
    if host in {"localhost", "host.docker.internal"}:
        return True
    if not host:
        return False
    try:
        addr = ip_address(host)
    except ValueError:
        return False
    return addr.is_loopback or addr.is_private


def _responses_circuit_key(
    model: str | None,
    default_model: str,
    reasoning_effort: str | None,
) -> str:
    model_name = (model or default_model).lower()
    effort = reasoning_effort.lower() if isinstance(reasoning_effort, str) else ""
    return f"{model_name}:{effort}"


def _apply_extra_tools(merged: dict[str, Any], extra_body: dict[str, Any]) -> None:
    if "tools" not in extra_body:
        return
    current = merged.get("tools")
    configured = extra_body["tools"]
    merged["tools"] = [*current, *configured] if isinstance(current, list) and isinstance(configured, list) else configured


def _merge_unique_list(base: object, override: object) -> object:
    if not isinstance(base, list) or not isinstance(override, list):
        return override
    result: list[object] = []
    seen: set[str] = set()
    for value in [
        *cast(list[object], base),
        *cast(list[object], override),
    ]:
        try:
            key = json.dumps(value, sort_keys=True, ensure_ascii=False)
        except Exception:
            key = repr(value)
        if key in seen:
            continue
        seen.add(key)
        result.append(value)
    return result


def _merge_chat_extra_body(
    kwargs: dict[str, Any],
    extra_body: dict[str, Any],
) -> dict[str, Any]:
    regular_extra = {key: value for key, value in extra_body.items() if key != "tools"}
    merged = dict(kwargs)
    if regular_extra:
        existing = kwargs.get("extra_body", {})
        merged["extra_body"] = _deep_merge(existing, regular_extra)

    _apply_extra_tools(merged, extra_body)

    return merged


def _merge_responses_extra_body(
    body: dict[str, Any],
    extra_body: dict[str, Any],
) -> dict[str, Any]:
    reserved = {"include", "tools"}
    regular_extra = {key: value for key, value in extra_body.items() if key not in reserved}
    merged = _deep_merge(body, regular_extra)

    if "include" in extra_body:
        merged["include"] = _merge_unique_list(body.get("include"), extra_body["include"])

    _apply_extra_tools(merged, extra_body)

    return merged


async def _chat_completion(client: AsyncOpenAIType, **body: Any) -> object:
    from openai import AsyncOpenAI as StandardClient
    from openai import AsyncStream, RequestOptions
    from openai.types.chat import ChatCompletion

    # Langfuse can wrap create process-wide without changing the client class.
    # A proxy can pass isinstance checks, so require an ordinary bound method.
    create = client.chat.completions.create
    if type(client) is not StandardClient or type(create) is not MethodType or tracing.requested():
        return cast(object, await create(**body))

    # Messages and tools are already JSON. Keep the SDK's transport and SSE
    # decoder, without walking the entire history through its typed parameter schema.
    options: RequestOptions = {"security": {"bearer_auth": True}}
    if "extra_headers" in body:
        options["headers"] = body.pop("extra_headers")
    if "extra_body" in body:
        options["extra_json"] = body.pop("extra_body")
    if "timeout" in body:
        options["timeout"] = body.pop("timeout")
    # The accumulator consumes each JSON event directly, including vendor fields.
    stream = body.get("stream", False)
    return await client.post(
        "/chat/completions", body=body, options=options, cast_to=object if stream else ChatCompletion,
        stream=stream, stream_cls=AsyncStream[object],
    )


class OpenAICompatProvider(LLMProvider):
    """Provider for OpenAI-compatible Chat Completions and Responses endpoints.

    Receives a resolved ``ProviderSpec`` from the caller — no internal
    registry lookups needed.
    """

    _chat_accepts_provider_context = True

    def __init__(
        self,
        api_key: str | None = None,
        api_base: str | None = None,
        default_model: str = "gpt-4o",
        extra_headers: dict[str, str] | None = None,
        spec: ProviderSpec | None = None,
        extra_body: dict[str, Any] | None = None,
        model_api: ModelAPICapabilities | None = None,
        extra_query: dict[str, str] | None = None,
        proxy: str | None = None,
        provider_name: str = "openai",
    ):
        super().__init__(api_key, api_base, provider_name=provider_name)
        self.default_model = default_model
        self.extra_headers = extra_headers or {}
        self._spec = spec
        self._preset_model_api = model_api
        self._extra_body = (
            spec.responses.request_extra_body(extra_body)
            if spec and spec.responses is not None else dict(extra_body or {})
        )
        experimental = _get(self._extra_body.get("reasoning"), "experimental")
        self._persistent_requested = isinstance(experimental, dict) and "persistent" in experimental
        self._extra_query = extra_query or {}
        self._proxy = proxy or None
        self._responses = ResponsesBackend()

        effective_base = api_base or (spec.default_api_base if spec else None) or None
        self._effective_base = effective_base
        self._default_headers = {"x-session-affinity": uuid.uuid4().hex}
        if _uses_openrouter_attribution(spec, effective_base):
            self._default_headers.update(_DEFAULT_OPENROUTER_HEADERS)
        if extra_headers:
            self._default_headers.update(extra_headers)
        self._opencode_session_affinity = _uses_opencode_affinity(spec, effective_base) and not any(
            name.lower() == "x-opencode-session" for name in self.extra_headers
        )
        if self._opencode_session_affinity:
            # Calls without conversation context still need a stable routing header.
            self._default_headers["x-opencode-session"] = uuid.uuid4().hex
        self._api_key_for_client = api_key or "no-key"
        self._is_local = _is_local_endpoint(spec, effective_base)

        # Lazy-init: the OpenAI client and its httpx transport are expensive
        # to create (~700 ms on Windows). Defer until first use.
        self._client: AsyncOpenAIType | None = None
        self._client_lock = asyncio.Lock()

        # Responses API circuit breaker: skip after repeated failures,
        # probe again after _RESPONSES_PROBE_INTERVAL_S seconds.
        self._responses_failures: dict[str, int] = {}
        self._responses_tripped_at: dict[str, float] = {}

    def _build_client(self) -> None:
        import httpx

        timeout_s = _openai_compat_timeout_s()
        http_client: httpx.AsyncClient | None = None
        if self._proxy:
            http_client = httpx.AsyncClient(
                timeout=timeout_s,
                proxy=_normalize_proxy_url(self._proxy),
                trust_env=False,
                follow_redirects=True,
            )
        elif self._is_local:
            # Local model servers (Ollama, llama.cpp, vLLM) often close idle
            # HTTP connections before the client-side keepalive expires. When
            # two LLM calls happen seconds apart, the second may grab a dead
            # pooled connection, causing a transient APIConnectionError on every first
            # attempt. Disabling keepalive for local endpoints avoids this by
            # opening a fresh connection for each request, which is cheap on a
            # LAN. Cloud providers benefit from keepalive, so we leave the
            # default pool settings for them.
            # Also disable proxy for local endpoints: when the host has
            # HTTP_PROXY / HTTPS_PROXY / ALL_PROXY set, httpx would try to
            # route local traffic through the proxy, which typically cannot
            # reach localhost or LAN addresses.
            _local_limits = httpx.Limits(keepalive_expiry=0)
            http_client = httpx.AsyncClient(
                limits=_local_limits,
                timeout=timeout_s,
                transport=httpx.AsyncHTTPTransport(proxy=None, limits=_local_limits),
            )
        else:
            has_legacy_socks_env, env_proxy = _legacy_socks_env_proxy(self._effective_base)
            if has_legacy_socks_env:
                http_client = httpx.AsyncClient(
                    timeout=timeout_s,
                    proxy=env_proxy,
                    trust_env=False,
                    follow_redirects=True,
                )
        # When http_client stays None, the SDK creates DefaultAsyncHttpxClient,
        # which reads normal proxy env vars via trust_env=True and supplies its
        # own connection limits and redirect handling.
        self._client = AsyncOpenAI(
            api_key=self._api_key_for_client,
            base_url=self._effective_base,
            default_headers=self._default_headers,
            default_query=self._extra_query or None,
            max_retries=0,
            timeout=timeout_s,
            http_client=http_client,
        )

    async def _ensure_client(self) -> AsyncOpenAIType:
        if self._client is not None:
            return self._client
        async with self._client_lock:
            if self._client is not None:
                return self._client
            global AsyncOpenAI
            if AsyncOpenAI is None:
                trace = tracing.requested()
                if trace and importlib.util.find_spec("langfuse"):
                    from langfuse.openai import AsyncOpenAI as _AsyncOpenAI
                else:
                    if trace:
                        logger.warning(
                            "LANGFUSE_SECRET_KEY is set but langfuse is not installed; "
                            "run `nanobot plugins enable langfuse` to enable tracing"
                        )
                    from openai import AsyncOpenAI as _AsyncOpenAI
                AsyncOpenAI = _AsyncOpenAI

            self._build_client()
            if self._client is None:
                raise RuntimeError("OpenAI client initialization did not produce a client")
            return self._client

    async def aclose(self) -> None:
        try:
            await self._responses.aclose()
        finally:
            client, self._client = self._client, None
            if client is not None:
                await client.close()

    @classmethod
    def _apply_cache_control(
        cls,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]] | None]:
        """Inject cache_control markers for prompt caching."""
        cache_marker = {"type": "ephemeral"}
        new_messages = list(messages)

        def _mark(msg: dict[str, Any]) -> dict[str, Any]:
            content = msg.get("content")
            if isinstance(content, str):
                return {**msg, "content": [
                    {"type": "text", "text": content, "cache_control": cache_marker},
                ]}
            if isinstance(content, list) and content:
                nc = list(cast(list[dict[str, Any]], content))
                nc[-1] = {**nc[-1], "cache_control": cache_marker}
                return {**msg, "content": nc}
            return msg

        if new_messages and new_messages[0].get("role") == "system":
            new_messages[0] = _mark(new_messages[0])
        if len(new_messages) >= 3:
            # A textless call has no content block; mark its tool result instead.
            use_result = new_messages[-1].get("role") == "tool" and not new_messages[-2].get("content")
            index = -1 if use_result else -2
            new_messages[index] = _mark(new_messages[index])

        new_tools = tools
        if tools:
            new_tools = list(tools)
            for idx in cls._tool_cache_marker_indices(new_tools):
                new_tools[idx] = {**new_tools[idx], "cache_control": cache_marker}
        return new_messages, new_tools

    @staticmethod
    def _normalize_tool_call_id(tool_call_id: Any) -> Any:
        """Normalize to a provider-safe 9-char alphanumeric form."""
        if not isinstance(tool_call_id, str):
            return tool_call_id
        if len(tool_call_id) == 9 and tool_call_id.isalnum():
            return tool_call_id
        return hashlib.sha1(tool_call_id.encode()).hexdigest()[:9]

    def _should_normalize_tool_call_ids(self) -> bool:
        return bool(self._spec and self._spec.name == "mistral")

    @staticmethod
    def _coerce_content_to_string(content: Any) -> str | None:
        """Coerce block/list content into plain text for strict string-only APIs."""
        if content is None or isinstance(content, str):
            return content
        text = OpenAICompatProvider._extract_text_content(content)
        if isinstance(text, str) and text:
            return text
        try:
            dumped = json.dumps(content, ensure_ascii=False)
        except Exception:
            dumped = str(content)
        return dumped or "(empty)"

    def _sanitize_messages(
        self,
        messages: list[dict[str, Any]],
        model: str | None = None,
    ) -> list[dict[str, Any]]:
        sanitized = LLMProvider._sanitize_request_messages(messages, _ALLOWED_MSG_KEYS)
        id_map: dict[str, str] = {}
        pending_tool_ids: dict[str, deque[str]] = {}
        force_string_content = False
        if self._spec and self._spec.name == "deepseek":
            metadata = self._spec.model_metadata(model or self.default_model)
            force_string_content = metadata is None or "image" not in metadata.input_modalities
        normalize_tool_ids = self._should_normalize_tool_call_ids()
        strip_reasoning = bool(
            self._spec
            and getattr(self._spec, "strip_history_reasoning_content", False)
        )
        if strip_reasoning:
            for msg in sanitized:
                msg.pop("reasoning_content", None)
        is_gemini = self._spec is not None and self._spec.name == "gemini"
        if is_gemini:
            sanitized = self._ensure_gemini_thought_signatures(sanitized)

        def map_id(value: Any) -> Any:
            if not isinstance(value, str):
                return value
            if not normalize_tool_ids:
                return value
            return id_map.setdefault(value, self._normalize_tool_call_id(value))

        def unique_tool_id(value: Any, used_ids: set[str], idx: int) -> str:
            if isinstance(value, str) and value:
                base = map_id(value)
            else:
                base = _short_tool_id()
            if not isinstance(base, str) or not base:
                base = _short_tool_id()
            if base not in used_ids:
                return base
            seed = value if isinstance(value, str) and value else base
            salt = 1
            while True:
                candidate = self._normalize_tool_call_id(f"{seed}:{idx}:{salt}")
                if isinstance(candidate, str) and candidate not in used_ids:
                    return candidate
                salt += 1

        def map_tool_result_id(value: Any) -> Any:
            if not isinstance(value, str):
                return value
            queue = pending_tool_ids.get(value)
            if queue:
                mapped = queue.popleft()
                if not queue:
                    pending_tool_ids.pop(value, None)
                return mapped
            return map_id(value)

        for clean in sanitized:
            tool_calls_value = cast(object, clean.get("tool_calls"))
            if isinstance(tool_calls_value, list):
                normalized: list[Any] = []
                used_ids: set[str] = set()
                for idx, tc in enumerate(cast(list[object], tool_calls_value)):
                    if not isinstance(tc, dict):
                        normalized.append(tc)
                        continue
                    tc_clean = dict(cast(dict[str, Any], tc))
                    raw_id = tc_clean.get("id")
                    mapped_id = unique_tool_id(raw_id, used_ids, idx)
                    tc_clean["id"] = mapped_id
                    used_ids.add(mapped_id)
                    if isinstance(raw_id, str) and raw_id:
                        pending_tool_ids.setdefault(raw_id, deque()).append(mapped_id)
                    function = cast(object, tc_clean.get("function"))
                    if isinstance(function, dict):
                        function_clean = dict(cast(dict[str, Any], function))
                        if "arguments" in function_clean:
                            function_clean["arguments"] = tool_arguments_json_for_replay(
                                function_clean.get("arguments")
                            )
                        else:
                            function_clean["arguments"] = "{}"
                        tc_clean["function"] = function_clean
                    normalized.append(tc_clean)
                clean["tool_calls"] = normalized
            if "tool_call_id" in clean and clean["tool_call_id"]:
                clean["tool_call_id"] = map_tool_result_id(clean["tool_call_id"])
            if (
                force_string_content
                and not self._contains_image_content(clean.get("content"))
                and not (clean.get("role") == "assistant" and clean.get("tool_calls"))
            ):
                clean["content"] = self._coerce_content_to_string(clean.get("content"))
        messages = self._enforce_role_alternation(sanitized)
        if is_gemini:
            # A checkpoint can leave an intact call/result pair as the first turn.
            for i, msg in enumerate(messages):
                if msg.get("role") != "system":
                    if msg.get("role") == "assistant" and msg.get("tool_calls"):
                        messages.insert(i, {"role": "user", "content": SYNTHETIC_USER_CONTENT})
                    break
        return messages

    @staticmethod
    def _gemini_thought_signature(tool_call: dict[str, Any]) -> str | None:
        """Return Gemini's thought signature attached to a tool call, if any.

        Gemini's OpenAI-compatible endpoint returns tool calls with an
        ``extra_content`` field: ``{"google": {"thought_signature": "..."}}``.
        nanobot preserves it through the parse -> serialize round-trip so
        replayed calls stay valid. Calls produced by other providers (e.g.
        after a mid-conversation model switch) carry no signature.
        """
        extra = tool_call.get("extra_content")
        if not isinstance(extra, dict):
            return None
        google = cast(dict[str, Any], extra).get("google")
        if not isinstance(google, dict):
            return None
        signature = cast(dict[str, Any], google).get("thought_signature")
        if isinstance(signature, str) and signature:
            return signature
        return None

    def _ensure_gemini_thought_signatures(
        self, messages: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """Keep migrated tool history wire-valid without losing tool context.

        Gemini requires the first call in each function-call step to carry a
        thought signature. Native parallel calls intentionally leave later
        calls unsigned, so they must remain in their original order. For a
        fully unsigned step imported from another provider, Google documents
        ``skip_thought_signature_validator`` as a last-resort migration value.
        """
        kept: list[dict[str, Any]] = []
        for msg in messages:
            role = msg.get("role")
            calls = msg.get("tool_calls")
            if role != "assistant" or not isinstance(calls, list) or not calls:
                kept.append(msg)
                continue

            call_values = cast(list[object], calls)
            typed_calls = [
                cast(dict[str, Any], tool_call)
                for tool_call in call_values
                if isinstance(tool_call, dict)
            ]
            if not typed_calls:
                if msg.get("content"):
                    clean = dict(msg)
                    clean.pop("tool_calls", None)
                    kept.append(clean)
                continue

            clean_calls = typed_calls
            if self._gemini_thought_signature(typed_calls[0]) is None:
                first = dict(typed_calls[0])
                extra_value = first.get("extra_content")
                extra = dict(cast(dict[str, Any], extra_value)) if isinstance(
                    extra_value, dict
                ) else {}
                google_value = extra.get("google")
                google = dict(cast(dict[str, Any], google_value)) if isinstance(
                    google_value, dict
                ) else {}
                google["thought_signature"] = _GEMINI_SKIP_THOUGHT_SIGNATURE
                extra["google"] = google
                first["extra_content"] = extra
                clean_calls = [first, *typed_calls[1:]]

            if clean_calls != call_values:
                msg = dict(msg)
                msg["tool_calls"] = clean_calls
            kept.append(msg)
        return kept


    def _request_model_name(self, model_name: str) -> str:
        return self._spec.request_model_name(model_name) if self._spec else model_name

    @staticmethod
    def _supports_temperature(
        model_name: str,
        reasoning_effort: str | None = None,
    ) -> bool:
        """Return True when the model accepts a temperature parameter.

        Temperature is omitted for fixed-temperature Kimi K3, GPT-5, and
        o-series models. GPT-6 requires explicit ``"none"`` effort; its
        default enables reasoning.
        """
        if _model_slug(model_name) in KIMI_K3_MODELS:
            return False
        name = model_name.lower()
        if "gpt-6" in name:
            return bool(reasoning_effort and reasoning_effort.lower() == "none")
        return not any(token in name for token in ("gpt-5", "o1", "o3", "o4"))

    def _opencode_affinity_headers(
        self,
        provider_context: "ProviderCallContext | None",
    ) -> dict[str, str] | None:
        if (
            not self._opencode_session_affinity
            or provider_context is None
            or not provider_context.session_id
        ):
            return None
        session_key = hashlib.sha256(provider_context.session_id.encode("utf-8")).hexdigest()
        return {"x-opencode-session": session_key}

    def _build_kwargs(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        model: str | None,
        max_tokens: int,
        temperature: float,
        reasoning_effort: str | None,
        tool_choice: str | dict[str, Any] | None,
        extra_headers: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        model_name = model or self.default_model
        spec = self._spec

        messages = self._sanitize_empty_content(messages)
        if spec and spec.supports_prompt_caching and model_name.lower().startswith(("anthropic/", "claude")):
            messages, tools = self._apply_cache_control(messages, tools)

        model_name = self._request_model_name(model_name)

        kwargs: dict[str, Any] = {
            "model": model_name,
            "messages": self._sanitize_messages(messages, model_name),
        }

        if self._supports_temperature(model_name, reasoning_effort):
            kwargs["temperature"] = temperature

        if (
            spec and getattr(spec, "supports_max_completion_tokens", False)
        ) or _requires_max_completion_tokens(model_name):
            kwargs["max_completion_tokens"] = max(1, max_tokens)
        else:
            kwargs["max_tokens"] = max(1, max_tokens)

        if spec:
            model_lower = model_name.lower()
            for pattern, overrides in spec.model_overrides:
                if pattern in model_lower:
                    kwargs.update(overrides)
                    break

        # Moonshot selects the only valid temperature from the K2.5/K2.6 thinking mode:
        # 1.0 when enabled and 0.6 when disabled. Omitting the parameter lets the API
        # apply the matching value for both its default and explicit thinking controls.
        if (
            spec
            and spec.name == "moonshot"
            and _model_slug(model_name) in _KIMI_SERVER_MANAGED_TEMPERATURE_MODELS
        ):
            kwargs.pop("temperature", None)

        # Normalize reasoning_effort into a semantic form (OpenAI vocab)
        # used for internal decisions, and a wire form actually sent out.
        # "minimum" is accepted as a DashScope-native alias for "minimal".
        semantic_effort: str | None = None
        if isinstance(reasoning_effort, str):
            semantic_effort = reasoning_effort.lower()
            if semantic_effort == "minimum":
                semantic_effort = "minimal"

        wire_effort = reasoning_effort
        slug = _model_slug(model_name)
        if (
            spec and spec.name == "xiaomi_mimo" and slug in _MIMO_V26_MODELS
            and semantic_effort not in ("none", "minimal")
        ):
            # MiMo 2.6 enables thinking by default and controls its own temperature.
            kwargs.pop("temperature", None)
        if slug in KIMI_K3_MODELS and semantic_effort is not None:
            # K3 always reasons and accepts top-level low/high/max effort.
            # Keep disabled presets on the default and normalize other legacy
            # enabled values to "max".
            if semantic_effort in ("none", "minimal"):
                wire_effort = None
            else:
                if semantic_effort not in ("low", "high", "max"):
                    semantic_effort = "max"
                wire_effort = semantic_effort
        if spec and spec.name == "dashscope" and semantic_effort == "minimal":
            # DashScope accepts none/minimum/low/medium/high/xhigh; "minimal" 400s.
            wire_effort = "minimum"
        elif spec and spec.name == "deepseek" and semantic_effort == "minimal":
            # DeepSeek's minimal alias enables low-effort thinking.
            semantic_effort = wire_effort = "low"

        # Magistral and other providers where reasoning is implicit reject the
        # reasoning_effort kwarg entirely. Strip it before the remap so we don't
        # accidentally send "none"/"high" to a model that always reasons.
        strip_effort = False
        if spec and getattr(spec, "implicit_reasoning_models", ()):
            model_lower = model_name.lower()
            strip_effort = any(
                pat in model_lower for pat in spec.implicit_reasoning_models
            )

        # Some providers accept a constrained reasoning_effort vocabulary
        # (Mistral: only "high"/"none"). Remap from OpenAI vocab to the
        # provider's accepted set; an empty mapped value means "omit".
        if (
            not strip_effort
            and spec
            and getattr(spec, "reasoning_effort_remap", ())
            and isinstance(semantic_effort, str)
        ):
            remap = dict(spec.reasoning_effort_remap)
            mapped = remap.get(semantic_effort)
            if mapped is not None:
                wire_effort = mapped or None
                semantic_effort = mapped or "none"

        if not strip_effort and wire_effort and semantic_effort != "none":
            kwargs["reasoning_effort"] = wire_effort

        # Only send thinking controls when reasoning_effort is explicit so
        # omitting the config preserves each provider's default.
        if reasoning_effort is not None:
            thinking_enabled = semantic_effort not in ("none", "minimal")
            for thinking_style in _thinking_styles_for(spec, model_name):
                if not thinking_enabled and slug in _KIMI_ALWAYS_THINKING_MODELS:
                    continue
                extra = _thinking_extra_body(thinking_style, thinking_enabled)
                if extra:
                    kwargs.setdefault("extra_body", {}).update(extra)
            gateway_style = getattr(spec, "gateway_reasoning_style", "") if spec else ""
            if (
                gateway_style
                and _model_thinking_style(model_name)
                and (thinking_enabled or slug not in _KIMI_ALWAYS_THINKING_MODELS)
            ):
                extra = _gateway_reasoning_extra_body(gateway_style, semantic_effort)
                if extra:
                    kwargs.setdefault("extra_body", {}).update(extra)

            # Moonshot rejects requests that carry both 'reasoning_effort'
            # and the native 'thinking' param.  We already expressed the
            # user's intent via the provider-native shape, so drop the
            # redundant wire-level kwarg.  Only kimi models need this —
            # Xiaomi's API accepts both params.
            if slug in _KIMI_THINKING_MODELS:
                kwargs.pop("reasoning_effort", None)

        if tools:
            kwargs["tools"] = tools
            kwargs["tool_choice"] = tool_choice or "auto"

        # Backfill reasoning_content="" on assistants missing it: DeepSeek
        # thinking mode rejects history otherwise (#3554, #3584); "" reads
        # as "no thinking that turn". DeepSeek Flash/V4/reasoner reason natively,
        # so backfill even without explicit reasoning_effort.
        explicit_thinking = (
            reasoning_effort is not None
            and semantic_effort not in ("none", "minimal")
            and (
                (spec and spec.thinking_style)
                or _model_thinking_style(model_name)
            )
        )
        implicit_deepseek_thinking = (
            spec is not None
            and spec.name == "deepseek"
            and semantic_effort not in ("none", "minimal", "minimum")
            and (
                slug == "deepseek-flash"
                or any(t in model_name.lower() for t in ("deepseek-v4", "deepseek-reasoner"))
            )
        )
        if explicit_thinking or implicit_deepseek_thinking:
            for msg in kwargs["messages"]:
                if msg.get("role") == "assistant" and "reasoning_content" not in msg:
                    msg["reasoning_content"] = ""

        # Merge user-configured extra_body last so ordinary fields can override
        # provider defaults. Keep configured tools at the top level: the SDK
        # otherwise lets extra_body.tools replace nanobot's generated functions.
        if self._extra_body:
            kwargs = _merge_chat_extra_body(kwargs, self._extra_body)
        if extra_headers:
            kwargs["extra_headers"] = extra_headers

        return kwargs

    def _should_use_responses_api(
        self,
        model: str | None,
        reasoning_effort: str | None,
    ) -> bool:
        api = self._model_api_capabilities(model, reasoning_effort)
        if self._persistent_requested:
            self._validate_persistent_request(model, reasoning_effort, api)
            return True
        if self._hosted_web_search_enabled() and "responses" in api.supported_apis:
            return True
        if api.preferred_api != "responses":
            return False
        if self._responses_is_required(model, reasoning_effort):
            return True
        return self._responses_circuit_allows_probe(model, reasoning_effort)

    def _validate_persistent_request(
        self, model: str | None, reasoning_effort: str | None, api: ModelAPICapabilities,
    ) -> None:
        # Check the actual SDK destination: OPENAI_BASE_URL can override its default.
        base = str(self._client.base_url) if self._client else self._effective_base
        if (
            not self._spec or self._spec.name != "openai"
            or (base or "https://api.openai.com/v1").rstrip("/") != "https://api.openai.com/v1"
            or api.preferred_api != "responses"
        ):
            raise ValueError("Persistent reasoning requires direct OpenAI Responses.")
        name = self._request_model_name(model or self.default_model)
        metadata = self._spec.wire_model_metadata(name)
        if not metadata or not metadata.supports_persistent_reasoning:
            raise ValueError(f"Model {name!r} does not support persistent reasoning.")
        if self._extra_body.get("model", name) != name:
            raise ValueError("Persistent reasoning does not allow a model override in extraBody.")
        reasoning = self._extra_body["reasoning"]
        if _get(reasoning["experimental"]["persistent"], "deadline") != "24h":
            raise ValueError('Persistent reasoning requires deadline "24h".')
        if reasoning_effort is not None or "effort" in reasoning or "reasoning_effort" in self._extra_body:
            raise ValueError("Leave reasoning effort unset when using persistent reasoning.")
        if "extra_body" in self._extra_body:
            raise ValueError("Put persistent request fields directly in extraBody, not in a nested extra_body.")
        if self._extra_body.get("background", False) is not False:
            raise ValueError("Persistent reasoning runs in the foreground; omit background or set it to false.")

    def _model_api_capabilities(
        self, model: str | None = None, reasoning_effort: str | None = None,
    ) -> ModelAPICapabilities:
        if self._preset_model_api is not None:
            return self._preset_model_api
        if self._spec is None:
            return ModelAPICapabilities()
        return self._spec.default_model_api(
            model or self.default_model, reasoning_effort,
            api_base=self._effective_base, extra_body=self._extra_body,
        )

    def _responses_is_required(
        self, model: str | None = None, reasoning_effort: str | None = None,
    ) -> bool:
        api = self._model_api_capabilities(model, reasoning_effort)
        return (
            self._persistent_requested or "chat_completions" not in api.supported_apis or self._hosted_web_search_enabled()
        )

    def _hosted_web_search_enabled(self) -> bool:
        return hosted_web_search_enabled(self._extra_body)

    def _responses_capabilities(self) -> ResponsesCapabilities | None:
        capabilities = self._spec.responses if self._spec is not None else None
        if capabilities is not None:
            return capabilities
        if self._preset_model_api is not None and "responses" in self._preset_model_api.supported_apis:
            return ResponsesCapabilities()
        return None

    def _responses_state_provider(self) -> str:
        spec_name = self._spec.name if self._spec is not None else "custom"
        effective_base = self._effective_base or "https://api.openai.com/v1"
        return f"openai_compat:{spec_name}:{effective_base.rstrip('/')}"

    def _responses_state_model(self, model: str | None) -> str:
        return self._request_model_name(model or self.default_model)

    def can_resume_conversation_state(
        self,
        state: ProviderConversationState,
        model: str | None = None,
    ) -> bool:
        return responses_state_matches(
            state,
            provider=self._responses_state_provider(),
            model=self._responses_state_model(model),
        )

    def supports_native_compaction(self, model: str | None = None) -> bool:
        """Enable server compaction only on direct OpenAI Responses endpoints."""
        capabilities = self._responses_capabilities()
        if (
            not self._responses.native_compaction_available
            or capabilities is None
            or not capabilities.supports_native_compaction
        ):
            return False
        if self._preset_model_api is not None:
            if "responses" not in self._preset_model_api.supported_apis:
                return False
            if self._preset_model_api.preferred_api != "responses" and not self._hosted_web_search_enabled():
                return False
        if (
            capabilities.requires_direct_openai_base
            and not is_direct_openai_base(self._effective_base)
        ):
            return False
        return True

    def _responses_circuit_allows_probe(
        self,
        model: str | None,
        reasoning_effort: str | None,
    ) -> bool:
        key = _responses_circuit_key(model, self.default_model, reasoning_effort)
        failures = self._responses_failures.get(key, 0)
        if failures >= _RESPONSES_FAILURE_THRESHOLD:
            tripped = self._responses_tripped_at.get(key, 0.0)
            if (time.monotonic() - tripped) < _RESPONSES_PROBE_INTERVAL_S:
                return False
        return True

    def _record_responses_failure(self, model: str | None, reasoning_effort: str | None) -> None:
        key = _responses_circuit_key(model, self.default_model, reasoning_effort)
        count = self._responses_failures.get(key, 0) + 1
        self._responses_failures[key] = count
        if count >= _RESPONSES_FAILURE_THRESHOLD:
            self._responses_tripped_at[key] = time.monotonic()
            logger.warning(
                "Responses API circuit open for {} — falling back to Chat Completions",
                key,
            )

    def _record_responses_success(self, model: str | None, reasoning_effort: str | None) -> None:
        key = _responses_circuit_key(model, self.default_model, reasoning_effort)
        self._responses_failures.pop(key, None)
        self._responses_tripped_at.pop(key, None)

    @staticmethod
    def _should_fallback_from_responses_error(e: Exception) -> bool:
        """Fallback only when the endpoint rejects a Responses API feature."""
        status, body = response_error_details(e)
        return is_unsupported_feature_error(status, body, RESPONSES_FEATURES)

    def _build_responses_body(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        model: str | None,
        max_tokens: int,
        temperature: float,
        reasoning_effort: str | None,
        tool_choice: str | dict[str, Any] | None,
        provider_context: ProviderCallContext | None = None,
    ) -> dict[str, Any]:
        model_name = model or self.default_model
        model_name = self._request_model_name(model_name)
        sanitized_messages = self._sanitize_messages(
            self._sanitize_empty_content(messages),
            model_name,
        )
        sanitized_state = (
            provider_context.conversation_state
            if provider_context is not None
            else None
        )
        if sanitized_state is not None:
            sanitized_state = sanitized_state.with_pending_messages(
                self._sanitize_messages(
                    self._sanitize_empty_content(sanitized_state.pending_messages),
                    model_name,
                )
            )
        supports_reasoning_none = bool(
            self._spec and self._spec.name in {"deepseek", "xiaomi_mimo"}
        )
        if (
            self._spec and self._spec.name == "minimax"
            and model_name.lower() in MINIMAX_EFFORT_MODELS
            and reasoning_effort
        ):
            reasoning_effort = dict(self._spec.reasoning_effort_remap).get(
                reasoning_effort.lower(), reasoning_effort,
            )
        capabilities = self._responses_capabilities()
        preserve_reasoning = (
            capabilities is not None and capabilities.reasoning_replay == "plaintext"
        )
        prepared = self._responses.prepare(
            sanitized_messages, state=sanitized_state,
            provider=self._responses_state_provider(), model=model_name,
            tools=tools, tool_choice=tool_choice, preserve_reasoning=preserve_reasoning,
        )
        body = prepared.body
        body["max_output_tokens"] = max(1, max_tokens)
        if self.supports_native_compaction(model_name):
            self._responses.add_compaction(
                body, provider_context.context_window_tokens if provider_context else None,
                max_tokens,
            )

        supports_temperature = self._supports_temperature(model_name, reasoning_effort)
        if supports_temperature:
            body["temperature"] = temperature

        reasoning_enabled = bool(reasoning_effort and reasoning_effort.lower() != "none")
        if (
            (not supports_temperature or reasoning_enabled)
            and capabilities is not None
            and capabilities.reasoning_replay == "encrypted"
        ):
            body["include"] = ["reasoning.encrypted_content"]
        if reasoning_effort and (reasoning_effort.lower() != "none" or supports_reasoning_none):
            body["reasoning"] = {"effort": reasoning_effort}
        if prepared.replayed and "gpt-5.6" in model_name.lower():
            body.setdefault("reasoning", {})["context"] = "all_turns"

        extra_body = getattr(self, "_extra_body", {})
        if extra_body:
            body = _merge_responses_extra_body(body, extra_body)

        if self._persistent_requested:
            configured = body.get("tools", [])
            if not isinstance(configured, list):
                raise ValueError("Persistent reasoning requires tools to be a list.")
            body["tools"] = [
                tool for tool in cast(list[object], configured)
                if _get(tool, "type") != "clock" and not _is_named_function_tool(tool, "clock")
            ]
            body["tools"].append({"type": "clock"})

        if self._hosted_web_search_enabled():
            configured_tools = body.get("tools")
            if isinstance(configured_tools, list):
                managed_tools: list[object] = []
                hosted_search_seen = False
                for tool in cast(list[object], configured_tools):
                    if _is_named_function_tool(tool, "web_search"):
                        continue
                    if is_hosted_web_search_tool(tool):
                        if hosted_search_seen:
                            continue
                        hosted_search_seen = True
                    managed_tools.append(tool)
                body["tools"] = managed_tools
            if self._spec and self._spec.name == "openai":
                source_include = "web_search_call.action.sources"
                configured_include = body.get("include")
                if isinstance(configured_include, list):
                    if source_include not in configured_include:
                        body["include"] = [*configured_include, source_include]
                else:
                    body["include"] = [source_include]

        return body


    @staticmethod
    def _maybe_mapping(value: object) -> dict[str, Any] | None:
        if isinstance(value, dict):
            return cast(dict[str, Any], value)
        model_dump = getattr(value, "model_dump", None)
        if callable(model_dump):
            dumped: object = model_dump()
            if isinstance(dumped, dict):
                return cast(dict[str, Any], dumped)
        return None

    @classmethod
    def _extract_text_content(cls, value: object) -> str | None:
        if value is None:
            return None
        if isinstance(value, str):
            return value
        if isinstance(value, list):
            parts: list[str] = []
            for item in cast(list[object], value):
                item_map = cls._maybe_mapping(item)
                if item_map:
                    if item_map.get("type") == "thinking":
                        continue
                    text = item_map.get("text")
                    if isinstance(text, str):
                        parts.append(text)
                        continue
                text = getattr(item, "text", None)
                if isinstance(text, str):
                    parts.append(text)
                    continue
                if isinstance(item, str):
                    parts.append(item)
            return "".join(parts) or None
        return str(value)

    @classmethod
    def _extract_thinking_content(cls, value: object) -> str | None:
        """Extract reasoning text from Mistral-style thinking blocks.

        Mistral returns content as a list mixing
        ``{"type":"thinking","thinking":[{"type":"text","text":...}]}`` and
        ``{"type":"text","text":...}``. The thinking text belongs in
        ``reasoning_content`` so the agent can surface it as a reasoning
        trace rather than as the assistant's reply.
        """
        if not isinstance(value, list):
            return None
        parts: list[str] = []
        for item in cast(list[object], value):
            item_map = cls._maybe_mapping(item)
            if not item_map:
                continue
            if item_map.get("type") != "thinking":
                continue
            inner = item_map.get("thinking")
            text = cls._extract_text_content(inner)
            if text:
                parts.append(text)
        return "".join(parts) or None

    @classmethod
    def _extract_usage(cls, response: Any) -> LLMUsage | None:
        """Extract token usage from an OpenAI-compatible response.

        Handles both dict-based (raw JSON) and object-based (SDK Pydantic)
        responses. Provider-specific cache fields are normalized once at
        this Chat Completions wire boundary.
        """
        usage_obj = None
        response_map = cls._maybe_mapping(response)
        if response_map is not None:
            usage_obj = response_map.get("usage")
        elif hasattr(response, "usage") and response.usage:
            usage_obj = response.usage

        usage_map = cls._maybe_mapping(usage_obj)
        if usage_map is not None:
            input_tokens = int(usage_map.get("prompt_tokens") or 0)
            output_tokens = int(usage_map.get("completion_tokens") or 0)
        elif usage_obj:
            input_tokens = int(getattr(usage_obj, "prompt_tokens", 0) or 0)
            output_tokens = int(getattr(usage_obj, "completion_tokens", 0) or 0)
        else:
            return None

        wire_total = cls._get_nested_int(usage_obj, ("total_tokens",))

        cache_read: int | None = None
        # Priority order ensures the most specific field wins.
        for path in (
            ("prompt_tokens_details", "cached_tokens"),  # OpenAI/Zhipu/MiniMax/Qwen/Mistral/xAI
            ("cached_tokens",),                          # StepFun/Moonshot (top-level)
            ("prompt_cache_hit_tokens",),                # DeepSeek/SiliconFlow
        ):
            cached = cls._get_nested_int(usage_map, path)
            if cached is None and usage_obj:
                cached = cls._get_nested_int(usage_obj, path)
            if cached is not None:
                cache_read = cached
                break

        cache_write = cls._get_nested_int(
            usage_obj,
            ("prompt_tokens_details", "cache_write_tokens"),
        )
        # An inconsistent cache breakdown must not invalidate a completed reply.
        if (cache_read or 0) + (cache_write or 0) > input_tokens:
            cache_read = cache_write = None

        return LLMUsage.reported(
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            total_tokens=wire_total,
            cache_read_tokens=cache_read,
            cache_write_tokens=cache_write,
        )

    @staticmethod
    def _get_nested_int(obj: object, path: tuple[str, ...]) -> int | None:
        """Return a present usage count while preserving explicit zero.

        Supports both dict-key access and attribute access so it works
        uniformly with raw JSON dicts **and** SDK Pydantic models.
        """
        current: object = obj
        for segment in path:
            if current is None:
                return None
            if isinstance(current, dict):
                current = cast(dict[str, Any], current).get(segment)
            else:
                current = getattr(current, segment, None)
        if current is None or isinstance(current, bool):
            return None
        try:
            return int(cast(Any, current))
        except (TypeError, ValueError):
            return None

    def _parse(self, response: Any) -> LLMResponse:
        if isinstance(response, str):
            return LLMResponse(content=response, finish_reason="stop")

        response_map = self._maybe_mapping(response)
        if response_map is None:
            raise TypeError(f"Unsupported chat response type: {type(response).__name__}")
        choices = cast(
            list[object],
            response_map.get("choices") or [],
        )
        if not choices:
            content = self._extract_text_content(
                response_map.get("content") or response_map.get("output_text")
            )
            reasoning_content = self._extract_text_content(
                response_map.get("reasoning_content")
            )
            if content is not None:
                return LLMResponse(
                    content=content,
                    reasoning_content=reasoning_content,
                    finish_reason=str(response_map.get("finish_reason") or "stop"),
                    usage=self._extract_usage(response_map),
                )
            return LLMResponse(
                content="Error: API returned empty choices.",
                finish_reason="error",
                error_kind="empty",
            )

        choice0 = self._maybe_mapping(choices[0]) or {}
        msg0 = self._maybe_mapping(choice0.get("message")) or {}
        content = self._extract_text_content(msg0.get("content"))
        finish_reason = str(choice0.get("finish_reason") or "stop")

        raw_tool_calls: list[object] = []
        if not content and msg0.get("reasoning") and self._spec and self._spec.reasoning_as_content:
            content = self._extract_text_content(msg0.get("reasoning"))
        reasoning_content = msg0.get("reasoning_content")
        if reasoning_content is None and msg0.get("reasoning"):
            reasoning_content = self._extract_text_content(msg0.get("reasoning"))
        spec = getattr(self, "_spec", None)
        if reasoning_content is None and getattr(spec, "extract_thinking_blocks", False):
            reasoning_content = self._extract_thinking_content(msg0.get("content"))
        for ch in choices:
            ch_map = self._maybe_mapping(ch) or {}
            m = self._maybe_mapping(ch_map.get("message")) or {}
            message_tool_calls = cast(object, m.get("tool_calls"))
            if isinstance(message_tool_calls, list) and message_tool_calls:
                raw_tool_calls.extend(
                    cast(list[object], message_tool_calls)
                )
                if ch_map.get("finish_reason") in ("tool_calls", "stop"):
                    finish_reason = str(ch_map["finish_reason"])
            if not content:
                content = self._extract_text_content(m.get("content"))
            if reasoning_content is None:
                reasoning_content = m.get("reasoning_content")

        # Deduplicate tool call IDs (same pattern as streaming path)
        # Some providers reuse the same ID for parallel tool calls.
        _seen_tc_ids: set[str] = set()
        parsed_tool_calls: list[ToolCallRequest] = []
        for tc in raw_tool_calls:
            tc_map = self._maybe_mapping(tc) or {}
            fn = self._maybe_mapping(tc_map.get("function")) or {}
            args = parse_tool_arguments(fn.get("arguments", {}))
            ec, prov, fn_prov = _extract_tc_extras(tc)
            raw_id = str(tc_map.get("id") or _short_tool_id())
            if not raw_id or raw_id in _seen_tc_ids:
                raw_id = _short_tool_id()
            _seen_tc_ids.add(raw_id)
            parsed_tool_calls.append(ToolCallRequest(
                id=raw_id,
                name=str(fn.get("name") or ""),
                arguments=args,
                extra_content=ec,
                provider_specific_fields=prov,
                function_provider_specific_fields=fn_prov,
            ))

        return LLMResponse(
            content=content,
            tool_calls=parsed_tool_calls,
            finish_reason=finish_reason,
            usage=self._extract_usage(response_map),
            reasoning_content=reasoning_content if isinstance(reasoning_content, str) else None,
        )

    @staticmethod
    def _handle_error(
        e: Exception,
        *,
        spec: ProviderSpec | None = None,
        api_base: str | None = None,
    ) -> LLMResponse:
        body = (
            getattr(e, "doc", None)
            or getattr(e, "body", None)
            or getattr(getattr(e, "response", None), "text", None)
        )
        body_text = body if isinstance(body, str) else str(body) if body is not None else ""
        msg = f"Error: {body_text.strip()[:500]}" if body_text.strip() else f"Error calling LLM: {e}"

        text = f"{body_text} {e}".lower()
        if spec and spec.is_local and ("502" in text or "connection" in text or "refused" in text):
            msg += (
                "\nHint: this is a local model endpoint. Check that the local server is reachable at "
                f"{api_base or spec.default_api_base}, and if you are using a proxy/tunnel, make sure it "
                "can reach your local Ollama/vLLM service instead of routing localhost through the remote host."
            )

        return OpenAICompatProvider._sdk_error_response(
            e, msg, OpenAICompatProvider._sdk_error_payload(e), header_delay_only=True,
        )


    async def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        tool_choice: str | dict[str, Any] | None = None,
        provider_context: ProviderCallContext | None = None,
    ) -> LLMResponse:
        client = await self._ensure_client()
        affinity = self._opencode_affinity_headers(provider_context)
        try:
            if self._should_use_responses_api(model, reasoning_effort):
                try:
                    body = self._build_responses_body(
                        messages, tools, model, max_tokens, temperature,
                        reasoning_effort, tool_choice,
                        provider_context,
                    )
                    result = await self._responses.sdk_request(
                        client, body, provider=self._responses_state_provider(),
                        extra_headers=affinity,
                        timeout_s=_PERSISTENT_REASONING_TIMEOUT_S if self._persistent_requested else None,
                    )
                    self._record_responses_success(model, reasoning_effort)
                    return result
                except Exception as responses_error:
                    if self._responses_is_required(model, reasoning_effort):
                        raise
                    if not self._should_fallback_from_responses_error(responses_error):
                        raise
                    self._record_responses_failure(model, reasoning_effort)

            kwargs = self._build_kwargs(
                messages, tools, model, max_tokens, temperature,
                reasoning_effort, tool_choice,
                extra_headers=affinity,
            )
            kwargs = await prepare_inline_images(kwargs)
            chat_raw = cast(
                Any,
                await _chat_completion(client, **kwargs),
            )
            return self._parse(chat_raw)
        except Exception as e:
            response = self._handle_error(e, spec=self._spec, api_base=self.api_base)
            if self._persistent_requested:
                response.error_should_retry = False
            return response

    async def chat_stream(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        tool_choice: str | dict[str, Any] | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        provider_context: ProviderCallContext | None = None,
    ) -> LLMResponse:
        client = await self._ensure_client()
        idle_timeout_s = resolve_stream_idle_timeout_s()
        affinity = self._opencode_affinity_headers(provider_context)
        try:
            if self._should_use_responses_api(model, reasoning_effort):
                try:
                    body = self._build_responses_body(
                        messages, tools, model, max_tokens, temperature,
                        reasoning_effort, tool_choice,
                        provider_context,
                    )
                    body["stream"] = True
                    result = await self._responses.sdk_request(
                        client, body, provider=self._responses_state_provider(),
                        extra_headers=affinity,
                        timeout_s=_PERSISTENT_REASONING_TIMEOUT_S if self._persistent_requested else None,
                        on_content_delta=on_content_delta,
                        on_thinking_delta=on_thinking_delta, on_tool_call_delta=on_tool_call_delta,
                    )
                    self._record_responses_success(model, reasoning_effort)
                    return result
                except Exception as responses_error:
                    if self._responses_is_required(model, reasoning_effort):
                        raise
                    if not self._should_fallback_from_responses_error(responses_error):
                        raise
                    self._record_responses_failure(model, reasoning_effort)

            kwargs = self._build_kwargs(
                messages, tools, model, max_tokens, temperature,
                reasoning_effort, tool_choice,
                extra_headers=affinity,
            )
            kwargs = await prepare_inline_images(kwargs)
            if self._spec and self._spec.name == "zhipu" and tools and on_tool_call_delta:
                # Z.AI/GLM keeps streaming tool-call arguments behind an
                # explicit provider flag.  Pass it through the OpenAI SDK's
                # extra_body escape hatch so the usual delta.tool_calls path
                # can surface live file-edit progress.
                kwargs.setdefault("extra_body", {})["tool_stream"] = True
            kwargs["stream"] = True
            kwargs["timeout"] = idle_timeout_s
            kwargs["stream_options"] = {"include_usage": True}
            chat_stream = cast(
                Any,
                await _chat_completion(client, **kwargs),
            )
            async with _managed_chat_stream(chat_stream) as stream:
                accumulator = self._ChatStreamAccumulator(type(self))
                parse_error: Exception | None = None
                completed = False
                stream_iter: AsyncIterator[Any] = stream.__aiter__()
                while True:
                    try:
                        chunk: Any = await asyncio.wait_for(
                            stream_iter.__anext__(),
                            timeout=idle_timeout_s,
                        )
                    except StopAsyncIteration:
                        break
                    indexed_calls = None
                    if choices := _get(chunk, "choices"):
                        completed |= bool(_get(choices[0], "finish_reason"))
                        delta_obj = _get(choices[0], "delta")
                        raw_delta_content = _get(delta_obj, "content")
                        if on_thinking_delta:
                            reasoning = _get(delta_obj, "reasoning_content") or _get(delta_obj, "reasoning")
                            r_text = self._extract_text_content(reasoning)
                            if not r_text:
                                # Mistral keeps the thinking trace inside the
                                # content array rather than a separate field.
                                r_text = self._extract_thinking_content(raw_delta_content)
                            if r_text:
                                await _emit_chat_delta(on_thinking_delta, r_text)
                        if on_content_delta:
                            text = self._extract_text_content(raw_delta_content)
                            if text:
                                await _emit_chat_delta(on_content_delta, text)
                        if on_tool_call_delta:
                            indexed_calls = accumulator.indexed_calls(_get(delta_obj, "tool_calls") or [])
                            for tool_index, tool_delta in indexed_calls:
                                fn = _get(tool_delta, "function")
                                await _emit_chat_delta(on_tool_call_delta, {
                                    "index": tool_index,
                                    "call_id": str(_get(tool_delta, "id") or ""),
                                    "name": str(_get(fn, "name") or "") if fn is not None else "",
                                    "arguments_delta": (
                                        str(_get(fn, "arguments") or "") if fn is not None else ""
                                    ),
                                })
                            function_call = _get(delta_obj, "function_call")
                            if function_call:
                                await _emit_chat_delta(on_tool_call_delta, {
                                    "index": 0,
                                    "call_id": "",
                                    "name": str(_get(function_call, "name") or ""),
                                    "arguments_delta": str(_get(function_call, "arguments") or ""),
                                })
                    if parse_error is None:
                        try:
                            accumulator.add(chunk, indexed_calls)
                        except Exception as e:
                            # The old parser ran after streaming: keep its first error,
                            # but let later callbacks and stream failures take priority.
                            # A traceback would retain the failed SDK chunk until EOF.
                            parse_error = e.with_traceback(None)
                if not completed:
                    raise ConnectionError("Model stream ended before a finish reason was received")
                if parse_error is not None:
                    raise parse_error
                return accumulator.finish()
        except _ChatStreamCallbackError as e:
            response = self._handle_error(e.error, spec=self._spec, api_base=self.api_base)
            response.error_kind = "callback"
            response.error_should_retry = False
            return response
        except _ChatStreamCloseError as e:
            return LLMResponse(
                content=f"Error closing LLM stream: {e}",
                finish_reason="error",
                error_kind="cleanup",
                error_should_retry=False,
            )
        except asyncio.TimeoutError:
            stalled_s = _PERSISTENT_REASONING_TIMEOUT_S if self._persistent_requested else idle_timeout_s
            return LLMResponse(
                content=(
                    f"Error calling LLM: stream stalled for more than "
                    f"{stalled_s:g} seconds"
                ),
                finish_reason="error",
                error_kind="timeout",
                error_should_retry=False if self._persistent_requested else None,
            )
        except Exception as e:
            response = self._handle_error(e, spec=self._spec, api_base=self.api_base)
            if self._persistent_requested:
                response.error_should_retry = False
            return response

    def get_default_model(self) -> str:
        return self.default_model


    class _ChatStreamAccumulator:
        """Build one response without retaining the SDK's completed chunks."""

        def __init__(self, parser: type[OpenAICompatProvider]) -> None:
            self._parser = parser
            self._content_parts: list[str] = []
            self._reasoning_parts: list[str] = []
            self._tool_calls: dict[int, dict[str, Any]] = {}
            self._ids: dict[int, str] = {}
            self._last_index = 0
            self._finish_reason = "stop"
            self._usage: LLMUsage | None = None

        def _tool_call(self, index: int) -> dict[str, Any]:
            return self._tool_calls.setdefault(index, {
                "id": "", "name": "", "arguments": "",
                "extra_content": None, "prov": None, "fn_prov": None,
            })

        def indexed_calls(self, calls: list[object]) -> list[tuple[int, object]]:
            """Keep wire slots; identify fragments by ID, batch position, or last active call."""
            taken = {i for tc in calls if isinstance(i := _get(tc, "index"), int)}
            resolved: list[tuple[int, object]] = []
            for pos, tc in enumerate(calls):
                index = _get(tc, "index")
                call_id = _get(tc, "id")
                if index is None:
                    index = pos if len(calls) > 1 else self._last_index
                    if call_id and self._ids.get(index) != call_id:
                        index = next((i for i, value in self._ids.items() if value == call_id and i not in taken), index)
                    if index in taken or (call_id and self._ids.get(index) not in (None, call_id)):
                        index = max(self._ids.keys() | taken) + 1
                if isinstance(index, int):
                    taken.add(index)
                    self._last_index = index
                    if call_id:
                        self._ids[index] = call_id
                resolved.append((index, tc))
            return resolved

        def _accum_tc(self, tc: Any, index: int) -> None:
            buf = self._tool_call(index)
            tc_id = _get(tc, "id")
            if tc_id:
                buf["id"] = str(tc_id)
            fn = _get(tc, "function")
            if fn is not None:
                fn_name = _get(fn, "name")
                if fn_name:
                    buf["name"] = str(fn_name)
                fn_args = _get(fn, "arguments")
                if fn_args:
                    buf["arguments"] += str(fn_args)
            ec, prov, fn_prov = _extract_tc_extras(tc)
            if ec:
                buf["extra_content"] = ec
            if prov:
                buf["prov"] = prov
            if fn_prov:
                buf["fn_prov"] = fn_prov

        def _accum_legacy_function_call(self, function_call: Any) -> None:
            if not function_call:
                return
            buf = self._tool_call(0)
            fn_name = _get(function_call, "name")
            if fn_name:
                buf["name"] = str(fn_name)
            fn_args = _get(function_call, "arguments")
            if fn_args:
                buf["arguments"] += str(fn_args)

        def add(self, chunk: Any, indexed_calls: list[tuple[int, object]] | None = None) -> None:
            if isinstance(chunk, str):
                self._content_parts.append(chunk)
                return

            cls = self._parser
            chunk_map = cls._maybe_mapping(chunk)
            if chunk_map is None:
                raise TypeError(f"Unsupported chat chunk type: {type(chunk).__name__}")
            choices = cast(list[object], chunk_map.get("choices") or [])
            if not choices:
                self._usage = cls._extract_usage(chunk_map) or self._usage
                text = cls._extract_text_content(
                    chunk_map.get("content") or chunk_map.get("output_text")
                )
                if text:
                    self._content_parts.append(text)
                return
            choice = cls._maybe_mapping(choices[0]) or {}
            if choice.get("finish_reason"):
                self._finish_reason = str(choice["finish_reason"])
            delta = cls._maybe_mapping(choice.get("delta")) or {}
            raw_delta_content = delta.get("content")
            text = cls._extract_text_content(raw_delta_content)
            if text:
                self._content_parts.append(text)
            text = cls._extract_text_content(delta.get("reasoning_content"))
            if not text:
                text = cls._extract_text_content(delta.get("reasoning"))
            if not text:
                text = cls._extract_thinking_content(raw_delta_content)
            if text:
                self._reasoning_parts.append(text)
            if indexed_calls is None:
                indexed_calls = self.indexed_calls(delta.get("tool_calls") or [])
            for index, tc in indexed_calls:
                self._accum_tc(tc, index)
            self._accum_legacy_function_call(delta.get("function_call"))
            self._usage = cls._extract_usage(chunk_map) or self._usage

        def finish(self) -> LLMResponse:
            # Some providers reuse the same ID for parallel calls.
            seen_ids: set[str] = set()
            for buf in self._tool_calls.values():
                if not buf["id"] or buf["id"] in seen_ids:
                    buf["id"] = _short_tool_id()
                seen_ids.add(buf["id"])
            tool_calls = [
                ToolCallRequest(
                    id=buf["id"] or _short_tool_id(),
                    name=buf["name"],
                    arguments=parse_tool_arguments(buf["arguments"]),
                    extra_content=buf.get("extra_content"),
                    provider_specific_fields=buf.get("prov"),
                    function_provider_specific_fields=buf.get("fn_prov"),
                )
                for buf in self._tool_calls.values()
            ]
            return LLMResponse(
                content="".join(self._content_parts) or None,
                tool_calls=tool_calls,
                finish_reason=self._finish_reason,
                usage=self._usage,
                reasoning_content="".join(self._reasoning_parts) or None,
            )
