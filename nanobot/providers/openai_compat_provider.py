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

AsyncOpenAI: Any = None
_GEMINI_SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator"
_ALLOWED_MSG_KEYS = frozenset({"role", "content", "tool_calls", "tool_call_id", "name", "reasoning_content", "extra_content"})
_ALNUM = string.ascii_letters + string.digits
_STANDARD_TC_KEYS = frozenset({"id", "type", "index", "function"})
_STANDARD_FN_KEYS = frozenset({"name", "arguments"})
_DEFAULT_OPENROUTER_HEADERS = {"HTTP-Referer": "https://github.com/HKUDS/nanobot", "X-OpenRouter-Title": "nanobot", "X-OpenRouter-Categories": "cli-agent,personal-agent"}
_KIMI_THINKING_MODELS: frozenset[str] = frozenset({"kimi-k2.5", "kimi-k2.6", "kimi-k2.7", "kimi-k2.7-code", "kimi-k2.7-code-highspeed", "k2.6-code-preview"})
_KIMI_ALWAYS_THINKING_MODELS: frozenset[str] = frozenset({"kimi-k2.7-code", "kimi-k2.7-code-highspeed"})
_KIMI_SERVER_MANAGED_TEMPERATURE_MODELS: frozenset[str] = frozenset({"kimi-k2.5", "kimi-k2.6"})
_MIMO_V26_MODELS = frozenset({"mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.6-pro-ultraspeed"})
# mimo-v2-flash lacks the v2.6 thinking toggle (tests/providers/test_xiaomi_mimo_thinking.py).
_MIMO_THINKING_MODELS: frozenset[str] = frozenset({*_MIMO_V26_MODELS, "mimo-v2.5-pro", "mimo-v2.5", "mimo-v2-pro", "mimo-v2-omni"})
_QWEN_THINKING_MODELS: frozenset[str] = frozenset({"qwen3.7-max", "qwen3.7-plus", "qwen3.6-max-preview", "qwen3.6-plus", "qwen3.6-flash", "qwen3.5-plus", "qwen3.5-flash"})
_MODEL_THINKING_STYLES: dict[str, str] = {**dict.fromkeys(_KIMI_THINKING_MODELS, "thinking_type"), **dict.fromkeys(_MIMO_THINKING_MODELS, "thinking_type"), **dict.fromkeys(_QWEN_THINKING_MODELS, "enable_thinking")}
_THINKING_STYLE_MAP: dict[str, Callable[[bool], dict[str,
    Any]]] = {"thinking_type": lambda on: {"thinking": {"type": "enabled" if on else "disabled"}},
    "enable_thinking": lambda on: {"enable_thinking": on}, "reasoning_split": lambda on: {"reasoning_split": on}}
_OPENAI_COMPAT_REQUEST_TIMEOUT_S = 120.0
_PERSISTENT_REASONING_TIMEOUT_S = 24 * 60 * 60.0
_RESPONSES_FAILURE_THRESHOLD = 3
_RESPONSES_PROBE_INTERVAL_S = 300

class _ChatStreamCloseError(Exception):
    pass

class _ChatStreamCallbackError(Exception):
    def __init__(self, error: Exception) -> None:
        super().__init__(str(error))
        self.error = error
_Delta = TypeVar("_Delta")

def _is_named_function_tool(tool: object, name: str) -> bool:
    if not isinstance(tool, dict) or (rec := cast(dict[object, object], tool)).get("type") != "function":
        return False
    fn = rec.get("function")
    return (cast(dict[object, object], fn).get("name") if isinstance(fn, dict) else rec.get("name")) == name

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
            logger.warning("OpenAI chat stream cleanup failed after {}: {}", type(primary_error).__name__, close_error)
        raise
    else:
        try:
            await chat_stream.close()
        except Exception as close_error:
            raise _ChatStreamCloseError(str(close_error)) from close_error

def _model_slug(model_name: str) -> str: return model_name.lower().rsplit("/", 1)[-1]

def _short_tool_id() -> str:
    # Mistral requires exactly nine alphanumeric characters in a tool call ID.
    return "".join(secrets.choice(_ALNUM) for _ in range(9))

def _get(obj: object, key: str) -> Any:
    return cast(dict[str, Any], obj).get(key) if isinstance(obj, dict) else getattr(obj, key, None)

def _maybe_mapping(value: object) -> dict[str, Any] | None:
    if isinstance(value, dict):
        return cast(dict[str, Any], value)
    if callable(model_dump := getattr(value, "model_dump", None)) and isinstance((dumped := model_dump()), dict):
        return cast(dict[str, Any], dumped)
    return None

def _extract_tc_extras(tc: Any) -> tuple[dict[str, Any] | None, dict[str, Any] | None, dict[str, Any] | None]:
    def nonempty(v: object) -> dict[str, Any] | None: return m if (m := _maybe_mapping(v)) else None
    extra_content = nonempty(_get(tc, "extra_content"))
    prov = fn_prov = None
    if (tc_dict := nonempty(tc)) is not None:
        prov = {k: v for k, v in tc_dict.items() if k not in _STANDARD_TC_KEYS and k != "extra_content" and v is not None} or None
        if (fn := nonempty(tc_dict.get("function"))) is not None:
            fn_prov = {k: v for k, v in fn.items() if k not in _STANDARD_FN_KEYS and v is not None} or None
    else:
        prov = nonempty(_get(tc, "provider_specific_fields"))
        if (fn_obj := _get(tc, "function")) is not None:
            fn_prov = nonempty(_get(fn_obj, "provider_specific_fields"))
    return extra_content, prov, fn_prov

def _is_local_endpoint(spec: ProviderSpec | None, api_base: str | None) -> bool:
    if spec and spec.is_local:
        return True
    if not api_base:
        return False
    raw = api_base.strip().lower()
    try:
        host = urlparse(raw if "://" in raw else f"//{raw}").hostname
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

def _responses_circuit_key(model: str | None, default_model: str, reasoning_effort: str | None) -> str:
    return f"{(model or default_model).lower()}:{reasoning_effort.lower() if isinstance(reasoning_effort, str) else ''}"

def _apply_extra_tools(merged: dict[str, Any], extra_body: dict[str, Any]) -> None:
    if "tools" in extra_body:
        # The OpenAI SDK lets extra_body.tools replace the entire top-level function list.
        current, configured = merged.get("tools"), extra_body["tools"]
        merged["tools"] = [*current, *configured] if isinstance(current, list) and isinstance(configured, list) else configured

