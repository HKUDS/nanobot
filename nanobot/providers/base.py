from __future__ import annotations

import asyncio
import json
import os
import random
import re
import time
from abc import ABC, abstractmethod
from collections.abc import Awaitable, Callable
from contextlib import suppress
from copy import deepcopy
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import TYPE_CHECKING, Any, Literal, cast

import json_repair
from loguru import logger

from nanobot.events import (
    NO_EVENTS,
    EventSink,
    ResponseSource,
    ResponseSourceEvent,
    RetryStatusEvent,
    RetryWaitEvent,
)
from nanobot.llm_usage.types import LLMUsage as LLMUsage
from nanobot.providers.compaction import (
    NativeCompaction,
    ProviderCompactionEvents,
    ProviderStateCommitError,
    provider_compaction_scope,
)
from nanobot.providers.generation import GenerationSettings as GenerationSettings
from nanobot.providers.image_input import replace_replayed_images
from nanobot.providers.model_options import ModelOptions
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.helpers import sanitize_surrogates_deep

if TYPE_CHECKING:
    from nanobot.llm_usage.models import LLMCallRecord
    from nanobot.providers.codex_persistent import TurnClock
    from nanobot.utils.llm_runtime import LLMRuntime

STREAM_IDLE_TIMEOUT_ENV = "NANOBOT_STREAM_IDLE_TIMEOUT_S"
DEFAULT_STREAM_IDLE_TIMEOUT_S = 90.0
MAX_STREAM_IDLE_TIMEOUT_S = 3600.0
RETRY_AFTER_BUFFER = 1
CONTEXT_SAFETY_BUFFER = 1024
RetryEventCallback = Callable[[str], Awaitable[None]]
LLMCallObserver = Callable[["LLMCallRecord"], None]
ProviderCompactionScope = Literal["prior_context", "current_request"]
RetryStatusCallback = Callable[[RetryStatusEvent], Awaitable[None]]

@dataclass
class RetryBudget:
    remaining: int

    def take(self) -> bool:
        if self.remaining <= 0:
            return False
        self.remaining -= 1
        return True

def resolve_stream_idle_timeout_s(*, env_value: str | None = None, default: float = DEFAULT_STREAM_IDLE_TIMEOUT_S) -> float:
    raw = os.environ.get(STREAM_IDLE_TIMEOUT_ENV) if env_value is None else env_value
    if raw is None or not raw.strip():
        return default
    try:
        value = float(raw)
    except (TypeError, ValueError):
        logger.warning("Ignoring invalid {}={!r}; using {}", STREAM_IDLE_TIMEOUT_ENV, raw, default)
        return default
    if value <= 0:
        logger.warning("Ignoring non-positive {}={!r}; using {}", STREAM_IDLE_TIMEOUT_ENV, raw, default)
        return default
    if value > MAX_STREAM_IDLE_TIMEOUT_S:
        logger.warning("Clamping {}={!r} to {}", STREAM_IDLE_TIMEOUT_ENV, raw, MAX_STREAM_IDLE_TIMEOUT_S)
        return MAX_STREAM_IDLE_TIMEOUT_S
    return value

@dataclass
class ToolCallRequest:
    id: str
    name: str
    arguments: Any
    extra_content: dict[str, Any] | None = None
    provider_specific_fields: dict[str, Any] | None = None
    function_provider_specific_fields: dict[str, Any] | None = None

    def has_valid_name(self) -> bool:
        # Gateways can emit null names. Persisting one makes Anthropic reject every replay.
        return isinstance(name := cast(object, self.name), str) and bool(name)

    def to_openai_tool_call(self) -> dict[str, Any]:
        fn: dict[str, Any] = {"name": self.name, "arguments": self.arguments if isinstance(self.arguments, str) else json.dumps(self.arguments, ensure_ascii=False)}
        if self.function_provider_specific_fields:
            fn["provider_specific_fields"] = self.function_provider_specific_fields
        tc: dict[str, Any] = {"id": self.id, "type": "function", "function": fn}
        if self.extra_content:
            tc["extra_content"] = self.extra_content
        if self.provider_specific_fields:
            tc["provider_specific_fields"] = self.provider_specific_fields
        return tc

def parse_tool_arguments(arguments: Any) -> Any:
    if arguments is None:
        return {}
    if not isinstance(arguments, str):
        return arguments
    if not (stripped := arguments.strip()):
        return {}
    try:
        parsed = json.loads(stripped)
    except Exception:
        return arguments
    return arguments if parsed is None else parsed

def tool_arguments_object_for_replay(arguments: Any) -> dict[str, Any]:
    if isinstance(arguments, dict):
        return cast(dict[str, Any], arguments)
    if not isinstance(arguments, str) or not (stripped := arguments.strip()):
        return {}
    try:
        parsed = json.loads(stripped)
    except Exception:
        try:
            parsed = json_repair.loads(stripped)
        except Exception:
            return {}
    return cast(dict[str, Any], parsed) if isinstance(parsed, dict) else {}

def tool_arguments_json_for_replay(arguments: Any) -> str:
    return json.dumps(tool_arguments_object_for_replay(arguments), ensure_ascii=False)

@dataclass
class ProviderConversationState:
    kind: str
    provider: str
    model: str
    version: int
    payload: dict[str, Any] = field(default_factory=dict, repr=False)
    pending_messages: list[dict[str, Any]] = field(default_factory=list, repr=False)

    def with_pending_messages(self, messages: list[dict[str, Any]]) -> ProviderConversationState:
        return replace(self, pending_messages=deepcopy(messages))

    def to_private_record(self) -> dict[str, Any]:
        return {"kind": self.kind, "provider": self.provider, "model": self.model, "version": self.version,
            "payload": deepcopy(self.payload), "pending_messages": deepcopy(self.pending_messages)}

    @classmethod
    def from_private_record(cls, value: object) -> ProviderConversationState | None:
        if not isinstance(value, dict):
            return None
        d = cast(dict[str, Any], value)
        kind, provider, model, version, payload, pending = d.get("kind"), d.get("provider"), d.get("model"), d.get("version"), d.get("payload"), d.get("pending_messages", [])
        if (not isinstance(kind, str) or not kind or not isinstance(provider, str) or not provider or not isinstance(model, str) or not model
            or isinstance(version, bool) or not isinstance(version, int)
            or not isinstance(payload, dict) or not isinstance(pending, list) or any(not isinstance(m, dict) for m in cast(list[object], pending))):
            return None
        return cls(kind=kind, provider=provider, model=model, version=version,
            payload=deepcopy(cast(dict[str, Any], payload)), pending_messages=deepcopy(cast(list[dict[str, Any]], pending)))

@dataclass(frozen=True)
class CompactedRequest:
    messages: list[dict[str, Any]]
    commit: Callable[[], Awaitable[None]] | None = None
    input_tokens: int | None = None

@dataclass(frozen=True)
class ProviderCallContext:
    conversation_state: ProviderConversationState | None = field(default=None, repr=False)
    context_window_tokens: int | None = None
    session_id: str | None = field(default=None, repr=False)
    events: EventSink = field(default=NO_EVENTS, repr=False, compare=False)
    response_preset: str | None = None
    response_is_fallback: bool = False
    model_options: ModelOptions = ModelOptions()
    prepare_fallback: Callable[[LLMRuntime, list[dict[str, Any]]], Awaitable[CompactedRequest | None]] | None = field(default=None, repr=False, compare=False)
    output_reserve: int | None = None
    compaction_input_budget: int | None = None
    compaction: ProviderCompactionEvents | None = field(default=None, repr=False, compare=False)
    on_native_compaction: Callable[[ProviderConversationState], Awaitable[None]] | None = field(default=None, repr=False, compare=False)
    retry_available: bool = field(default=False, repr=False, compare=False)
    turn_clock: TurnClock | None = field(default=None, repr=False, compare=False)

    @property
    def accepted_compaction(self) -> NativeCompaction | None:
        initial, accepted = self.conversation_state, (self.compaction.accepted if self.compaction is not None else None)
        if initial is None or accepted is None:
            return None
        cur = accepted.state
        return accepted if (initial.kind, initial.provider, initial.model, initial.version) == (cur.kind, cur.provider, cur.model, cur.version) else None

    @property
    def current_conversation_state(self) -> ProviderConversationState | None:
        return accepted.state if (accepted := self.accepted_compaction) is not None else self.conversation_state

@dataclass
class LLMResponse:
    content: str | None
    tool_calls: list[ToolCallRequest] = field(default_factory=list)
    finish_reason: str = "stop"
    usage: LLMUsage | None = None
    generation_ms: int | None = None
    ttft_ms: int | None = None
    retry_after: float | None = None
    reasoning_content: str | None = None
    thinking_blocks: list[dict[str, Any]] | None = None
    provider_state: ProviderConversationState | None = field(default=None, repr=False)
    provider_compaction_applied: bool = field(default=False, repr=False)
    provider_compaction_event_id: str | None = field(default=None, repr=False)
    provider_compaction_state: ProviderConversationState | None = field(default=None, repr=False)
    provider_compaction_scope: ProviderCompactionScope | None = field(default=None, repr=False)
    preserve_provider_state_on_error: bool | None = field(default=None, repr=False)
    error_status_code: int | None = None
    error_kind: str | None = None
    error_type: str | None = None
    error_code: str | None = None
    error_retry_after_s: float | None = None
    error_should_retry: bool | None = None
    primary_error_kind: str | None = field(default=None, repr=False)
    is_fallback: bool = field(default=False, repr=False)

    @property
    def has_tool_calls(self) -> bool: return len(self.tool_calls) > 0

    @property
    def should_execute_tools(self) -> bool:
        # Gateways can attach tool calls even to refusal, content_filter or error responses (#3220).
        return self.has_tool_calls and self.finish_reason in ("tool_calls", "function_call", "stop")
SYNTHETIC_USER_CONTENT = "(conversation continued)"