async def _chat_completion(client: AsyncOpenAIType, **body: Any) -> object:
    from openai import AsyncOpenAI as StandardClient
    from openai import AsyncStream, RequestOptions
    from openai.types.chat import ChatCompletion
    create = client.chat.completions.create
    # Langfuse can wrap create process-wide without changing the client class or failing isinstance.
    if type(client) is not StandardClient or type(create) is not MethodType or tracing.requested():
        return cast(object, await create(**body))
    options: RequestOptions = {"security": {"bearer_auth": True}}
    for src, dst in (("extra_headers", "headers"), ("extra_body", "extra_json"), ("timeout", "timeout")):
        if src in body:
            cast(dict[str, Any], options)[dst] = body.pop(src)
    stream = body.get("stream", False)
    return await client.post("/chat/completions", body=body, options=options,
        cast_to=object if stream else ChatCompletion, stream=stream, stream_cls=AsyncStream[object])

class OpenAICompatProvider(LLMProvider):
    _chat_accepts_provider_context = True

    def __init__(self, api_key: str | None = None, api_base: str | None = None, default_model: str = "gpt-4o",
        extra_headers: dict[str, str] | None = None, spec: ProviderSpec | None = None, extra_body: dict[str,
        Any] | None = None, model_api: ModelAPICapabilities | None = None, extra_query: dict[str, str] | None = None,
        proxy: str | None = None, provider_name: str = "openai"):
        super().__init__(api_key, api_base, provider_name=provider_name)
        self.default_model = default_model
        self.extra_headers = extra_headers or {}
        self._spec = spec
        self._preset_model_api = model_api
        self._extra_body = spec.responses.request_extra_body(extra_body) if spec and spec.responses is not None else dict(extra_body or {})
        experimental = _get(self._extra_body.get("reasoning"), "experimental")
        self._persistent_requested = isinstance(experimental, dict) and "persistent" in experimental
        self._extra_query = extra_query or {}
        self._proxy = proxy or None
        self._responses = ResponsesBackend()
        effective_base = api_base or (spec.default_api_base if spec else None) or None
        self._effective_base = effective_base
        self._default_headers = {"x-session-affinity": uuid.uuid4().hex}
        if (spec and spec.name == "openrouter") or (effective_base and "openrouter" in effective_base.lower()):
            self._default_headers.update(_DEFAULT_OPENROUTER_HEADERS)
        if extra_headers:
            self._default_headers.update(extra_headers)
        host = (urlparse(effective_base or "").hostname or "").rstrip(".")
        uses_opencode = bool(spec and spec.name in {"opencode", "opencode_zen", "opencode_go"}) or host == "opencode.ai" or host.endswith(".opencode.ai")
        self._opencode_session_affinity = uses_opencode and not any(n.lower() == "x-opencode-session" for n in self.extra_headers)
        if self._opencode_session_affinity:
            self._default_headers["x-opencode-session"] = uuid.uuid4().hex
        self._api_key_for_client = api_key or "no-key"
        self._is_local = _is_local_endpoint(spec, effective_base)
        self._client: AsyncOpenAIType | None = None
        self._client_lock = asyncio.Lock()
        self._responses_failures: dict[str, int] = {}
        self._responses_tripped_at: dict[str, float] = {}

    def _build_client(self) -> None:
        import httpx
        timeout_s = _OPENAI_COMPAT_REQUEST_TIMEOUT_S
        if (raw := os.environ.get("NANOBOT_OPENAI_COMPAT_TIMEOUT_S")) is not None and raw.strip():
            try:
                val = float(raw)
            except (TypeError, ValueError):
                logger.warning("Ignoring invalid {}={!r}; using {}", "NANOBOT_OPENAI_COMPAT_TIMEOUT_S", raw, timeout_s)
            else:
                if val <= 0:
                    logger.warning("Ignoring non-positive {}={!r}; using {}", "NANOBOT_OPENAI_COMPAT_TIMEOUT_S", raw, timeout_s)
                else:
                    timeout_s = val
        http_client: httpx.AsyncClient | None = None
        if self._proxy:
            http_client = httpx.AsyncClient(timeout=timeout_s, proxy=self._proxy, trust_env=False, follow_redirects=True)
        elif self._is_local:
            # Local servers such as Ollama can close idle sockets before httpx expires them,
            # causing APIConnectionError on the first request after a pause.
            _local_limits = httpx.Limits(keepalive_expiry=0)
            http_client = httpx.AsyncClient(limits=_local_limits, timeout=timeout_s,
                transport=httpx.AsyncHTTPTransport(proxy=None, limits=_local_limits))
        self._client = AsyncOpenAI(api_key=self._api_key_for_client, base_url=self._effective_base,
            default_headers=self._default_headers, default_query=self._extra_query or None,
            max_retries=0, timeout=timeout_s, http_client=http_client)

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
                        logger.warning("LANGFUSE_SECRET_KEY is set but langfuse is not installed; run `nanobot plugins enable langfuse` to enable tracing")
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
    def _apply_cache_control(cls, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None) -> tuple[list[dict[str, Any]], list[dict[str, Any]] | None]:
        cache_marker = {"type": "ephemeral"}
        new_messages = list(messages)
        def _mark(msg: dict[str, Any]) -> dict[str, Any]:
            if isinstance((content := msg.get("content")), str):
                return {**msg, "content": [{"type": "text", "text": content, "cache_control": cache_marker}]}
            if isinstance(content, list) and content:
                nc = list(cast(list[dict[str, Any]], content))
                nc[-1] = {**nc[-1], "cache_control": cache_marker}
                return {**msg, "content": nc}
            return msg
        if new_messages and new_messages[0].get("role") == "system":
            new_messages[0] = _mark(new_messages[0])
        if len(new_messages) >= 3:
            idx = -1 if (new_messages[-1].get("role") == "tool" and not new_messages[-2].get("content")) else -2
            new_messages[idx] = _mark(new_messages[idx])
        new_tools = list(tools) if tools else tools
        if new_tools:
            for idx in cls._tool_cache_marker_indices(new_tools):
                new_tools[idx] = {**new_tools[idx], "cache_control": cache_marker}
        return new_messages, new_tools

    @staticmethod
    def _normalize_tool_call_id(tool_call_id: str) -> str:
        return tool_call_id if len(tool_call_id) == 9 and tool_call_id.isalnum() else hashlib.sha1(tool_call_id.encode()).hexdigest()[:9]

    def _sanitize_messages(self, messages: list[dict[str, Any]], model: str | None = None) -> list[dict[str, Any]]:
        sanitized = LLMProvider._sanitize_request_messages(messages, _ALLOWED_MSG_KEYS)
        id_map: dict[str, str] = {}
        pending_tool_ids: dict[str, deque[str]] = {}
        force_string_content = False
        if self._spec and self._spec.name == "deepseek":
            metadata = self._spec.model_metadata(model or self.default_model)
            force_string_content = metadata is None or "image" not in metadata.input_modalities
        normalize_tool_ids = bool(self._spec and self._spec.name == "mistral")
        if bool(self._spec and getattr(self._spec, "strip_history_reasoning_content", False)):
            for msg in sanitized:
                msg.pop("reasoning_content", None)
        if is_gemini := (self._spec is not None and self._spec.name == "gemini"):
            kept: list[dict[str, Any]] = []
            for msg in sanitized:
                calls = msg.get("tool_calls")
                if msg.get("role") != "assistant" or not isinstance(calls, list) or not calls:
                    kept.append(msg)
                    continue
                call_values = cast(list[object], calls)
                if not (typed_calls := [cast(dict[str, Any], tc) for tc in call_values if isinstance(tc, dict)]):
                    if msg.get("content"):
                        kept.append({k: v for k, v in msg.items() if k != "tool_calls"})
                    continue
                clean_calls = typed_calls
                # Gemini signs only the first parallel call. Reordering breaks validation;
                # Google documents the skip marker for imported history without a signature.
                extra_val = typed_calls[0].get("extra_content")
                google_val = cast(dict[str, Any], extra_val).get("google") if isinstance(extra_val, dict) else None
                sig = cast(dict[str, Any], google_val).get("thought_signature") if isinstance(google_val, dict) else None
                if not (isinstance(sig, str) and sig):
                    first = dict(typed_calls[0])
                    extra = dict(cast(dict[str, Any], extra_val)) if isinstance(extra_val, dict) else {}
                    google = dict(cast(dict[str, Any], google_val)) if isinstance(google_val, dict) else {}
                    google["thought_signature"] = _GEMINI_SKIP_THOUGHT_SIGNATURE
                    extra["google"] = google
                    first["extra_content"] = extra
                    clean_calls = [first, *typed_calls[1:]]
                kept.append({**msg, "tool_calls": clean_calls} if clean_calls != call_values else msg)
            sanitized = kept
        def map_id(value: str) -> str:
            return value if not normalize_tool_ids else id_map.setdefault(value, self._normalize_tool_call_id(value))
        def unique_tool_id(value: Any, used_ids: set[str], idx: int) -> str:
            if (base := (map_id(value) if isinstance(value, str) and value else _short_tool_id())) not in used_ids:
                return base
            seed = value if isinstance(value, str) and value else base
            salt = 1
            while (cand := self._normalize_tool_call_id(f"{seed}:{idx}:{salt}")) in used_ids:
                salt += 1
            return cand
        for clean in sanitized:
            if isinstance((tool_calls_value := cast(object, clean.get("tool_calls"))), list):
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
                    if isinstance((fn := cast(object, tc_clean.get("function"))), dict):
                        fn_clean = dict(cast(dict[str, Any], fn))
                        fn_clean["arguments"] = tool_arguments_json_for_replay(fn_clean.get("arguments")) if "arguments" in fn_clean else "{}"
                        tc_clean["function"] = fn_clean
                    normalized.append(tc_clean)
                clean["tool_calls"] = normalized
            if isinstance((tc_id := clean.get("tool_call_id")), str) and tc_id:
                if queue := pending_tool_ids.get(tc_id):
                    clean["tool_call_id"] = queue.popleft()
                    if not queue:
                        pending_tool_ids.pop(tc_id, None)
                else:
                    clean["tool_call_id"] = map_id(tc_id)
            if (force_string_content and not self._contains_image_content(raw_c := clean.get("content")) and not (clean.get("role") == "assistant" and clean.get("tool_calls")) and raw_c is not None and not isinstance(raw_c,
                str)):
                text = self._extract_text_content(raw_c)
                if not (isinstance(text, str) and text):
                    try:
                        text = json.dumps(raw_c, ensure_ascii=False)
                    except Exception:
                        text = str(raw_c)
                    text = text or "(empty)"
                clean["content"] = text
        messages = self._enforce_role_alternation(sanitized)
        if is_gemini:
            for i, msg in enumerate(messages):
                if msg.get("role") != "system":
                    if msg.get("role") == "assistant" and msg.get("tool_calls"):
                        messages.insert(i, {"role": "user", "content": SYNTHETIC_USER_CONTENT})
                    break
        return messages

    def _request_model_name(self, model_name: str) -> str:
        return self._spec.request_model_name(model_name) if self._spec else model_name

    @staticmethod
    def _supports_temperature(model_name: str, reasoning_effort: str | None = None) -> bool:
        if _model_slug(model_name) in KIMI_K3_MODELS:
            return False
        name = model_name.lower()
        if "gpt-6" in name:
            # GPT-6 defaults to reasoning, so omitting effort doesn't allow temperature.
            return bool(reasoning_effort and reasoning_effort.lower() == "none")
        return not any(token in name for token in ("gpt-5", "o1", "o3", "o4"))

    def _opencode_affinity_headers(self, provider_context: ProviderCallContext | None) -> dict[str, str] | None:
        return {"x-opencode-session": hashlib.sha256(provider_context.session_id.encode("utf-8")).hexdigest()} if (
            self._opencode_session_affinity and provider_context is not None and provider_context.session_id) else None

    def _build_kwargs(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None,
        model: str | None, max_tokens: int, temperature: float, reasoning_effort: str | None,
        tool_choice: str | dict[str, Any] | None, extra_headers: dict[str, str] | None = None) -> dict[str, Any]:
        model_name = model or self.default_model
        spec = self._spec
        messages = self._sanitize_empty_content(messages)
        if spec and spec.supports_prompt_caching and model_name.lower().startswith(("anthropic/", "claude")):
            messages, tools = self._apply_cache_control(messages, tools)
        model_name = self._request_model_name(model_name)
        slug = _model_slug(model_name)
        model_lower = model_name.lower()
        kwargs: dict[str, Any] = {"model": model_name, "messages": self._sanitize_messages(messages, model_name)}
        if self._supports_temperature(model_name, reasoning_effort):
            kwargs["temperature"] = temperature
        uses_max_completion = bool(spec and getattr(spec, "supports_max_completion_tokens", False)) or (
            slug in KIMI_K3_MODELS or "gpt-5" in slug or any(slug == p or slug.startswith((f"{p}-", f"{p}.")) for p in ("o1", "o3", "o4")))
        kwargs["max_completion_tokens" if uses_max_completion else "max_tokens"] = max(1, max_tokens)
        if spec:
            for pattern, overrides in spec.model_overrides:
                if pattern in model_lower:
                    kwargs.update(overrides)
                    break
        if spec and spec.name == "moonshot" and slug in _KIMI_SERVER_MANAGED_TEMPERATURE_MODELS:
            # Moonshot accepts only 1.0 with thinking and 0.6 without it on K2.5/K2.6.
            kwargs.pop("temperature", None)
        semantic_effort: str | None = ("minimal" if (e := reasoning_effort.lower()) == "minimum" else e) if isinstance(reasoning_effort, str) else None
        wire_effort = reasoning_effort
        if spec and spec.name == "xiaomi_mimo" and slug in _MIMO_V26_MODELS and semantic_effort not in ("none", "minimal"):
            kwargs.pop("temperature", None)
        # Kimi K3 always reasons and accepts only low, high or max effort.
        if slug in KIMI_K3_MODELS and semantic_effort is not None:
            if semantic_effort in ("none", "minimal"):
                wire_effort = None
            else:
                semantic_effort = wire_effort = semantic_effort if semantic_effort in ("low", "high", "max") else "max"
        if spec and spec.name == "dashscope" and semantic_effort == "minimal":
            # DashScope returns HTTP 400 for OpenAI's spelling "minimal".
            wire_effort = "minimum"
        elif spec and spec.name == "deepseek" and semantic_effort == "minimal":
            semantic_effort = wire_effort = "low"
        strip_effort = bool(spec and any(pat in model_lower for pat in getattr(spec, "implicit_reasoning_models", ())))
        if not strip_effort and spec and getattr(spec, "reasoning_effort_remap", ()) and isinstance(semantic_effort, str):
            if (mapped := dict(spec.reasoning_effort_remap).get(semantic_effort)) is not None:
                wire_effort, semantic_effort = mapped or None, mapped or "none"
        if not strip_effort and wire_effort and semantic_effort != "none":
            kwargs["reasoning_effort"] = wire_effort
        model_style = _MODEL_THINKING_STYLES.get(slug, "")
        if reasoning_effort is not None:
            thinking_enabled = semantic_effort not in ("none", "minimal")
            styles: list[str] = []
            if spec and spec.thinking_style:
                styles.append(spec.thinking_style)
            elif spec and spec.name == "zhipu" and slug in {
                # GLM-5.3 cannot disable thinking, so a GLM-5 prefix match would be too broad.
                "glm-4.6", "glm-4.7", "glm-5", "glm-5.1", "glm-5.2",
            }:
                styles.append("thinking_type")
            if model_style and model_style not in styles:
                styles.append(model_style)
            for style in styles:
                if (thinking_enabled or slug not in _KIMI_ALWAYS_THINKING_MODELS) and (builder := _THINKING_STYLE_MAP.get(style)):
                    kwargs.setdefault("extra_body", {}).update(builder(thinking_enabled))
            if (getattr(spec, "gateway_reasoning_style", "") == "reasoning_effort" and model_style and semantic_effort
                and (thinking_enabled or slug not in _KIMI_ALWAYS_THINKING_MODELS)):
                kwargs.setdefault("extra_body", {}).update({"reasoning": {"effort": semantic_effort}})
            # Moonshot rejects requests with both thinking and reasoning_effort.
            if slug in _KIMI_THINKING_MODELS:
                kwargs.pop("reasoning_effort", None)
        if tools:
            kwargs["tools"] = tools
            kwargs["tool_choice"] = tool_choice or "auto"
        explicit_thinking = reasoning_effort is not None and semantic_effort not in ("none", "minimal") and bool((spec and spec.thinking_style) or model_style)
        implicit_deepseek_thinking = (spec is not None and spec.name == "deepseek"
            and semantic_effort not in ("none", "minimal", "minimum")
            and (slug == "deepseek-flash" or any(t in model_lower for t in ("deepseek-v4", "deepseek-reasoner"))))
        # DeepSeek thinking mode rejects assistant history missing reasoning_content;
        # an empty string means the turn had no reasoning (#3554, #3584).
        if explicit_thinking or implicit_deepseek_thinking:
            for msg in kwargs["messages"]:
                if msg.get("role") == "assistant" and "reasoning_content" not in msg:
                    msg["reasoning_content"] = ""
        if self._extra_body:
            if regular_extra := {k: v for k, v in self._extra_body.items() if k != "tools"}:
                kwargs["extra_body"] = _deep_merge(kwargs.get("extra_body", {}), regular_extra)
            _apply_extra_tools(kwargs, self._extra_body)
        if extra_headers:
            kwargs["extra_headers"] = extra_headers
        return kwargs

    def _should_use_responses_api(self, model: str | None, reasoning_effort: str | None) -> bool:
        api = self._model_api_capabilities(model, reasoning_effort)
        if self._persistent_requested:
            # OPENAI_BASE_URL can change the SDK's destination even without a configured endpoint.
            base = str(self._client.base_url) if self._client else self._effective_base
            if not self._spec or self._spec.name != "openai" or (base or "https://api.openai.com/v1").rstrip("/") != "https://api.openai.com/v1" or api.preferred_api != "responses":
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
            return True
        if self._hosted_web_search_enabled() and "responses" in api.supported_apis:
            return True
        if api.preferred_api != "responses":
            return False
        if self._responses_is_required(model, reasoning_effort):
            return True
        key = _responses_circuit_key(model, self.default_model, reasoning_effort)
        return not (self._responses_failures.get(key, 0) >= _RESPONSES_FAILURE_THRESHOLD
            and (time.monotonic() - self._responses_tripped_at.get(key, 0.0)) < _RESPONSES_PROBE_INTERVAL_S)

    def _model_api_capabilities(self, model: str | None = None, reasoning_effort: str | None = None) -> ModelAPICapabilities:
        if self._preset_model_api is not None:
            return self._preset_model_api
        return ModelAPICapabilities() if self._spec is None else self._spec.default_model_api(
            model or self.default_model, reasoning_effort, api_base=self._effective_base, extra_body=self._extra_body)

    def _responses_is_required(self, model: str | None = None, reasoning_effort: str | None = None) -> bool:
        return self._persistent_requested or "chat_completions" not in self._model_api_capabilities(model, reasoning_effort).supported_apis or self._hosted_web_search_enabled()

    def _hosted_web_search_enabled(self) -> bool: return hosted_web_search_enabled(self._extra_body)

    def _responses_capabilities(self) -> ResponsesCapabilities | None:
        if (caps := (self._spec.responses if self._spec is not None else None)) is not None:
            return caps
        return ResponsesCapabilities() if self._preset_model_api is not None and "responses" in self._preset_model_api.supported_apis else None

    def _responses_state_provider(self) -> str:
        spec_name = self._spec.name if self._spec is not None else "custom"
        return f"openai_compat:{spec_name}:{(self._effective_base or 'https://api.openai.com/v1').rstrip('/')}"

    def can_resume_conversation_state(self, state: ProviderConversationState, model: str | None = None) -> bool:
        return responses_state_matches(state, provider=self._responses_state_provider(), model=self._request_model_name(model or self.default_model))

    def supports_native_compaction(self, model: str | None = None) -> bool:
        caps = self._responses_capabilities()
        if not self._responses.native_compaction_available or caps is None or not caps.supports_native_compaction:
            return False
        if self._preset_model_api is not None and ("responses" not in self._preset_model_api.supported_apis or (self._preset_model_api.preferred_api != "responses" and not self._hosted_web_search_enabled())):
            return False
        return not (caps.requires_direct_openai_base and not is_direct_openai_base(self._effective_base))

    def _record_responses_failure(self, model: str | None, reasoning_effort: str | None) -> None:
        key = _responses_circuit_key(model, self.default_model, reasoning_effort)
        count = self._responses_failures.get(key, 0) + 1
        self._responses_failures[key] = count
        if count >= _RESPONSES_FAILURE_THRESHOLD:
            self._responses_tripped_at[key] = time.monotonic()
            logger.warning("Responses API circuit open for {} — falling back to Chat Completions", key)

    def _record_responses_success(self, model: str | None, reasoning_effort: str | None) -> None:
        key = _responses_circuit_key(model, self.default_model, reasoning_effort)
        self._responses_failures.pop(key, None)
        self._responses_tripped_at.pop(key, None)

    @staticmethod
    def _should_fallback_from_responses_error(e: Exception) -> bool:
        status, body = response_error_details(e)
        return is_unsupported_feature_error(status, body, RESPONSES_FEATURES)

    def _build_responses_body(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None,
        model: str | None, max_tokens: int, temperature: float, reasoning_effort: str | None,
        tool_choice: str | dict[str, Any] | None, provider_context: ProviderCallContext | None = None) -> dict[str, Any]:
        model_name = self._request_model_name(model or self.default_model)
        sanitized_messages = self._sanitize_messages(self._sanitize_empty_content(messages), model_name)
        sanitized_state = provider_context.conversation_state if provider_context is not None else None
        if sanitized_state is not None:
            sanitized_state = sanitized_state.with_pending_messages(
                self._sanitize_messages(self._sanitize_empty_content(sanitized_state.pending_messages), model_name))
        supports_reasoning_none = bool(self._spec and self._spec.name in {"deepseek", "xiaomi_mimo"})
        if self._spec and self._spec.name == "minimax" and model_name.lower() in MINIMAX_EFFORT_MODELS and reasoning_effort:
            reasoning_effort = dict(self._spec.reasoning_effort_remap).get(reasoning_effort.lower(), reasoning_effort)
        caps = self._responses_capabilities()
        prepared = self._responses.prepare(sanitized_messages, state=sanitized_state,
            provider=self._responses_state_provider(), model=model_name, tools=tools, tool_choice=tool_choice,
            preserve_reasoning=bool(caps is not None and caps.reasoning_replay == "plaintext"))
        body = prepared.body
        body["max_output_tokens"] = max(1, max_tokens)
        if self.supports_native_compaction(model_name):
            self._responses.add_compaction(body, provider_context.context_window_tokens if provider_context else None,
                (provider_context.output_reserve if provider_context else None) or max_tokens)
        if supports_temperature := self._supports_temperature(model_name, reasoning_effort):
            body["temperature"] = temperature
        reasoning_enabled = bool(reasoning_effort and reasoning_effort.lower() != "none")
        if (not supports_temperature or reasoning_enabled) and caps is not None and caps.reasoning_replay == "encrypted":
            body["include"] = ["reasoning.encrypted_content"]
        if reasoning_effort and (reasoning_effort.lower() != "none" or supports_reasoning_none):
            body["reasoning"] = {"effort": reasoning_effort}
        if prepared.replayed and "gpt-5.6" in model_name.lower():
            body.setdefault("reasoning", {})["context"] = "all_turns"
        if extra_body := getattr(self, "_extra_body", {}):
            merged = _deep_merge(body, {k: v for k, v in extra_body.items() if k not in {"include", "tools"}})
            if "include" in extra_body:
                base_inc, over_inc = body.get("include"), extra_body["include"]
                if isinstance(base_inc, list) and isinstance(over_inc, list):
                    deduped: list[object] = []
                    seen: set[str] = set()
                    for val in [*cast(list[object], base_inc), *cast(list[object], over_inc)]:
                        try:
                            key = json.dumps(val, sort_keys=True, ensure_ascii=False)
                        except Exception:
                            key = repr(val)
                        if key not in seen:
                            seen.add(key)
                            deduped.append(val)
                    merged["include"] = deduped
                else:
                    merged["include"] = over_inc
            _apply_extra_tools(merged, extra_body)
            body = merged
        if self._persistent_requested:
            if not isinstance((configured := body.get("tools", [])), list):
                raise ValueError("Persistent reasoning requires tools to be a list.")
            body["tools"] = [t for t in cast(list[object], configured) if _get(t, "type") != "clock" and not _is_named_function_tool(t, "clock")]
            body["tools"].append({"type": "clock"})
        if self._hosted_web_search_enabled():
            if isinstance((configured_tools := body.get("tools")), list):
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
                if isinstance((configured_include := body.get("include")), list):
                    if source_include not in configured_include:
                        body["include"] = [*configured_include, source_include]
                else:
                    body["include"] = [source_include]
        return body

    @staticmethod
    def _maybe_mapping(value: object) -> dict[str, Any] | None: return _maybe_mapping(value)

    @classmethod
    def _extract_text_content(cls, value: object) -> str | None:
        if value is None or isinstance(value, str):
            return value
        if not isinstance(value, list):
            return str(value)
        parts: list[str] = []
        for item in cast(list[object], value):
            if item_map := cls._maybe_mapping(item):
                if item_map.get("type") == "thinking":
                    continue
                if isinstance((text := item_map.get("text")), str):
                    parts.append(text)
                    continue
            if isinstance((text := getattr(item, "text", None)), str):
                parts.append(text)
            elif isinstance(item, str):
                parts.append(item)
        return "".join(parts) or None

    @classmethod
    def _extract_thinking_content(cls, value: object) -> str | None:
        if not isinstance(value, list):
            return None
        parts = [text for item in cast(list[object], value)
            if (m := cls._maybe_mapping(item)) and m.get("type") == "thinking" and (text := cls._extract_text_content(m.get("thinking")))]
        return "".join(parts) or None

    @classmethod
    def _extract_usage(cls, response: Any) -> LLMUsage | None:
        usage_obj = response_map.get("usage") if (response_map := cls._maybe_mapping(response)) is not None else getattr(response, "usage", None) or None
        if (usage_map := cls._maybe_mapping(usage_obj)) is not None:
            input_tokens, output_tokens = int(usage_map.get("prompt_tokens") or 0), int(usage_map.get("completion_tokens") or 0)
        elif usage_obj:
            input_tokens, output_tokens = int(getattr(usage_obj, "prompt_tokens", 0) or 0), int(getattr(usage_obj, "completion_tokens", 0) or 0)
        else:
            return None
        wire_total = cls._get_nested_int(usage_obj, ("total_tokens",))
        cache_read = next((cached for path in (("prompt_tokens_details", "cached_tokens"), ("cached_tokens",),
            ("prompt_cache_hit_tokens",)) if (cached := cls._get_nested_int(usage_map,
            path)) is not None or (usage_obj and (cached := cls._get_nested_int(usage_obj, path)) is not None)), None,
            )
        cache_write = cls._get_nested_int(usage_obj, ("prompt_tokens_details", "cache_write_tokens"))
        if (cache_read or 0) + (cache_write or 0) > input_tokens:
            cache_read = cache_write = None
        return LLMUsage.reported(input_tokens=input_tokens, output_tokens=output_tokens, total_tokens=wire_total,
            cache_read_tokens=cache_read, cache_write_tokens=cache_write)

    @staticmethod
    def _get_nested_int(obj: object, path: tuple[str, ...]) -> int | None:
        current: object = obj
        for seg in path:
            if current is None:
                return None
            current = cast(dict[str, Any], current).get(seg) if isinstance(current, dict) else getattr(current, seg, None)
        if current is None or isinstance(current, bool):
            return None
        try:
            return int(cast(Any, current))
        except (TypeError, ValueError):
            return None

    def _chat_interruption(self, reason: str, usage: LLMUsage | None, *, streamed_output: bool = False) -> LLMResponse | None:
        if not (self._spec and self._spec.name == "deepseek") or reason not in {"insufficient_system_resource", "aborted"}:
            return None
        overloaded = reason == "insufficient_system_resource"
        return LLMResponse(content=f"DeepSeek generation was interrupted ({reason}).", finish_reason="error",
            usage=usage, error_code=reason, error_kind="overloaded" if overloaded else "server_error",
            error_should_retry=overloaded and not streamed_output, preserve_provider_state_on_error=True)

    def _parse(self, response: Any) -> LLMResponse:
        if isinstance(response, str):
            return LLMResponse(content=response, finish_reason="stop")
        if (response_map := self._maybe_mapping(response)) is None:
            raise TypeError(f"Unsupported chat response type: {type(response).__name__}")
        if not (choices := cast(list[object], response_map.get("choices") or [])):
            content = self._extract_text_content(response_map.get("content") or response_map.get("output_text"))
            return (LLMResponse(content=content, reasoning_content=self._extract_text_content(response_map.get("reasoning_content")),
                finish_reason=str(response_map.get("finish_reason") or "stop"), usage=self._extract_usage(response_map))
                if content is not None else LLMResponse(content="Error: API returned empty choices.", finish_reason="error", error_kind="empty"))
        choice0 = self._maybe_mapping(choices[0]) or {}
        msg0 = self._maybe_mapping(choice0.get("message")) or {}
        content = self._extract_text_content(msg0.get("content"))
        finish_reason = str(choice0.get("finish_reason") or "stop")
        usage = self._extract_usage(response_map)
        if interrupted := self._chat_interruption(finish_reason, usage):
            return interrupted
        raw_tool_calls: list[object] = []
        if not content and msg0.get("reasoning") and self._spec and self._spec.reasoning_as_content:
            content = self._extract_text_content(msg0.get("reasoning"))
        reasoning_content = msg0.get("reasoning_content")
        if reasoning_content is None and msg0.get("reasoning"):
            reasoning_content = self._extract_text_content(msg0.get("reasoning"))
        if reasoning_content is None and getattr(getattr(self, "_spec", None), "extract_thinking_blocks", False):
            reasoning_content = self._extract_thinking_content(msg0.get("content"))
        for ch in choices:
            ch_map = self._maybe_mapping(ch) or {}
            m = self._maybe_mapping(ch_map.get("message")) or {}
            if isinstance((msg_tcs := cast(object, m.get("tool_calls"))), list) and msg_tcs:
                raw_tool_calls.extend(cast(list[object], msg_tcs))
                if ch_map.get("finish_reason") in ("tool_calls", "stop"):
                    finish_reason = str(ch_map["finish_reason"])
            content = content or self._extract_text_content(m.get("content"))
            if reasoning_content is None:
                reasoning_content = m.get("reasoning_content")
        seen_tc_ids: set[str] = set()
        parsed_tool_calls: list[ToolCallRequest] = []
        for tc in raw_tool_calls:
            tc_map = self._maybe_mapping(tc) or {}
            fn = self._maybe_mapping(tc_map.get("function")) or {}
            ec, prov, fn_prov = _extract_tc_extras(tc)
            raw_id = str(tc_map.get("id") or _short_tool_id())
            if not raw_id or raw_id in seen_tc_ids:
                raw_id = _short_tool_id()
            seen_tc_ids.add(raw_id)
            parsed_tool_calls.append(ToolCallRequest(id=raw_id, name=str(fn.get("name") or ""),
                arguments=parse_tool_arguments(fn.get("arguments", {})), extra_content=ec,
                provider_specific_fields=prov, function_provider_specific_fields=fn_prov))
        return LLMResponse(content=content, tool_calls=parsed_tool_calls, finish_reason=finish_reason,
            usage=usage, reasoning_content=reasoning_content if isinstance(reasoning_content, str) else None)

    @staticmethod
    def _handle_error(e: Exception, *, spec: ProviderSpec | None = None, api_base: str | None = None) -> LLMResponse:
        body = getattr(e, "doc", None) or getattr(e, "body", None) or getattr(getattr(e, "response", None), "text", None)
        body_text = body if isinstance(body, str) else str(body) if body is not None else ""
        msg = f"Error: {body_text.strip()[:500]}" if body_text.strip() else f"Error calling LLM: {e}"
        if spec and spec.is_local and any(tok in f"{body_text} {e}".lower() for tok in ("502", "connection", "refused")):
            msg += (f"\nHint: this is a local model endpoint. Check that the local server is reachable at {api_base or spec.default_api_base}, "
                "and if you are using a proxy/tunnel, make sure it can reach your local Ollama/vLLM service instead of routing localhost through the remote host.")
        return OpenAICompatProvider._sdk_error_response(e, msg, OpenAICompatProvider._sdk_error_payload(e), header_delay_only=True)

    async def _try_responses_api(self, client: AsyncOpenAIType, messages: list[dict[str, Any]], tools: list[dict[str,
        Any]] | None, model: str | None, max_tokens: int, temperature: float, reasoning_effort: str | None,
        tool_choice: str | dict[str, Any] | None, provider_context: ProviderCallContext | None, affinity: dict[str,
        str] | None, *, stream: bool = False, on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None, on_tool_call_delta: Callable[[dict[str,
        Any]], Awaitable[None]] | None = None) -> LLMResponse | None:
        if not self._should_use_responses_api(model, reasoning_effort):
            return None
        try:
            body = self._build_responses_body(messages, tools, model, max_tokens, temperature, reasoning_effort, tool_choice, provider_context)
            if stream:
                body["stream"] = True
            timeout_s = _PERSISTENT_REASONING_TIMEOUT_S if self._persistent_requested else None
            if stream:
                result = await self._responses.sdk_request(client, body, provider=self._responses_state_provider(),
                    extra_headers=affinity, timeout_s=timeout_s, on_content_delta=on_content_delta,
                    on_thinking_delta=on_thinking_delta, on_tool_call_delta=on_tool_call_delta)
            else:
                result = await self._responses.sdk_request(client, body, provider=self._responses_state_provider(),
                    extra_headers=affinity, timeout_s=timeout_s)
            self._record_responses_success(model, reasoning_effort)
            return result
        except Exception as responses_error:
            if self._responses_is_required(model, reasoning_effort) or not self._should_fallback_from_responses_error(responses_error):
                raise
            self._record_responses_failure(model, reasoning_effort)
            return None

    async def chat(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None,
        model: str | None = None, max_tokens: int = 4096, temperature: float = 0.7,
        reasoning_effort: str | None = None, tool_choice: str | dict[str, Any] | None = None,
        provider_context: ProviderCallContext | None = None) -> LLMResponse:
        client = await self._ensure_client()
        affinity = self._opencode_affinity_headers(provider_context)
        try:
            if (result := await self._try_responses_api(client, messages, tools, model, max_tokens, temperature,
                reasoning_effort, tool_choice, provider_context, affinity)) is not None:
                return result
            kwargs = await prepare_inline_images(self._build_kwargs(
                messages, tools, model, max_tokens, temperature, reasoning_effort, tool_choice, extra_headers=affinity))
            return self._parse(cast(Any, await _chat_completion(client, **kwargs)))
        except Exception as e:
            response = self._handle_error(e, spec=self._spec, api_base=self.api_base)
            if self._persistent_requested:
                response.error_should_retry = False
            return response

    async def chat_stream(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None,
        model: str | None = None, max_tokens: int = 4096, temperature: float = 0.7,
        reasoning_effort: str | None = None, tool_choice: str | dict[str, Any] | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None, on_thinking_delta: Callable[[str],
        Awaitable[None]] | None = None, on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        provider_context: ProviderCallContext | None = None) -> LLMResponse:
        client = await self._ensure_client()
        idle_timeout_s = resolve_stream_idle_timeout_s()
        affinity = self._opencode_affinity_headers(provider_context)
        try:
            if (result := await self._try_responses_api(client, messages, tools, model, max_tokens, temperature,
                reasoning_effort, tool_choice, provider_context, affinity, stream=True,
                on_content_delta=on_content_delta, on_thinking_delta=on_thinking_delta, on_tool_call_delta=on_tool_call_delta)) is not None:
                return result
            kwargs = await prepare_inline_images(self._build_kwargs(
                messages, tools, model, max_tokens, temperature, reasoning_effort, tool_choice, extra_headers=affinity))
            if self._spec and self._spec.name == "zhipu" and tools and on_tool_call_delta:
                # GLM withholds argument deltas by default, even with stream=True.
                kwargs.setdefault("extra_body", {})["tool_stream"] = True
            kwargs.update({"stream": True, "timeout": idle_timeout_s, "stream_options": {"include_usage": True}})
            chat_stream = cast(Any, await _chat_completion(client, **kwargs))
            async with _managed_chat_stream(chat_stream) as stream:
                accumulator = self._ChatStreamAccumulator(type(self))
                parse_error: Exception | None = None
                completed = False
                stream_iter: AsyncIterator[Any] = stream.__aiter__()
                while True:
                    try:
                        chunk: Any = await asyncio.wait_for(stream_iter.__anext__(), timeout=idle_timeout_s)
                    except StopAsyncIteration:
                        break
                    indexed_calls = None
                    if choices := _get(chunk, "choices"):
                        completed |= bool(_get(choices[0], "finish_reason"))
                        delta_obj = _get(choices[0], "delta")
                        raw_delta_content = _get(delta_obj, "content")
                        if on_thinking_delta:
                            r_text = self._extract_text_content(_get(delta_obj, "reasoning_content") or _get(delta_obj, "reasoning")) or self._extract_thinking_content(raw_delta_content)
                            if r_text:
                                await _emit_chat_delta(on_thinking_delta, r_text)
                        if on_content_delta and (text := self._extract_text_content(raw_delta_content)):
                            await _emit_chat_delta(on_content_delta, text)
                        if on_tool_call_delta:
                            indexed_calls = accumulator.indexed_calls(_get(delta_obj, "tool_calls") or [])
                            for tool_index, tool_delta in indexed_calls:
                                fn = _get(tool_delta, "function")
                                await _emit_chat_delta(on_tool_call_delta, {"index": tool_index, "call_id": str(_get(tool_delta, "id") or ""),
                                    "name": str(_get(fn, "name") or "") if fn is not None else "",
                                    "arguments_delta": str(_get(fn, "arguments") or "") if fn is not None else ""})
                            if fc := _get(delta_obj, "function_call"):
                                await _emit_chat_delta(on_tool_call_delta, {"index": 0, "call_id": "",
                                    "name": str(_get(fc, "name") or ""), "arguments_delta": str(_get(fc, "arguments") or "")})
                    if parse_error is None:
                        try:
                            accumulator.add(chunk, indexed_calls)
                        except Exception as e:
                            parse_error = e.with_traceback(None)
                if not completed:
                    raise ConnectionError("Model stream ended before a finish reason was received")
                if parse_error is not None:
                    raise parse_error
                result = accumulator.finish()
                # The shared retry guard tracks text, but reasoning and tool deltas can also be visible.
                return self._chat_interruption(result.finish_reason, result.usage,
                    streamed_output=bool(result.content or result.reasoning_content or result.tool_calls)) or result
        except _ChatStreamCallbackError as e:
            response = self._handle_error(e.error, spec=self._spec, api_base=self.api_base)
            response.error_kind, response.error_should_retry = "callback", False
            return response
        except _ChatStreamCloseError as e:
            return LLMResponse(content=f"Error closing LLM stream: {e}", finish_reason="error", error_kind="cleanup", error_should_retry=False)
        except asyncio.TimeoutError:
            stalled_s = _PERSISTENT_REASONING_TIMEOUT_S if self._persistent_requested else idle_timeout_s
            return LLMResponse(content=f"Error calling LLM: stream stalled for more than {stalled_s:g} seconds",
                finish_reason="error", error_kind="timeout", error_should_retry=False if self._persistent_requested else None)
        except Exception as e:
            response = self._handle_error(e, spec=self._spec, api_base=self.api_base)
            if self._persistent_requested:
                response.error_should_retry = False
            return response

    def get_default_model(self) -> str: return self.default_model
    class _ChatStreamAccumulator:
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
            return self._tool_calls.setdefault(index, {"id": "", "name": "", "arguments": "", "extra_content": None, "prov": None, "fn_prov": None})
        def indexed_calls(self, calls: list[object]) -> list[tuple[int, object]]:
            taken = {i for tc in calls if isinstance(i := _get(tc, "index"), int)}
            resolved: list[tuple[int, object]] = []
            for pos, tc in enumerate(calls):
                index, call_id = _get(tc, "index"), _get(tc, "id")
                if index is None:
                    index = pos if len(calls) > 1 else self._last_index
                    if call_id and self._ids.get(index) != call_id:
                        index = next((i for i, v in self._ids.items() if v == call_id and i not in taken), index)
                    if index in taken or (call_id and self._ids.get(index) not in (None, call_id)):
                        index = max(self._ids.keys() | taken) + 1
                if isinstance(index, int):
                    taken.add(index)
                    self._last_index = index
                    if call_id:
                        self._ids[index] = call_id
                resolved.append((index, tc))
            return resolved
        def add(self, chunk: Any, indexed_calls: list[tuple[int, object]] | None = None) -> None:
            if isinstance(chunk, str):
                self._content_parts.append(chunk)
                return
            cls = self._parser
            if (chunk_map := cls._maybe_mapping(chunk)) is None:
                raise TypeError(f"Unsupported chat chunk type: {type(chunk).__name__}")
            if not (choices := cast(list[object], chunk_map.get("choices") or [])):
                self._usage = cls._extract_usage(chunk_map) or self._usage
                if text := cls._extract_text_content(chunk_map.get("content") or chunk_map.get("output_text")):
                    self._content_parts.append(text)
                return
            choice = cls._maybe_mapping(choices[0]) or {}
            if choice.get("finish_reason"):
                self._finish_reason = str(choice["finish_reason"])
            delta = cls._maybe_mapping(choice.get("delta")) or {}
            raw_delta_content = delta.get("content")
            if text := cls._extract_text_content(raw_delta_content):
                self._content_parts.append(text)
            if r_text := (cls._extract_text_content(delta.get("reasoning_content"))
                or cls._extract_text_content(delta.get("reasoning"))
                or cls._extract_thinking_content(raw_delta_content)):
                self._reasoning_parts.append(r_text)
            for index, tc in (indexed_calls if indexed_calls is not None else self.indexed_calls(delta.get("tool_calls") or [])):
                buf = self._tool_call(index)
                if tc_id := _get(tc, "id"):
                    buf["id"] = str(tc_id)
                if (fn := _get(tc, "function")) is not None:
                    if fn_name := _get(fn, "name"):
                        buf["name"] = str(fn_name)
                    if fn_args := _get(fn, "arguments"):
                        buf["arguments"] += str(fn_args)
                ec, prov, fn_prov = _extract_tc_extras(tc)
                buf.update({k: v for k, v in (("extra_content", ec), ("prov", prov), ("fn_prov", fn_prov)) if v})
            if fc := delta.get("function_call"):
                buf = self._tool_call(0)
                if fn_name := _get(fc, "name"):
                    buf["name"] = str(fn_name)
                if fn_args := _get(fc, "arguments"):
                    buf["arguments"] += str(fn_args)
            self._usage = cls._extract_usage(chunk_map) or self._usage
        def finish(self) -> LLMResponse:
            seen_ids: set[str] = set()
            for buf in self._tool_calls.values():
                if not buf["id"] or buf["id"] in seen_ids:
                    buf["id"] = _short_tool_id()
                seen_ids.add(buf["id"])
            tool_calls = [ToolCallRequest(id=buf["id"] or _short_tool_id(), name=buf["name"],
                arguments=parse_tool_arguments(buf["arguments"]), extra_content=buf.get("extra_content"),
                provider_specific_fields=buf.get("prov"), function_provider_specific_fields=buf.get("fn_prov"))
                for buf in self._tool_calls.values()]
            return LLMResponse(content="".join(self._content_parts) or None, tool_calls=tool_calls,
                finish_reason=self._finish_reason, usage=self._usage,
                reasoning_content="".join(self._reasoning_parts) or None)