class LLMProvider(ABC):
    _chat_accepts_provider_context = False
    _CHAT_RETRY_DELAYS = (1, 2, 4)
    _PERSISTENT_MAX_DELAY = 60
    _PERSISTENT_IDENTICAL_ERROR_LIMIT = 10
    _RETRY_HEARTBEAT_CHUNK = 30
    _TRANSIENT_ERROR_MARKERS = ("429", "rate limit", "500", "502", "503", "504", "overloaded", "timeout",
        "timed out", "connection", "server error", "server_error", "temporarily unavailable", "速率限制", "访问量过大")
    _RETRYABLE_STATUS_CODES = frozenset({408, 409, 429})
    _TRANSIENT_ERROR_KINDS = frozenset({"timeout", "connection"})
    _NON_RETRYABLE_429_ERROR_TOKENS = frozenset({"insufficient_quota", "quota_exceeded", "quota_exhausted",
        "billing_hard_limit_reached", "insufficient_balance", "insufficient_credits",
        "credit_balance_too_low", "billing_not_active", "payment_required"})
    _NON_RETRYABLE_429_TEXT_MARKERS = ("insufficient_quota", "insufficient quota", "quota exceeded",
        "quota exhausted", "billing hard limit", "billing_hard_limit_reached", "billing not active",
        "insufficient balance", "insufficient_balance", "insufficient credits", "insufficient_credits",
        "credit balance too low", "payment required", "out of credits", "out of quota", "exceeded your current quota")
    _SENTINEL = object()

    def __init__(self, api_key: str | None = None, api_base: str | None = None, *, provider_name: str):
        if not isinstance(name := cast(object, provider_name), str) or not name.strip():
            raise ValueError("provider_name must be a non-empty configured identity")
        self.api_key = api_key
        self.api_base = api_base
        self.provider_name = provider_name
        self.generation: GenerationSettings = GenerationSettings()
        self.supports_images = True
        self._llm_call_observer: LLMCallObserver | None = None
        self._usage_estimation_slots = asyncio.Semaphore(2)

    def set_llm_call_observer(self, observer: LLMCallObserver | None) -> None: self._llm_call_observer = observer

    def _usage_for_call(self, response: LLMResponse, kwargs: dict[str, Any]) -> LLMUsage | None:
        usage = response.usage
        if usage is None or usage.total_tokens == 0:
            if response.finish_reason in {"error", "cancelled"}:
                return None
            if not isinstance((messages := kwargs.get("messages")), list):
                return usage
            tools = cast(list[dict[str, Any]], tv) if isinstance((tv := kwargs.get("tools")), list) else None
            model = mv if isinstance((mv := kwargs.get("model")), str) else self.get_default_model()
            try:
                from nanobot.utils.helpers import (
                    build_assistant_message,
                    estimate_message_tokens,
                    estimate_prompt_tokens_chain,
                )
                input_tokens, _ = estimate_prompt_tokens_chain(self, model, cast(list[dict[str, Any]], messages), tools)
                assistant_msg = build_assistant_message(response.content or "",
                    tool_calls=[c.to_openai_tool_call() for c in response.tool_calls],
                    reasoning_content=response.reasoning_content, thinking_blocks=response.thinking_blocks)
                usage = LLMUsage.estimated(input_tokens=max(0, input_tokens), output_tokens=max(0, estimate_message_tokens(assistant_msg)))
            except Exception:
                logger.exception("failed to estimate usage for {}", self.provider_name)
                return usage
        return usage.with_timing(generation_ms=response.generation_ms, ttft_ms=response.ttft_ms)

    def _observe_llm_call(self, response: LLMResponse, kwargs: dict[str, Any], *, started_at_ms: int, started_at_ns: int, stream: bool) -> LLMResponse:
        if (observer := self._llm_call_observer) is None:
            return response
        return self._record_llm_call(response, kwargs, observer=observer, usage=self._usage_for_call(response, kwargs),
            started_at_ms=started_at_ms, started_at_ns=started_at_ns, finished_at_ns=time.monotonic_ns(), stream=stream)

    def _record_llm_call(self, response: LLMResponse, kwargs: dict[str, Any], *, observer: LLMCallObserver,
        usage: LLMUsage | None, started_at_ms: int, started_at_ns: int, finished_at_ns: int, stream: bool) -> LLMResponse:
        if usage is not None:
            response.usage = usage
        model = mv if isinstance((mv := kwargs.get("model")), str) and mv else self.get_default_model()
        try:
            from nanobot.llm_usage.context import current_llm_usage_source
            from nanobot.llm_usage.models import LLMCallRecord
            observer(LLMCallRecord(started_at_ms=started_at_ms, duration_ms=max(0,
                (finished_at_ns - started_at_ns) // 1_000_000), provider=self.provider_name, model=model,
                source=current_llm_usage_source(), stream=stream, finish_reason=response.finish_reason, usage=usage,
                error_status_code=response.error_status_code, error_kind=response.error_kind))
        except Exception:
            logger.exception("LLM call observer failed for {}", self.provider_name)
        return response

    def can_resume_conversation_state(self, state: ProviderConversationState, model: str | None = None) -> bool: return False

    def supports_native_compaction(self, model: str | None = None) -> bool: return False

    def supports_pre_request_compaction(self, model: str | None = None) -> bool: return False

    @staticmethod
    def _sanitize_empty_content(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for raw_msg in messages:
            msg = {k: v for k, v in raw_msg.items() if k != "_meta"}
            content = msg.get("content")
            if isinstance(content, str) and not content:
                msg["content"] = None if (msg.get("role") == "assistant" and msg.get("tool_calls")) else "(empty)"
            elif isinstance(content, list):
                new_items: list[Any] = []
                changed = False
                for raw_item in cast(list[object], content):
                    item = cast(dict[str, Any], raw_item) if isinstance(raw_item, dict) else None
                    if item is not None and item.get("type") in ("text", "input_text", "output_text") and not item.get("text"):
                        changed = True
                    elif item is not None and "_meta" in item:
                        new_items.append({k: v for k, v in item.items() if k != "_meta"})
                        changed = True
                    else:
                        new_items.append(raw_item)
                if changed:
                    msg["content"] = new_items or (None if (msg.get("role") == "assistant" and msg.get("tool_calls")) else "(empty)")
            elif isinstance(content, dict):
                msg["content"] = [content]
            result.append(msg)
        sanitized = sanitize_surrogates_deep(result)
        return cast(list[dict[str, Any]], sanitized) if isinstance(sanitized, list) else result

    @classmethod
    def _tool_cache_marker_indices(cls, tools: list[dict[str, Any]]) -> list[int]:
        if not tools:
            return []
        tail_idx = len(tools) - 1
        def tool_name(t: dict[str, Any]) -> str:
            if isinstance((n := t.get("name")), str):
                return n
            fn = t.get("function")
            return fn_n if isinstance(fn, dict) and isinstance((fn_n := cast(dict[str, Any], fn).get("name")), str) else ""
        last_builtin = next((i for i in range(tail_idx, -1, -1) if not tool_name(tools[i]).startswith("mcp_")), None)
        return [last_builtin, tail_idx] if last_builtin is not None and last_builtin != tail_idx else [tail_idx]

    @staticmethod
    def _sanitize_request_messages(messages: list[dict[str, Any]], allowed_keys: frozenset[str]) -> list[dict[str, Any]]:
        return [{**clean, **({"content": None} if clean.get("role") == "assistant" and "content" not in clean else {})}
            for msg in messages for clean in ({k: v for k, v in msg.items() if k in allowed_keys},)]

    @abstractmethod
    async def chat(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None,
        model: str | None = None, max_tokens: int = 4096, temperature: float = 0.7,
        reasoning_effort: str | None = None, tool_choice: str | dict[str, Any] | None = None) -> LLMResponse:
        pass

    @staticmethod
    def _error_response_from_exception(exc: Exception) -> LLMResponse:
        error_names = tuple(cls.__name__.lower() for cls in type(exc).__mro__)
        error_kind, error_should_retry = next(((k, r) for tokens, k, r in ((("timeout",), "timeout", True),
            (("connect", "connection", "network", "protocol", "transport"), "connection", True), (("ratelimit",
            "throttl"), "rate_limit", True), (("server", "internal"), "server_error", True), (("auth", "credential",
            "permissiondenied", "unauthor"), "authentication", None),
            ) if any(tok in name for name in error_names for tok in tokens)), (None, None),)
        raw_status = getattr(exc, "status_code", None)
        if raw_status is None and (response := getattr(exc, "response", None)) is not None:
            raw_status = getattr(response, "status_code", None)
        try:
            error_status_code = int(raw_status) if raw_status is not None else None
        except (TypeError, ValueError):
            error_status_code = None
        raw_error_type, raw_error_code = getattr(exc, "error_type", None), getattr(exc, "error_code", None)
        return LLMResponse(content=f"Error calling LLM: {str(exc).strip() or type(exc).__name__}", finish_reason="error",
            error_status_code=error_status_code, error_kind=error_kind,
            error_type=str(raw_error_type) if raw_error_type is not None else None,
            error_code=str(raw_error_code) if raw_error_code is not None else None,
            error_should_retry=error_should_retry)

    @classmethod
    def is_transient_response(cls, response: LLMResponse) -> bool:
        if response.error_should_retry is not None:
            return bool(response.error_should_retry)
        if response.error_status_code is not None:
            if (status := int(response.error_status_code)) == 429:
                return not cls.is_arrearage_response(response)
            if status in cls._RETRYABLE_STATUS_CODES or status >= 500:
                return True
        if (response.error_kind or "").strip().lower() in cls._TRANSIENT_ERROR_KINDS:
            return True
        err = (response.content or "").lower()
        return any(marker in err for marker in cls._TRANSIENT_ERROR_MARKERS)

    @classmethod
    def is_arrearage_response(cls, response: LLMResponse) -> bool:
        if response.error_status_code is not None and int(response.error_status_code) == 402:
            return True
        if any(t in cls._NON_RETRYABLE_429_ERROR_TOKENS for v in (response.error_type, response.error_code)
            if (t := cls._normalize_error_token(v)) is not None):
            return True
        content = (response.content or "").lower()
        return any(marker in content for marker in cls._NON_RETRYABLE_429_TEXT_MARKERS)

    @staticmethod
    def _normalize_error_token(value: Any) -> str | None:
        return None if value is None else str(value).strip().lower() or None

    @classmethod
    def _extract_error_type_code(cls, payload: Any) -> tuple[str | None, str | None]:
        data: dict[str, Any] | None = cast(dict[str, Any], payload) if isinstance(payload, dict) else None
        if data is None and isinstance(payload, str) and (text := payload.strip()):
            with suppress(Exception):
                if isinstance((parsed := json.loads(text)), dict):
                    data = cast(dict[str, Any], parsed)
        if data is None:
            return None, None
        type_val, code_val = data.get("type"), data.get("code")
        if isinstance((err := data.get("error")), dict):
            err_map = cast(dict[str, Any], err)
            type_val, code_val = err_map.get("type") or type_val, err_map.get("code") or code_val
        return cls._normalize_error_token(type_val), cls._normalize_error_token(code_val)

    @staticmethod
    def _sdk_error_payload(error: Exception) -> Any:
        response = getattr(error, "response", None)
        payload = getattr(error, "body", None) or getattr(error, "doc", None) or getattr(response, "text", None)
        if payload is None and callable(read_json := getattr(response, "json", None)):
            with suppress(Exception):
                return read_json()
        return payload

    @classmethod
    def _sdk_error_response(cls, error: Exception, message: str, payload: Any, *, header_delay_only: bool = False) -> LLMResponse:
        response = getattr(error, "response", None)
        headers = getattr(response, "headers", None)
        status = getattr(error, "status_code", None)
        if status is None:
            status = getattr(response, "status_code", None)
        raw_retry = headers.get("x-should-retry") if headers is not None else None
        should_retry = {"true": True, "false": False}.get(raw_retry.strip().lower()) if isinstance(raw_retry, str) else None
        kind = type(error).__name__.lower()
        error_type, error_code = cls._extract_error_type_code(payload)
        header_delay = cls._extract_retry_after_from_headers(headers)
        delay = header_delay if header_delay is not None else cls._extract_retry_after(message)
        usage = getattr(error, "usage", None)
        return LLMResponse(content=message, finish_reason="error", usage=usage if isinstance(usage,
            LLMUsage) else None, retry_after=delay, error_status_code=int(status) if status is not None else None,
            error_kind=next((t for t in ("timeout", "connection") if t in kind), None), error_type=error_type,
            error_code=error_code, error_retry_after_s=header_delay if header_delay_only else delay,
            error_should_retry=should_retry)

    @classmethod
    def retryable_http_status(cls, status: int, error_type: str | None, error_code: str | None, content: str | None) -> bool:
        return (not cls.is_arrearage_response(LLMResponse(content=content, finish_reason="error", error_status_code=status, error_type=error_type, error_code=error_code))
            if status == 429 else status in cls._RETRYABLE_STATUS_CODES or status >= 500)

    @staticmethod
    def _content_as_blocks(content: Any) -> list[dict[str, Any]]:
        if isinstance(content, list):
            return [dict(cast(dict[str, Any], item)) if isinstance(item, dict) else {"type": "text", "text": str(item)} for item in cast(list[object], content)]
        return [] if content is None else [{"type": "text", "text": str(content)}]

    @staticmethod
    def _enforce_role_alternation(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if not messages:
            return messages
        merged: list[dict[str, Any]] = []
        for msg in messages:
            role = msg.get("role")
            if merged and role in ("user", "assistant") and merged[-1].get("role") == role:
                prev = merged[-1]
                if role == "assistant":
                    if msg.get("tool_calls"):
                        merged[-1] = dict(msg)
                        continue
                    if prev.get("tool_calls"):
                        continue
                prev_c, curr_c = prev.get("content") or "", msg.get("content") or ""
                if isinstance(prev_c, str) and isinstance(curr_c, str):
                    prev["content"] = "\n\n".join(filter(None, (prev_c, curr_c)))
                elif role == "user":
                    merged[-1] = {**msg, "content": [*LLMProvider._content_as_blocks(prev_c), *LLMProvider._content_as_blocks(curr_c)]}
                else:
                    merged[-1] = dict(msg)
            else:
                merged.append(dict(msg))
        last_popped = None
        while merged and merged[-1].get("role") == "assistant":
            last_popped = merged.pop()
        if merged and last_popped is not None and not any(m.get("role") in ("user", "tool") for m in merged):
            merged.append({**last_popped, "role": "user"})
        # GLM rejects a system prompt followed directly by a bare assistant turn (error 1214).
        for i, msg in enumerate(merged):
            if msg.get("role") != "system":
                if msg.get("role") == "assistant" and not msg.get("tool_calls"):
                    merged.insert(i, {"role": "user", "content": SYNTHETIC_USER_CONTENT})
                break
        return merged

    @staticmethod
    def _contains_image_content(value: object) -> bool:
        if isinstance(value, dict):
            m = cast(dict[str, object], value)
            return m.get("type") in {"image_url", "input_image"} or any(LLMProvider._contains_image_content(v) for v in m.values())
        return isinstance(value, list) and any(LLMProvider._contains_image_content(v) for v in cast(list[object], value))

    @staticmethod
    def _request_contains_images(messages: list[dict[str, Any]], context: ProviderCallContext | None = None) -> bool:
        state = context.current_conversation_state if context is not None else None
        return LLMProvider._contains_image_content([messages, state.payload if state else None, state.pending_messages if state else None])

    def _image_input_error(self, messages: list[dict[str, Any]], context: ProviderCallContext | None = None) -> LLMResponse | None:
        return None if self.supports_images or not self._request_contains_images(messages, context) else LLMResponse(
            content="This model preset does not support image input. Select an image-capable preset in model settings.",
            finish_reason="error", error_kind="unsupported_image", error_code="unsupported_image", error_should_retry=False)

    async def chat_stream(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None,
        model: str | None = None, max_tokens: int = 4096, temperature: float = 0.7,
        reasoning_effort: str | None = None, tool_choice: str | dict[str, Any] | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None) -> LLMResponse:
        _ = on_thinking_delta, on_tool_call_delta
        response = await asyncio.wait_for(self.chat(messages=messages, tools=tools, model=model,
            max_tokens=max_tokens, temperature=temperature, reasoning_effort=reasoning_effort,
            tool_choice=tool_choice), timeout=resolve_stream_idle_timeout_s())
        if on_content_delta and response.content and response.finish_reason != "error":
            await on_content_delta(response.content)
        return response

    async def chat_with_context(self, *, provider_context: ProviderCallContext, **kwargs: Any) -> LLMResponse:
        if self._chat_accepts_provider_context:
            kwargs["provider_context"] = provider_context
        return await self.chat(**kwargs)

    async def chat_stream_with_context(self, *, provider_context: ProviderCallContext, **kwargs: Any) -> LLMResponse:
        if self._chat_accepts_provider_context:
            kwargs["provider_context"] = provider_context
        return await self.chat_stream(**kwargs)

    async def _observed_chat_attempt(self, kwargs: dict[str, Any], *, stream: bool) -> LLMResponse:
        started_at_ms, started_at_ns = time.time_ns() // 1_000_000, time.monotonic_ns()
        first_output_at_ns: int | None = None
        def timed(cb: Callable[[str], Awaitable[None]]) -> Callable[[str], Awaitable[None]]:
            async def record(delta: str) -> None:
                nonlocal first_output_at_ns
                if delta and first_output_at_ns is None:
                    first_output_at_ns = time.monotonic_ns()
                await cb(delta)
            return record
        if stream and self._llm_call_observer is not None:
            for key in ("on_content_delta", "on_thinking_delta"):
                if callable(cb := kwargs.get(key)):
                    kwargs[key] = timed(cast(Callable[[str], Awaitable[None]], cb))
        try:
            if isinstance((ctx := kwargs.pop("provider_context", None)), ProviderCallContext):
                response = await (self.chat_stream_with_context if stream else self.chat_with_context)(provider_context=ctx, **kwargs)
            else:
                response = await (self.chat_stream if stream else self.chat)(**kwargs)
        except asyncio.CancelledError:
            self._observe_llm_call(LLMResponse(content=None, finish_reason="cancelled", error_kind="cancelled"),
                kwargs, started_at_ms=started_at_ms, started_at_ns=started_at_ns, stream=stream)
            raise
        except ProviderStateCommitError:
            raise
        except Exception as exc:
            response = self._error_response_from_exception(exc)
        if first_output_at_ns is not None:
            finished_at_ns = time.monotonic_ns()
            if response.ttft_ms is None:
                response.ttft_ms = max(0, round((first_output_at_ns - started_at_ns) / 1_000_000))
            if response.generation_ms is None:
                response.generation_ms = max(1, round((finished_at_ns - first_output_at_ns) / 1_000_000))
        observer = self._llm_call_observer
        if observer is None or response.finish_reason in {"error", "cancelled"} or (response.usage is not None and response.usage.total_tokens > 0):
            return self._observe_llm_call(response, kwargs, started_at_ms=started_at_ms, started_at_ns=started_at_ns, stream=stream)
        finished_at_ns = time.monotonic_ns()
        async def observe() -> LLMResponse:
            async with self._usage_estimation_slots:
                usage = await asyncio.to_thread(self._usage_for_call, response, kwargs)
            return self._record_llm_call(response, kwargs, observer=observer, usage=usage,
                started_at_ms=started_at_ms, started_at_ns=started_at_ns, finished_at_ns=finished_at_ns, stream=stream)
        return await shield_and_drain(observe())

    def _base_retry_kw(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None, model: str | None,
        max_tokens: object, temperature: object, reasoning_effort: object, tool_choice: str | dict[str, Any] | None,
        provider_context: ProviderCallContext | None) -> dict[str, Any]:
        kw: dict[str, Any] = dict(messages=messages, tools=tools, model=model,
            max_tokens=self.generation.max_tokens if max_tokens is self._SENTINEL or max_tokens is None else max_tokens,
            temperature=self.generation.temperature if temperature is self._SENTINEL or temperature is None else temperature,
            reasoning_effort=self.generation.reasoning_effort if reasoning_effort is self._SENTINEL else reasoning_effort,
            tool_choice=tool_choice)
        if provider_context is not None:
            kw["provider_context"] = provider_context
        return kw

    async def chat_stream_with_retry(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None,
        model: str | None = None, max_tokens: object = _SENTINEL, temperature: object = _SENTINEL,
        reasoning_effort: object = _SENTINEL, tool_choice: str | dict[str, Any] | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None, on_thinking_delta: Callable[[str],
        Awaitable[None]] | None = None, on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_stream_recover: Callable[[], Awaitable[None]] | None = None, retry_mode: str | RetryBudget = "standard",
        on_retry_wait: RetryEventCallback | None = None, provider_context: ProviderCallContext | None = None,
        on_retry_exhausted: RetryEventCallback | None = None,
        on_retry_status: RetryStatusCallback | None = None) -> LLMResponse:
        has_streamed_content = False
        async def _tracking_delta(text: str) -> None:
            nonlocal has_streamed_content
            if text:
                has_streamed_content = True
            if on_content_delta:
                await on_content_delta(text)
        async def _recover_stream() -> None:
            nonlocal has_streamed_content
            if on_stream_recover:
                await on_stream_recover()
            has_streamed_content = False
        kw = self._base_retry_kw(messages, tools, model, max_tokens, temperature, reasoning_effort, tool_choice, provider_context)
        kw.update(on_content_delta=_tracking_delta if on_content_delta is not None else None,
            on_thinking_delta=on_thinking_delta, on_tool_call_delta=on_tool_call_delta)
        if on_stream_recover and getattr(self, "supports_stream_recover_callback", False):
            kw["on_stream_recover"] = _recover_stream
        on_retry_wait, on_retry_exhausted, on_retry_status = await self._retry_notifications(provider_context, on_retry_wait, on_retry_exhausted, on_retry_status)
        return await self._run_chat_with_retry(kw, stream=True, retry_mode=retry_mode,
            on_retry_wait=on_retry_wait, on_retry_exhausted=on_retry_exhausted, on_retry_status=on_retry_status,
            should_retry_guard=lambda: not has_streamed_content, on_stream_recover=_recover_stream if on_stream_recover else None)

    async def chat_with_retry(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None,
        model: str | None = None, max_tokens: object = _SENTINEL, temperature: object = _SENTINEL,
        reasoning_effort: object = _SENTINEL, tool_choice: str | dict[str, Any] | None = None,
        retry_mode: str = "standard", on_retry_wait: RetryEventCallback | None = None,
        provider_context: ProviderCallContext | None = None, on_retry_exhausted: RetryEventCallback | None = None,
        on_retry_status: RetryStatusCallback | None = None) -> LLMResponse:
        kw = self._base_retry_kw(messages, tools, model, max_tokens, temperature, reasoning_effort, tool_choice, provider_context)
        on_retry_wait, on_retry_exhausted, on_retry_status = await self._retry_notifications(provider_context, on_retry_wait, on_retry_exhausted, on_retry_status)
        return await self._run_chat_with_retry(kw, stream=False, retry_mode=retry_mode,
            on_retry_wait=on_retry_wait, on_retry_exhausted=on_retry_exhausted, on_retry_status=on_retry_status)

    @staticmethod
    async def _retry_notifications(context: ProviderCallContext | None, on_wait: RetryEventCallback | None,
        on_exhausted: RetryEventCallback | None, on_status: RetryStatusCallback | None,
        ) -> tuple[RetryEventCallback | None, RetryEventCallback | None, RetryStatusCallback | None]:
        if on_wait is None and context is not None and context.events.publish is not None:
            async def publish(content: str) -> None: await context.events.emit(RetryWaitEvent(content))
            on_wait = publish
        if on_status is None and context is not None and context.events.accepts(RetryStatusEvent):
            on_status = context.events.emit
            await on_status(RetryStatusEvent("cleared", 1, None, "unknown"))
        return on_wait, on_exhausted or on_wait, on_status

    async def _run_chat_with_retry(self, kw: dict[str, Any], *, stream: bool, retry_mode: str | RetryBudget,
        on_retry_wait: RetryEventCallback | None, on_retry_exhausted: RetryEventCallback | None,
        on_retry_status: RetryStatusCallback | None, should_retry_guard: Callable[[], bool] | None = None,
        on_stream_recover: Callable[[], Awaitable[None]] | None = None) -> LLMResponse:
        if not self.supports_images:
            kw = {**kw, "messages": replace_replayed_images(kw["messages"])}
        if error := self._image_input_error(kw["messages"], kw.get("provider_context")):
            return error
        async def attributed_call(**kwargs: Any) -> LLMResponse:
            context = kwargs.get("provider_context")
            if not isinstance(context, ProviderCallContext) or context.response_preset is None or not context.events.accepts(ResponseSourceEvent):
                return await self._observed_chat_attempt(kwargs, stream=stream)
            source = ResponseSource(provider=self.provider_name, model=kwargs.get("model") or self.get_default_model(),
                preset=context.response_preset, fallback=context.response_is_fallback) if context.response_preset else None
            await context.events.emit(ResponseSourceEvent(None))
            delta_callback = kwargs.get("on_content_delta")
            source_sent = False
            async def attributed_delta(text: str) -> None:
                nonlocal source_sent
                if text and not source_sent:
                    await context.events.emit(ResponseSourceEvent(source))
                    source_sent = True
                if delta_callback is not None:
                    await delta_callback(text)
            if delta_callback is not None:
                kwargs["on_content_delta"] = attributed_delta
            response = await self._observed_chat_attempt(kwargs, stream=stream)
            await context.events.emit(ResponseSourceEvent(source if response.finish_reason != "error" and response.content else None,
                content=response.content if response.finish_reason != "error" else None))
            return response
        context = kw.get("provider_context")
        events = context.events if isinstance(context, ProviderCallContext) else NO_EVENTS
        async with provider_compaction_scope(events, context.compaction if isinstance(context, ProviderCallContext) else None) as compaction:
            if isinstance(context, ProviderCallContext):
                kw["provider_context"] = replace(context, compaction=compaction)
            response = await self._run_with_retry(attributed_call, kw, retry_mode=retry_mode,
                on_retry_wait=on_retry_wait, on_retry_exhausted=on_retry_exhausted, on_retry_status=on_retry_status,
                should_retry_guard=should_retry_guard, on_stream_recover=on_stream_recover)
        return (replace(response, error_kind="image_request_rejected")
            if response.finish_reason == "error" and response.error_status_code == 400 and self.public_error_kind(response) == "unknown" and self._request_contains_images(kw["messages"], context)
            else response)

    @classmethod
    def _extract_retry_after(cls, content: str | None) -> float | None:
        text = (content or "").lower()
        patterns = (r"retry after\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds|s|sec|secs|seconds|m|min|minutes)?",
            r"try again in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds|s|sec|secs|seconds|m|min|minutes)",
            r"wait\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds|s|sec|secs|seconds|m|min|minutes)\s*before retry",
            r"retry[_-]?after[\"'\s:=]+(\d+(?:\.\d+)?)")
        for idx, pattern in enumerate(patterns):
            if idx == 1 and (cm := re.search(r"try again in\s+((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)(?![a-z])", text)):
                units = {"ms": 0.001, "s": 1.0, "m": 60.0, "h": 3600.0}
                return max(0.1, sum(float(v) * units[u] for v, u in re.findall(r"(\d+(?:\.\d+)?)(ms|h|m|s)", cm.group(1))))
            if match := re.search(pattern, text):
                return cls._to_retry_seconds(float(match.group(1)), match.group(2) if idx < 3 else "s")
        return None

    @classmethod
    def _to_retry_seconds(cls, value: float, unit: str | None = None) -> float:
        u = (unit or "s").lower()
        return max(0.1, value / 1000.0 if u in {"ms", "milliseconds"} else value * 60.0 if u in {"m", "min", "minutes"} else value)

    @classmethod
    def _extract_retry_after_from_headers(cls, headers: Any) -> float | None:
        if not headers:
            return None
        def _header_value(name: str) -> Any:
            if hasattr(headers, "get") and (val := headers.get(name) or headers.get(name.title())) is not None:
                return val
            if isinstance(headers, dict):
                return next((v for k, v in cast(dict[object, Any], headers).items() if isinstance(k, str) and k.lower() == name.lower()), None)
            return None
        with suppress(TypeError, ValueError):
            if (retry_ms := _header_value("retry-after-ms")) is not None and (val := float(retry_ms) / 1000.0) > 0:
                return val
        if (retry_after := _header_value("retry-after")) is None or not (text := str(retry_after).strip()):
            return None
        if re.fullmatch(r"\d+(?:\.\d+)?", text):
            return cls._to_retry_seconds(float(text), "s")
        try:
            retry_at = parsedate_to_datetime(text)
        except Exception:
            return None
        if retry_at.tzinfo is None:
            retry_at = retry_at.replace(tzinfo=timezone.utc)
        return max(0.1, (retry_at - datetime.now(retry_at.tzinfo)).total_seconds())

    async def _sleep_with_heartbeat(self, delay: float, *, attempt: int, persistent: bool, error_kind: str,
        max_attempts: int | None, on_retry_wait: RetryEventCallback | None = None,
        on_retry_status: RetryStatusCallback | None = None) -> None:
        remaining = max(0.0, delay)
        next_retry_at = time.time() + remaining
        while remaining > 0:
            if on_retry_wait:
                await on_retry_wait(f"Model request failed, {'persistent retry' if persistent else 'retry'} in {max(1, int(round(remaining)))}s (attempt {attempt}).")
            if on_retry_status:
                await on_retry_status(RetryStatusEvent(state="waiting", attempt=attempt, max_attempts=max_attempts, error_kind=error_kind, next_retry_at=next_retry_at))
            chunk = min(remaining, self._RETRY_HEARTBEAT_CHUNK)
            await asyncio.sleep(chunk)
            remaining -= chunk

    @classmethod
    def public_error_kind(cls, response: LLMResponse) -> str:
        if response.error_kind == "unsupported_image":
            return "unsupported_image"
        if response.primary_error_kind is not None:
            return response.primary_error_kind
        if cls.is_arrearage_response(response):
            return "billing"
        kind = (response.error_kind or "").strip().lower()
        if kind in {"authentication", "oauth_auth_required"} or response.error_status_code == 401:
            return "authentication"
        if kind in {"connection", "timeout", "image_request_rejected"}:
            return kind
        if response.error_status_code == 429:
            return "rate_limit"
        if response.error_status_code is not None and response.error_status_code >= 500:
            return "server"
        overflow = ("context_window_exceeded", "context_length_exceeded")
        if any(cls._normalize_error_token(t) in overflow for t in (response.error_kind, response.error_code, response.error_type)):
            return "context_window_exceeded"
        if response.finish_reason == "error" and response.error_status_code in (None, 400, 422):
            detail = (response.content or "").lower()
            if any(m in detail for m in (*overflow, "maximum context length", "prompt is too long")):
                return "context_window_exceeded"
        return "server" if response.error_status_code is None and kind in {"overloaded", "server_error"} else "unknown"

    async def _run_with_retry(self, call: Callable[..., Awaitable[LLMResponse]], kw: dict[str, Any], *,
        retry_mode: str | RetryBudget, on_retry_wait: RetryEventCallback | None,
        on_retry_exhausted: RetryEventCallback | None, on_retry_status: RetryStatusCallback | None,
        should_retry_guard: Callable[[], bool] | None = None,
        on_stream_recover: Callable[[], Awaitable[None]] | None = None) -> LLMResponse:
        attempt = 1
        delays = self._CHAT_RETRY_DELAYS[:retry_mode.remaining] if isinstance(retry_mode, RetryBudget) else self._CHAT_RETRY_DELAYS
        persistent = retry_mode == "persistent"
        max_attempts = None if persistent else len(delays) + 1
        last_error_key: str | None = None
        identical_error_count = 0
        def _has_retry_budget(repeats: int) -> bool:
            return repeats < self._PERSISTENT_IDENTICAL_ERROR_LIMIT if max_attempts is None else attempt < max_attempts and (not isinstance(retry_mode, RetryBudget) or retry_mode.remaining > 0)
        async def _finish_retry_status(state: Literal["recovered", "cleared", "exhausted"], result: LLMResponse) -> None:
            if on_retry_status and (attempt > 1 or state == "exhausted"):
                await on_retry_status(RetryStatusEvent(state=state, attempt=attempt, max_attempts=max_attempts, error_kind=self.public_error_kind(result)))
        context = kw.get("provider_context")
        while True:
            if isinstance(context, ProviderCallContext) and context.conversation_state is not None:
                kw["provider_context"] = replace(context, retry_available=_has_retry_budget(identical_error_count + 1))
            response = await call(**kw)
            if response.finish_reason != "error":
                if attempt > 1:
                    await _finish_retry_status("recovered", response)
                return response
            if should_retry_guard is not None and not should_retry_guard():
                if (response.error_kind or "").lower() == "timeout":
                    if on_stream_recover:
                        logger.warning("LLM stream stalled after content was emitted; starting a new stream segment and retrying")
                        await on_stream_recover()
                    else:
                        logger.warning("LLM stream stalled after content was emitted; suppressing delta callbacks and retrying")
                        kw.update(on_content_delta=None, on_thinking_delta=None, on_tool_call_delta=None)
                        should_retry_guard = None
                else:
                    logger.warning("LLM stream failed after content was emitted; skipping retry")
                    await _finish_retry_status("cleared", response)
                    return response
            error_key = (response.content or "").strip().lower() or None
            if error_key and error_key == last_error_key:
                identical_error_count += 1
            else:
                last_error_key, identical_error_count = error_key, (1 if error_key else 0)
            if not self.is_transient_response(response):
                await _finish_retry_status("cleared", response)
                return response
            if not _has_retry_budget(identical_error_count):
                break
            if isinstance(retry_mode, RetryBudget):
                retry_mode.take()
            retry_after = (response.error_retry_after_s if response.error_retry_after_s is not None and response.error_retry_after_s > 0
                else response.retry_after if response.retry_after is not None and response.retry_after > 0
                else self._extract_retry_after(response.content))
            base_delay = delays[min(attempt - 1, len(delays) - 1)]
            delay = retry_after + RETRY_AFTER_BUFFER if retry_after else random.uniform(base_delay / 2, base_delay)
            if persistent:
                delay = min(delay, self._PERSISTENT_MAX_DELAY)
            logger.warning("LLM transient error (attempt {}{}), retrying in {}s: {}", attempt,
                "+" if persistent and attempt > len(delays) else f"/{len(delays)}", int(round(delay)), (response.content or "")[:120].lower())
            await self._sleep_with_heartbeat(delay, attempt=attempt, persistent=persistent,
                error_kind=self.public_error_kind(response), max_attempts=max_attempts,
                on_retry_wait=on_retry_wait, on_retry_status=on_retry_status)
            attempt += 1
        if persistent:
            logger.warning("Stopping persistent retry after {} identical transient errors: {}", identical_error_count, (response.content or "")[:120].lower())
            exhausted_message = f"Persistent retry stopped after {identical_error_count} identical errors."
        else:
            logger.warning("LLM request failed after {} attempts, giving up: {}", attempt, (response.content or "")[:120].lower())
            exhausted_message = f"Model request failed after {attempt} attempts, giving up."
        if on_retry_exhausted:
            await on_retry_exhausted(exhausted_message)
        await _finish_retry_status("exhausted", response)
        return response

    async def aclose(self) -> None: pass

    @abstractmethod
    def get_default_model(self) -> str: pass
