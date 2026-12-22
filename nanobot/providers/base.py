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
from nanobot.utils.helpers import media_placeholder, sanitize_surrogates_deep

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


def resolve_stream_idle_timeout_s(
    *,
    env_value: str | None = None,
    default: float = DEFAULT_STREAM_IDLE_TIMEOUT_S,
    maximum: float = MAX_STREAM_IDLE_TIMEOUT_S,
) -> float:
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
    if value > maximum:
        logger.warning("Clamping {}={!r} to {}", STREAM_IDLE_TIMEOUT_ENV, raw, maximum)
        return maximum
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
        runtime_name = cast(object, self.name)
        return isinstance(runtime_name, str) and bool(runtime_name)

    def to_openai_tool_call(self) -> dict[str, Any]:
        arguments = (
            self.arguments
            if isinstance(self.arguments, str)
            else json.dumps(self.arguments, ensure_ascii=False)
        )
        tool_call: dict[str, Any] = {
            "id": self.id,
            "type": "function",
            "function": {
                "name": self.name,
                "arguments": arguments,
            },
        }
        if self.extra_content:
            tool_call["extra_content"] = self.extra_content
        if self.provider_specific_fields:
            tool_call["provider_specific_fields"] = self.provider_specific_fields
        if self.function_provider_specific_fields:
            tool_call["function"]["provider_specific_fields"] = self.function_provider_specific_fields
        return tool_call


def parse_tool_arguments(arguments: Any) -> Any:
    if arguments is None:
        return {}
    if not isinstance(arguments, str):
        return arguments

    stripped = arguments.strip()
    if not stripped:
        return {}

    try:
        parsed = json.loads(stripped)
    except Exception:
        return arguments
    return arguments if parsed is None else parsed


def tool_arguments_object_for_replay(arguments: Any) -> dict[str, Any]:
    if arguments is None:
        return {}
    if isinstance(arguments, dict):
        return cast(dict[str, Any], arguments)
    if not isinstance(arguments, str):
        return {}

    stripped = arguments.strip()
    if not stripped:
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


def _strip_media_content(
    messages: list[dict[str, Any]], *, responses: bool = False,
) -> list[dict[str, Any]] | None:
    """Downgrade native audio/video without changing images or the caller's transcript."""
    result: list[dict[str, Any]] = []
    found = False
    for message in messages:
        content = message.get("content")
        if message.get("role") == "user" and isinstance(content, list):
            blocks = list(cast(list[object], content))
            for index, value in enumerate(blocks):
                if not isinstance(value, dict):
                    continue
                block = cast(dict[str, Any], value)
                if block.get("type") == "video_url" or (
                    block.get("type") == "input_audio" and "input_audio" in block
                ):
                    placeholder = media_placeholder(block)
                    if responses:
                        placeholder["type"] = "input_text"
                    blocks[index] = placeholder
                    found = True
            message = {**message, "content": blocks}
        result.append(message)
    return result if found else None


@dataclass
class ProviderConversationState:
    kind: str
    provider: str
    model: str
    version: int
    payload: dict[str, Any] = field(default_factory=dict, repr=False)
    pending_messages: list[dict[str, Any]] = field(default_factory=list, repr=False)

    def with_pending_messages(
        self,
        messages: list[dict[str, Any]],
    ) -> ProviderConversationState:
        return ProviderConversationState(
            kind=self.kind,
            provider=self.provider,
            model=self.model,
            version=self.version,
            payload=self.payload,
            pending_messages=deepcopy(messages),
        )

    def to_private_record(self) -> dict[str, Any]:
        payload = deepcopy(self.payload)
        items = payload.get("items")
        if self.kind == "openai_responses" and isinstance(items, list):
            stripped = _strip_media_content(cast(list[dict[str, Any]], items), responses=True)
            if stripped is not None:
                payload["items"] = stripped
        return {
            "kind": self.kind,
            "provider": self.provider,
            "model": self.model,
            "version": self.version,
            "payload": payload,
            "pending_messages": deepcopy(_strip_media_content(self.pending_messages) or self.pending_messages),
        }

    @classmethod
    def from_private_record(
        cls,
        value: object,
    ) -> ProviderConversationState | None:
        if not isinstance(value, dict):
            return None
        data = cast(dict[str, Any], value)
        kind = data.get("kind")
        provider = data.get("provider")
        model = data.get("model")
        version = data.get("version")
        payload = data.get("payload")
        pending = data.get("pending_messages", [])
        if (
            not isinstance(kind, str)
            or not kind
            or not isinstance(provider, str)
            or not provider
            or not isinstance(model, str)
            or not model
            or isinstance(version, bool)
            or not isinstance(version, int)
            or not isinstance(payload, dict)
            or not isinstance(pending, list)
            or any(
                not isinstance(message, dict)
                for message in cast(list[object], pending)
            )
        ):
            return None
        return cls(
            kind=kind,
            provider=provider,
            model=model,
            version=version,
            payload=deepcopy(cast(dict[str, Any], payload)),
            pending_messages=deepcopy(cast(list[dict[str, Any]], pending)),
        )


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
    prepare_fallback: Callable[[LLMRuntime, list[dict[str, Any]]], Awaitable[CompactedRequest | None]] | None = field(
        default=None, repr=False, compare=False,
    )
    output_reserve: int | None = None
    compaction_input_budget: int | None = None
    compaction: ProviderCompactionEvents | None = field(default=None, repr=False, compare=False)
    on_native_compaction: Callable[[ProviderConversationState], Awaitable[None]] | None = field(
        default=None, repr=False, compare=False,
    )

    retry_available: bool = field(default=False, repr=False, compare=False)
    turn_clock: TurnClock | None = field(default=None, repr=False, compare=False)

    @property
    def accepted_compaction(self) -> NativeCompaction | None:
        initial = self.conversation_state
        accepted = self.compaction.accepted if self.compaction is not None else None
        if initial is None or accepted is None:
            return None
        current = accepted.state
        if (initial.kind, initial.provider, initial.model, initial.version) != (
            current.kind, current.provider, current.model, current.version,
        ):
            return None
        return accepted

    @property
    def current_conversation_state(self) -> ProviderConversationState | None:
        accepted = self.accepted_compaction
        return accepted.state if accepted is not None else self.conversation_state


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
    provider_compaction_state: ProviderConversationState | None = field(
        default=None,
        repr=False,
    )
    provider_compaction_scope: ProviderCompactionScope | None = field(
        default=None,
        repr=False,
    )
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
    def has_tool_calls(self) -> bool:
        return len(self.tool_calls) > 0

    @property
    def should_execute_tools(self) -> bool:
        if not self.has_tool_calls:
            return False
        # Gateways can attach tool calls even to refusal, content_filter or error responses (#3220).
        return self.finish_reason in ("tool_calls", "function_call", "stop")


SYNTHETIC_USER_CONTENT = "(conversation continued)"


class LLMProvider(ABC):
    _chat_accepts_provider_context = False
    _CHAT_RETRY_DELAYS = (1, 2, 4)
    _PERSISTENT_MAX_DELAY = 60
    _PERSISTENT_IDENTICAL_ERROR_LIMIT = 10
    _RETRY_HEARTBEAT_CHUNK = 30
    _TRANSIENT_ERROR_MARKERS = (
        "429",
        "rate limit",
        "500",
        "502",
        "503",
        "504",
        "overloaded",
        "timeout",
        "timed out",
        "connection",
        "server error",
        "server_error",
        "temporarily unavailable",
        "速率限制",
        "访问量过大",
    )
    _RETRYABLE_STATUS_CODES = frozenset({408, 409, 429})
    _TRANSIENT_ERROR_KINDS = frozenset({"timeout", "connection"})
    _NON_RETRYABLE_429_ERROR_TOKENS = frozenset({
        "insufficient_quota",
        "quota_exceeded",
        "quota_exhausted",
        "billing_hard_limit_reached",
        "insufficient_balance",
        "insufficient_credits",
        "credit_balance_too_low",
        "billing_not_active",
        "payment_required",
    })
    _NON_RETRYABLE_429_TEXT_MARKERS = (
        "insufficient_quota",
        "insufficient quota",
        "quota exceeded",
        "quota exhausted",
        "billing hard limit",
        "billing_hard_limit_reached",
        "billing not active",
        "insufficient balance",
        "insufficient_balance",
        "insufficient credits",
        "insufficient_credits",
        "credit balance too low",
        "payment required",
        "out of credits",
        "out of quota",
        "exceeded your current quota",
    )

    _SENTINEL = object()

    def __init__(
        self,
        api_key: str | None = None,
        api_base: str | None = None,
        *,
        provider_name: str,
    ):
        runtime_provider_name = cast(object, provider_name)
        if not isinstance(runtime_provider_name, str) or not runtime_provider_name.strip():
            raise ValueError("provider_name must be a non-empty configured identity")
        self.api_key = api_key
        self.api_base = api_base
        self.provider_name = provider_name
        self.generation: GenerationSettings = GenerationSettings()
        self.supports_images = True
        self._llm_call_observer: LLMCallObserver | None = None
        self._usage_estimation_slots = asyncio.Semaphore(2)

    def set_llm_call_observer(self, observer: LLMCallObserver | None) -> None:
        self._llm_call_observer = observer

    def _usage_for_call(
        self,
        response: LLMResponse,
        kwargs: dict[str, Any],
    ) -> LLMUsage | None:
        usage = response.usage
        if usage is None or usage.total_tokens == 0:
            if response.finish_reason in {"error", "cancelled"}:
                return None
            messages = kwargs.get("messages")
            if not isinstance(messages, list):
                return usage
            tools_value = kwargs.get("tools")
            tools = cast(list[dict[str, Any]], tools_value) if isinstance(tools_value, list) else None
            model_value = kwargs.get("model")
            model = model_value if isinstance(model_value, str) else self.get_default_model()
            try:
                from nanobot.utils.helpers import (
                    build_assistant_message,
                    estimate_message_tokens,
                    estimate_prompt_tokens_chain,
                )

                input_tokens, _ = estimate_prompt_tokens_chain(
                    self,
                    model,
                    cast(list[dict[str, Any]], messages),
                    tools,
                )
                assistant_message = build_assistant_message(
                    response.content or "",
                    tool_calls=[call.to_openai_tool_call() for call in response.tool_calls],
                    reasoning_content=response.reasoning_content,
                    thinking_blocks=response.thinking_blocks,
                )
                usage = LLMUsage.estimated(
                    input_tokens=max(0, input_tokens),
                    output_tokens=max(0, estimate_message_tokens(assistant_message)),
                )
            except Exception:
                logger.exception("failed to estimate usage for {}", self.provider_name)
                return usage
        return usage.with_timing(
            generation_ms=response.generation_ms,
            ttft_ms=response.ttft_ms,
        )

    def _observe_llm_call(
        self,
        response: LLMResponse,
        kwargs: dict[str, Any],
        *,
        started_at_ms: int,
        started_at_ns: int,
        stream: bool,
    ) -> LLMResponse:
        observer = self._llm_call_observer
        if observer is None:
            return response
        finished_at_ns = time.monotonic_ns()
        usage = self._usage_for_call(response, kwargs)
        return self._record_llm_call(
            response, kwargs, observer=observer, usage=usage,
            started_at_ms=started_at_ms, started_at_ns=started_at_ns,
            finished_at_ns=finished_at_ns, stream=stream,
        )

    async def _observe_llm_call_async(
        self,
        response: LLMResponse,
        kwargs: dict[str, Any],
        *,
        started_at_ms: int,
        started_at_ns: int,
        stream: bool,
    ) -> LLMResponse:
        observer = self._llm_call_observer
        if (
            observer is None
            or response.finish_reason in {"error", "cancelled"}
            or (response.usage is not None and response.usage.total_tokens > 0)
        ):
            return self._observe_llm_call(
                response, kwargs, started_at_ms=started_at_ms,
                started_at_ns=started_at_ns, stream=stream,
            )
        finished_at_ns = time.monotonic_ns()

        async def observe() -> LLMResponse:
            async with self._usage_estimation_slots:
                usage = await asyncio.to_thread(self._usage_for_call, response, kwargs)
            return self._record_llm_call(
                response, kwargs, observer=observer, usage=usage,
                started_at_ms=started_at_ms, started_at_ns=started_at_ns,
                finished_at_ns=finished_at_ns, stream=stream,
            )

        return await shield_and_drain(observe())

    def _record_llm_call(
        self,
        response: LLMResponse,
        kwargs: dict[str, Any],
        *,
        observer: LLMCallObserver,
        usage: LLMUsage | None,
        started_at_ms: int,
        started_at_ns: int,
        finished_at_ns: int,
        stream: bool,
    ) -> LLMResponse:
        if usage is not None:
            response.usage = usage
        model_value = kwargs.get("model")
        model = model_value if isinstance(model_value, str) and model_value else self.get_default_model()
        try:
            from nanobot.llm_usage.context import current_llm_usage_source
            from nanobot.llm_usage.models import LLMCallRecord

            observer(LLMCallRecord(
                started_at_ms=started_at_ms,
                duration_ms=max(0, (finished_at_ns - started_at_ns) // 1_000_000),
                provider=self.provider_name,
                model=model,
                source=current_llm_usage_source(),
                stream=stream,
                finish_reason=response.finish_reason,
                usage=usage,
                error_status_code=response.error_status_code,
                error_kind=response.error_kind,
            ))
        except Exception:
            logger.exception("LLM call observer failed for {}", self.provider_name)
        return response

    def can_resume_conversation_state(
        self,
        state: ProviderConversationState,
        model: str | None = None,
    ) -> bool:
        return False

    def supports_native_compaction(self, model: str | None = None) -> bool:
        return False

    def supports_pre_request_compaction(self, model: str | None = None) -> bool:
        return False

    @staticmethod
    def _sanitize_empty_content(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for raw_msg in messages:
            msg = {key: value for key, value in raw_msg.items() if key != "_meta"}
            content = msg.get("content")

            if isinstance(content, str) and not content:
                clean = dict(msg)
                clean["content"] = None if (msg.get("role") == "assistant" and msg.get("tool_calls")) else "(empty)"
                result.append(clean)
                continue

            if isinstance(content, list):
                new_items: list[Any] = []
                changed = False
                for raw_item in cast(list[object], content):
                    item = cast(dict[str, Any], raw_item) if isinstance(raw_item, dict) else None
                    if (
                        item is not None
                        and item.get("type") in ("text", "input_text", "output_text")
                        and not item.get("text")
                    ):
                        changed = True
                        continue
                    if item is not None and "_meta" in item:
                        new_items.append({k: v for k, v in item.items() if k != "_meta"})
                        changed = True
                    else:
                        new_items.append(raw_item)
                if changed:
                    clean = dict(msg)
                    if new_items:
                        clean["content"] = new_items
                    elif msg.get("role") == "assistant" and msg.get("tool_calls"):
                        clean["content"] = None
                    else:
                        clean["content"] = "(empty)"
                    result.append(clean)
                    continue

            if isinstance(content, dict):
                clean = dict(msg)
                clean["content"] = [content]
                result.append(clean)
                continue

            result.append(msg)
        sanitized = sanitize_surrogates_deep(result)
        return cast(list[dict[str, Any]], sanitized) if isinstance(sanitized, list) else result

    @staticmethod
    def _tool_name(tool: dict[str, Any]) -> str:
        name = tool.get("name")
        if isinstance(name, str):
            return name
        fn = tool.get("function")
        fn_object = cast(dict[str, Any], fn) if isinstance(fn, dict) else None
        if fn_object is not None:
            fname = fn_object.get("name")
            if isinstance(fname, str):
                return fname
        return ""

    @classmethod
    def _tool_cache_marker_indices(cls, tools: list[dict[str, Any]]) -> list[int]:
        if not tools:
            return []

        tail_idx = len(tools) - 1
        last_builtin_idx: int | None = None
        for i in range(tail_idx, -1, -1):
            if not cls._tool_name(tools[i]).startswith("mcp_"):
                last_builtin_idx = i
                break

        ordered_unique: list[int] = []
        for idx in (last_builtin_idx, tail_idx):
            if idx is not None and idx not in ordered_unique:
                ordered_unique.append(idx)
        return ordered_unique

    @staticmethod
    def _sanitize_request_messages(
        messages: list[dict[str, Any]],
        allowed_keys: frozenset[str],
    ) -> list[dict[str, Any]]:
        sanitized: list[dict[str, Any]] = []
        for msg in messages:
            clean = {k: v for k, v in msg.items() if k in allowed_keys}
            if clean.get("role") == "assistant" and "content" not in clean:
                clean["content"] = None
            sanitized.append(clean)
        return sanitized

    @abstractmethod
    async def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        tool_choice: str | dict[str, Any] | None = None,
    ) -> LLMResponse:
        pass

    @staticmethod
    def _error_response_from_exception(exc: Exception) -> LLMResponse:
        error_names = tuple(cls.__name__.lower() for cls in type(exc).__mro__)
        error_kind: str | None = None
        error_should_retry: bool | None = None
        if any("timeout" in name for name in error_names):
            error_kind = "timeout"
            error_should_retry = True
        elif any(
            token in name
            for name in error_names
            for token in ("connect", "connection", "network", "protocol", "transport")
        ):
            error_kind = "connection"
            error_should_retry = True
        elif any(
            "ratelimit" in name or "throttl" in name
            for name in error_names
        ):
            error_kind = "rate_limit"
            error_should_retry = True
        elif any(
            "server" in name or "internal" in name
            for name in error_names
        ):
            error_kind = "server_error"
            error_should_retry = True
        elif any(
            token in name
            for name in error_names
            for token in ("auth", "credential", "permissiondenied", "unauthor")
        ):
            error_kind = "authentication"

        response = getattr(exc, "response", None)
        raw_status = getattr(exc, "status_code", None)
        if raw_status is None and response is not None:
            raw_status = getattr(response, "status_code", None)
        try:
            error_status_code = int(raw_status) if raw_status is not None else None
        except (TypeError, ValueError):
            error_status_code = None

        raw_error_type = getattr(exc, "error_type", None)
        raw_error_code = getattr(exc, "error_code", None)
        detail = str(exc).strip() or type(exc).__name__
        return LLMResponse(
            content=f"Error calling LLM: {detail}",
            finish_reason="error",
            error_status_code=error_status_code,
            error_kind=error_kind,
            error_type=str(raw_error_type) if raw_error_type is not None else None,
            error_code=str(raw_error_code) if raw_error_code is not None else None,
            error_should_retry=error_should_retry,
        )

    @classmethod
    def _is_transient_error(cls, content: str | None) -> bool:
        err = (content or "").lower()
        return any(marker in err for marker in cls._TRANSIENT_ERROR_MARKERS)

    @classmethod
    def is_transient_response(cls, response: LLMResponse) -> bool:
        if response.error_should_retry is not None:
            return bool(response.error_should_retry)

        if response.error_status_code is not None:
            status = int(response.error_status_code)
            if status == 429:
                return not cls.is_arrearage_response(response)
            if status in cls._RETRYABLE_STATUS_CODES or status >= 500:
                return True

        kind = (response.error_kind or "").strip().lower()
        if kind in cls._TRANSIENT_ERROR_KINDS:
            return True

        return cls._is_transient_error(response.content)

    @classmethod
    def is_arrearage_response(cls, response: LLMResponse) -> bool:
        if response.error_status_code is not None and int(response.error_status_code) == 402:
            return True

        type_token = cls._normalize_error_token(response.error_type)
        code_token = cls._normalize_error_token(response.error_code)
        if any(
            token in cls._NON_RETRYABLE_429_ERROR_TOKENS
            for token in (type_token, code_token)
            if token is not None
        ):
            return True

        content = (response.content or "").lower()
        return any(marker in content for marker in cls._NON_RETRYABLE_429_TEXT_MARKERS)

    @staticmethod
    def _normalize_error_token(value: Any) -> str | None:
        if value is None:
            return None
        token = str(value).strip().lower()
        return token or None

    @classmethod
    def _extract_error_type_code(cls, payload: Any) -> tuple[str | None, str | None]:
        data: dict[str, Any] | None = None
        if isinstance(payload, dict):
            data = cast(dict[str, Any], payload)
        elif isinstance(payload, str):
            text = payload.strip()
            if text:
                try:
                    parsed = json.loads(text)
                except Exception:
                    parsed = None
                if isinstance(parsed, dict):
                    data = cast(dict[str, Any], parsed)
        if data is None:
            return None, None

        error_obj = data.get("error")
        type_value = data.get("type")
        code_value = data.get("code")
        error_object = cast(dict[str, Any], error_obj) if isinstance(error_obj, dict) else None
        if error_object is not None:
            type_value = error_object.get("type") or type_value
            code_value = error_object.get("code") or code_value

        return cls._normalize_error_token(type_value), cls._normalize_error_token(code_value)

    @staticmethod
    def _sdk_error_payload(error: Exception) -> Any:
        response = getattr(error, "response", None)
        payload = getattr(error, "body", None) or getattr(error, "doc", None) or getattr(response, "text", None)
        if payload is None and callable(read_json := getattr(response, "json", None)):
            try:
                return read_json()
            except Exception:
                return None
        return payload

    @classmethod
    def _sdk_error_response(
        cls, error: Exception, message: str, payload: Any, *, header_delay_only: bool = False,
    ) -> LLMResponse:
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
        return LLMResponse(
            content=message,
            finish_reason="error",
            retry_after=delay,
            error_status_code=int(status) if status is not None else None,
            error_kind=next((token for token in ("timeout", "connection") if token in kind), None),
            error_type=error_type,
            error_code=error_code,
            error_retry_after_s=header_delay if header_delay_only else delay,
            error_should_retry=should_retry,
        )

    @classmethod
    def retryable_http_status(
        cls, status: int, error_type: str | None, error_code: str | None, content: str | None,
    ) -> bool:
        if status == 429:
            return not cls.is_arrearage_response(LLMResponse(
                content=content, finish_reason="error", error_status_code=status,
                error_type=error_type, error_code=error_code,
            ))
        return status in cls._RETRYABLE_STATUS_CODES or status >= 500

    @staticmethod
    def _content_as_blocks(content: Any) -> list[dict[str, Any]]:
        if isinstance(content, list):
            return [
                dict(cast(dict[str, Any], item))
                if isinstance(item, dict)
                else {"type": "text", "text": str(item)}
                for item in cast(list[object], content)
            ]
        if content is None:
            return []
        return [{"type": "text", "text": str(content)}]

    @staticmethod
    def _enforce_role_alternation(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if not messages:
            return messages

        merged: list[dict[str, Any]] = []
        for msg in messages:
            role = msg.get("role")
            if (
                merged
                and role != "system"
                and role not in ("tool",)
                and merged[-1].get("role") == role
                and role in ("user", "assistant")
            ):
                prev = merged[-1]
                if role == "assistant":
                    prev_has_tools = bool(prev.get("tool_calls"))
                    curr_has_tools = bool(msg.get("tool_calls"))
                    if curr_has_tools:
                        merged[-1] = dict(msg)
                        continue
                    if prev_has_tools:
                        continue
                prev_content = prev.get("content") or ""
                curr_content = msg.get("content") or ""
                if isinstance(prev_content, str) and isinstance(curr_content, str):
                    prev["content"] = "\n\n".join(filter(None, (prev_content, curr_content)))
                elif role == "user":
                    combined = dict(msg)
                    combined["content"] = [
                        *LLMProvider._content_as_blocks(prev_content),
                        *LLMProvider._content_as_blocks(curr_content),
                    ]
                    merged[-1] = combined
                else:
                    merged[-1] = dict(msg)
            else:
                merged.append(dict(msg))

        last_popped = None
        while merged and merged[-1].get("role") == "assistant":
            last_popped = merged.pop()

        if (
            merged
            and last_popped is not None
            and not any(m.get("role") in ("user", "tool") for m in merged)
        ):
            recovered = dict(last_popped)
            recovered["role"] = "user"
            merged.append(recovered)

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
            mapping = cast(dict[str, object], value)
            if mapping.get("type") in {"image_url", "input_image"}:
                return True
            return any(LLMProvider._contains_image_content(item) for item in mapping.values())
        if isinstance(value, list):
            return any(
                LLMProvider._contains_image_content(item)
                for item in cast(list[object], value)
            )
        return False

    @staticmethod
    def _request_contains_images(messages: list[dict[str, Any]], context: ProviderCallContext | None = None) -> bool:
        state = context.current_conversation_state if context is not None else None
        return LLMProvider._contains_image_content([
            messages, state.payload if state else None, state.pending_messages if state else None,
        ])

    def _image_input_error(
        self, messages: list[dict[str, Any]], context: ProviderCallContext | None = None,
    ) -> LLMResponse | None:
        if self.supports_images or not self._request_contains_images(messages, context):
            return None
        return LLMResponse(
            content="This model preset does not support image input. Select an image-capable preset in model settings.",
            finish_reason="error", error_kind="unsupported_image", error_code="unsupported_image",
            error_should_retry=False,
        )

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
    ) -> LLMResponse:
        _ = on_thinking_delta, on_tool_call_delta
        response = await asyncio.wait_for(
            self.chat(
                messages=messages,
                tools=tools,
                model=model,
                max_tokens=max_tokens,
                temperature=temperature,
                reasoning_effort=reasoning_effort,
                tool_choice=tool_choice,
            ),
            timeout=resolve_stream_idle_timeout_s(),
        )
        if on_content_delta and response.content and response.finish_reason != "error":
            await on_content_delta(response.content)
        return response

    async def chat_with_context(
        self,
        *,
        provider_context: ProviderCallContext,
        **kwargs: Any,
    ) -> LLMResponse:
        if self._chat_accepts_provider_context:
            kwargs["provider_context"] = provider_context
        return await self.chat(**kwargs)

    async def chat_stream_with_context(
        self,
        *,
        provider_context: ProviderCallContext,
        **kwargs: Any,
    ) -> LLMResponse:
        if self._chat_accepts_provider_context:
            kwargs["provider_context"] = provider_context
        return await self.chat_stream(**kwargs)

    async def _observed_chat_attempt(self, kwargs: dict[str, Any], *, stream: bool) -> LLMResponse:
        started_at_ms = time.time_ns() // 1_000_000
        started_at_ns = time.monotonic_ns()
        first_output_at_ns: int | None = None

        def timed(callback: Callable[[str], Awaitable[None]]) -> Callable[[str], Awaitable[None]]:
            async def record(delta: str) -> None:
                nonlocal first_output_at_ns
                if delta and first_output_at_ns is None:
                    first_output_at_ns = time.monotonic_ns()
                await callback(delta)

            return record

        if stream and self._llm_call_observer is not None:
            for key in ("on_content_delta", "on_thinking_delta"):
                callback = kwargs.get(key)
                if callable(callback):
                    kwargs[key] = timed(cast(Callable[[str], Awaitable[None]], callback))

        def _attach_stream_timing(response: LLMResponse) -> LLMResponse:
            if first_output_at_ns is None:
                return response
            finished_at_ns = time.monotonic_ns()
            if response.ttft_ms is None:
                response.ttft_ms = max(0, round((first_output_at_ns - started_at_ns) / 1_000_000))
            if response.generation_ms is None:
                response.generation_ms = max(
                    1,
                    round((finished_at_ns - first_output_at_ns) / 1_000_000),
                )
            return response

        try:
            provider_context = kwargs.pop("provider_context", None)
            if isinstance(provider_context, ProviderCallContext):
                call_with_context = self.chat_stream_with_context if stream else self.chat_with_context
                response = await call_with_context(provider_context=provider_context, **kwargs)
            else:
                call = self.chat_stream if stream else self.chat
                response = await call(**kwargs)
        except asyncio.CancelledError:
            self._observe_llm_call(
                LLMResponse(
                    content=None,
                    finish_reason="cancelled",
                    error_kind="cancelled",
                ),
                kwargs,
                started_at_ms=started_at_ms,
                started_at_ns=started_at_ns,
                stream=stream,
            )
            raise
        except ProviderStateCommitError:
            raise
        except Exception as exc:
            response = self._error_response_from_exception(exc)
        return await self._observe_llm_call_async(
            _attach_stream_timing(response),
            kwargs,
            started_at_ms=started_at_ms,
            started_at_ns=started_at_ns,
            stream=stream,
        )

    async def chat_stream_with_retry(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: object = _SENTINEL,
        temperature: object = _SENTINEL,
        reasoning_effort: object = _SENTINEL,
        tool_choice: str | dict[str, Any] | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_stream_recover: Callable[[], Awaitable[None]] | None = None,
        retry_mode: str | RetryBudget = "standard",
        on_retry_wait: RetryEventCallback | None = None,
        provider_context: ProviderCallContext | None = None,
        on_retry_exhausted: RetryEventCallback | None = None,
        on_retry_status: RetryStatusCallback | None = None,
    ) -> LLMResponse:
        if max_tokens is self._SENTINEL or max_tokens is None:
            max_tokens = self.generation.max_tokens
        if temperature is self._SENTINEL or temperature is None:
            temperature = self.generation.temperature
        if reasoning_effort is self._SENTINEL:
            reasoning_effort = self.generation.reasoning_effort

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

        kw: dict[str, Any] = dict(
            messages=messages, tools=tools, model=model,
            max_tokens=max_tokens, temperature=temperature,
            reasoning_effort=reasoning_effort, tool_choice=tool_choice,
            on_content_delta=_tracking_delta if on_content_delta is not None else None,
            on_thinking_delta=on_thinking_delta,
            on_tool_call_delta=on_tool_call_delta,
        )
        if provider_context is not None:
            kw["provider_context"] = provider_context
        if on_stream_recover and getattr(self, "supports_stream_recover_callback", False):
            kw["on_stream_recover"] = _recover_stream
        on_retry_wait, on_retry_exhausted, on_retry_status = await self._retry_notifications(
            provider_context, on_retry_wait, on_retry_exhausted, on_retry_status,
        )
        return await self._run_chat_with_retry(
            kw,
            stream=True,
            retry_mode=retry_mode,
            on_retry_wait=on_retry_wait,
            on_retry_exhausted=on_retry_exhausted,
            on_retry_status=on_retry_status,
            should_retry_guard=lambda: not has_streamed_content,
            on_stream_recover=_recover_stream if on_stream_recover else None,
        )

    async def chat_with_retry(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: object = _SENTINEL,
        temperature: object = _SENTINEL,
        reasoning_effort: object = _SENTINEL,
        tool_choice: str | dict[str, Any] | None = None,
        retry_mode: str = "standard",
        on_retry_wait: RetryEventCallback | None = None,
        provider_context: ProviderCallContext | None = None,
        on_retry_exhausted: RetryEventCallback | None = None,
        on_retry_status: RetryStatusCallback | None = None,
    ) -> LLMResponse:
        if max_tokens is self._SENTINEL or max_tokens is None:
            max_tokens = self.generation.max_tokens
        if temperature is self._SENTINEL or temperature is None:
            temperature = self.generation.temperature
        if reasoning_effort is self._SENTINEL:
            reasoning_effort = self.generation.reasoning_effort

        kw: dict[str, Any] = dict(
            messages=messages, tools=tools, model=model,
            max_tokens=max_tokens, temperature=temperature,
            reasoning_effort=reasoning_effort, tool_choice=tool_choice,
        )
        if provider_context is not None:
            kw["provider_context"] = provider_context
        on_retry_wait, on_retry_exhausted, on_retry_status = await self._retry_notifications(
            provider_context, on_retry_wait, on_retry_exhausted, on_retry_status,
        )
        return await self._run_chat_with_retry(
            kw,
            stream=False,
            retry_mode=retry_mode,
            on_retry_wait=on_retry_wait,
            on_retry_exhausted=on_retry_exhausted,
            on_retry_status=on_retry_status,
        )

    @staticmethod
    async def _retry_notifications(
        context: ProviderCallContext | None,
        on_wait: RetryEventCallback | None,
        on_exhausted: RetryEventCallback | None,
        on_status: RetryStatusCallback | None,
    ) -> tuple[RetryEventCallback | None, RetryEventCallback | None, RetryStatusCallback | None]:
        if on_wait is None and context is not None and context.events.publish is not None:
            async def publish(content: str) -> None:
                await context.events.emit(RetryWaitEvent(content))

            on_wait = publish
        if on_status is None and context is not None and context.events.accepts(RetryStatusEvent):
            on_status = context.events.emit
            await on_status(RetryStatusEvent("cleared", 1, None, "unknown"))
        return on_wait, on_exhausted or on_wait, on_status

    async def _run_chat_with_retry(
        self,
        kw: dict[str, Any],
        *,
        stream: bool,
        retry_mode: str | RetryBudget,
        on_retry_wait: RetryEventCallback | None,
        on_retry_exhausted: RetryEventCallback | None,
        on_retry_status: RetryStatusCallback | None,
        should_retry_guard: Callable[[], bool] | None = None,
        on_stream_recover: Callable[[], Awaitable[None]] | None = None,
    ) -> LLMResponse:
        if not self.supports_images:
            kw = {**kw, "messages": replace_replayed_images(kw["messages"])}
        if error := self._image_input_error(kw["messages"], kw.get("provider_context")):
            return error

        async def attributed_call(**kwargs: Any) -> LLMResponse:
            context = kwargs.get("provider_context")
            if (
                not isinstance(context, ProviderCallContext)
                or context.response_preset is None
                or not context.events.accepts(ResponseSourceEvent)
            ):
                return await self._observed_chat_attempt(kwargs, stream=stream)
            source = (
                ResponseSource(
                    provider=self.provider_name,
                    model=kwargs.get("model") or self.get_default_model(),
                    preset=context.response_preset,
                    fallback=context.response_is_fallback,
                )
                if context.response_preset else None
            )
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
            await context.events.emit(ResponseSourceEvent(
                source if response.finish_reason != "error" and response.content else None,
                content=response.content if response.finish_reason != "error" else None,
            ))
            return response

        context = kw.get("provider_context")
        events = context.events if isinstance(context, ProviderCallContext) else NO_EVENTS
        async with provider_compaction_scope(
            events, context.compaction if isinstance(context, ProviderCallContext) else None,
        ) as compaction:
            if isinstance(context, ProviderCallContext):
                kw["provider_context"] = replace(context, compaction=compaction)
            response = await self._run_with_retry(
                attributed_call,
                kw,
                retry_mode=retry_mode,
                allow_media_retry=True,
                on_retry_wait=on_retry_wait,
                on_retry_exhausted=on_retry_exhausted,
                on_retry_status=on_retry_status,
                should_retry_guard=should_retry_guard,
                on_stream_recover=on_stream_recover,
            )
        if (
            response.finish_reason == "error"
            and response.error_status_code == 400
            and self.public_error_kind(response) == "unknown"
            and self._request_contains_images(kw["messages"], context)
        ):
            return replace(response, error_kind="image_request_rejected")
        return response

    @classmethod
    def _extract_retry_after(cls, content: str | None) -> float | None:
        text = (content or "").lower()
        patterns = (
            r"retry after\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds|s|sec|secs|seconds|m|min|minutes)?",
            r"try again in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds|s|sec|secs|seconds|m|min|minutes)",
            r"wait\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds|s|sec|secs|seconds|m|min|minutes)\s*before retry",
            r"retry[_-]?after[\"'\s:=]+(\d+(?:\.\d+)?)",
        )
        for idx, pattern in enumerate(patterns):
            if idx == 1 and (compound := cls._extract_compound_try_again_in(text)) is not None:
                return compound
            match = re.search(pattern, text)
            if not match:
                continue
            value = float(match.group(1))
            unit = match.group(2) if idx < 3 else "s"
            return cls._to_retry_seconds(value, unit)
        return None

    @classmethod
    def _extract_compound_try_again_in(cls, text: str) -> float | None:
        match = re.search(r"try again in\s+((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)(?![a-z])", text)
        if not match:
            return None
        unit_seconds = {"ms": 0.001, "s": 1.0, "m": 60.0, "h": 3600.0}
        parts = re.findall(r"(\d+(?:\.\d+)?)(ms|h|m|s)", match.group(1))
        return max(0.1, sum(float(value) * unit_seconds[unit] for value, unit in parts))

    @classmethod
    def _to_retry_seconds(cls, value: float, unit: str | None = None) -> float:
        normalized_unit = (unit or "s").lower()
        if normalized_unit in {"ms", "milliseconds"}:
            return max(0.1, value / 1000.0)
        if normalized_unit in {"m", "min", "minutes"}:
            return max(0.1, value * 60.0)
        return max(0.1, value)

    @classmethod
    def _extract_retry_after_from_headers(cls, headers: Any) -> float | None:
        if not headers:
            return None

        def _header_value(name: str) -> Any:
            if hasattr(headers, "get"):
                value = headers.get(name) or headers.get(name.title())
                if value is not None:
                    return value
            if isinstance(headers, dict):
                for key, value in cast(dict[object, Any], headers).items():
                    if isinstance(key, str) and key.lower() == name.lower():
                        return value
            return None

        with suppress(TypeError, ValueError):
            retry_ms = _header_value("retry-after-ms")
            if retry_ms is not None:
                value = float(retry_ms) / 1000.0
                if value > 0:
                    return value

        retry_after = _header_value("retry-after")
        if retry_after is None:
            return None
        retry_after_text = str(retry_after).strip()
        if not retry_after_text:
            return None
        if re.fullmatch(r"\d+(?:\.\d+)?", retry_after_text):
            return cls._to_retry_seconds(float(retry_after_text), "s")
        try:
            retry_at = parsedate_to_datetime(retry_after_text)
        except Exception:
            return None
        if retry_at.tzinfo is None:
            retry_at = retry_at.replace(tzinfo=timezone.utc)
        remaining = (retry_at - datetime.now(retry_at.tzinfo)).total_seconds()
        return max(0.1, remaining)

    @classmethod
    def _extract_retry_after_from_response(cls, response: LLMResponse) -> float | None:
        if response.error_retry_after_s is not None and response.error_retry_after_s > 0:
            return response.error_retry_after_s
        if response.retry_after is not None and response.retry_after > 0:
            return response.retry_after
        return cls._extract_retry_after(response.content)

    async def _sleep_with_heartbeat(
        self,
        delay: float,
        *,
        attempt: int,
        persistent: bool,
        error_kind: str,
        max_attempts: int | None,
        on_retry_wait: RetryEventCallback | None = None,
        on_retry_status: RetryStatusCallback | None = None,
    ) -> None:
        next_retry_at = time.time() + max(0.0, delay)
        remaining = max(0.0, delay)
        while remaining > 0:
            if on_retry_wait:
                kind = "persistent retry" if persistent else "retry"
                await on_retry_wait(
                    f"Model request failed, {kind} in {max(1, int(round(remaining)))}s "
                    f"(attempt {attempt})."
                )
            if on_retry_status:
                await on_retry_status(
                    RetryStatusEvent(
                        state="waiting",
                        attempt=attempt,
                        max_attempts=max_attempts,
                        error_kind=error_kind,
                        next_retry_at=next_retry_at,
                    )
                )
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
        overflow_codes = ("context_window_exceeded", "context_length_exceeded")
        tokens = (response.error_kind, response.error_code, response.error_type)
        if any(cls._normalize_error_token(token) in overflow_codes for token in tokens):
            return "context_window_exceeded"
        if response.finish_reason == "error" and response.error_status_code in (None, 400, 422):
            detail = (response.content or "").lower()
            if any(marker in detail for marker in (*overflow_codes, "maximum context length", "prompt is too long")):
                return "context_window_exceeded"
        if response.error_status_code is None and kind in {"overloaded", "server_error"}:
            return "server"
        return "unknown"

    async def _run_with_retry(
        self,
        call: Callable[..., Awaitable[LLMResponse]],
        kw: dict[str, Any],
        *,
        retry_mode: str | RetryBudget,
        on_retry_wait: RetryEventCallback | None,
        on_retry_exhausted: RetryEventCallback | None,
        on_retry_status: RetryStatusCallback | None,
        should_retry_guard: Callable[[], bool] | None = None,
        on_stream_recover: Callable[[], Awaitable[None]] | None = None,
        allow_media_retry: bool = False,
    ) -> LLMResponse:
        attempt = 1
        delays = self._CHAT_RETRY_DELAYS
        if isinstance(retry_mode, RetryBudget):
            delays = delays[:retry_mode.remaining]
        persistent = retry_mode == "persistent"
        max_attempts = None if persistent else len(delays) + 1
        last_error_key: str | None = None
        identical_error_count = 0

        def _has_retry_budget(repeats: int) -> bool:
            if max_attempts is None:
                return repeats < self._PERSISTENT_IDENTICAL_ERROR_LIMIT
            return attempt < max_attempts and (
                not isinstance(retry_mode, RetryBudget) or retry_mode.remaining > 0
            )

        async def _finish_retry_status(
            state: Literal["recovered", "cleared", "exhausted"],
            result: LLMResponse,
        ) -> None:
            if on_retry_status and (attempt > 1 or state == "exhausted"):
                await on_retry_status(RetryStatusEvent(
                    state=state,
                    attempt=attempt,
                    max_attempts=max_attempts,
                    error_kind=self.public_error_kind(result),
                ))

        context = kw.get("provider_context")
        while True:
            if isinstance(context, ProviderCallContext) and context.conversation_state is not None:
                kw["provider_context"] = replace(
                    context, retry_available=_has_retry_budget(identical_error_count + 1),
                )
            response = await call(**kw)
            if response.finish_reason != "error":
                if attempt > 1:
                    await _finish_retry_status("recovered", response)
                return response

            if should_retry_guard is not None and not should_retry_guard():
                is_timeout = (response.error_kind or "").lower() == "timeout"
                if is_timeout:
                    if on_stream_recover:
                        logger.warning(
                            "LLM stream stalled after content was emitted; "
                            "starting a new stream segment and retrying"
                        )
                        await on_stream_recover()
                    else:
                        logger.warning(
                            "LLM stream stalled after content was emitted; "
                            "suppressing delta callbacks and retrying"
                        )
                        kw["on_content_delta"] = None
                        kw["on_thinking_delta"] = None
                        kw["on_tool_call_delta"] = None
                        should_retry_guard = None
                else:
                    logger.warning(
                        "LLM stream failed after content was emitted; skipping retry"
                    )
                    await _finish_retry_status("cleared", response)
                    return response
            error_key = ((response.content or "").strip().lower() or None)
            if error_key and error_key == last_error_key:
                identical_error_count += 1
            else:
                last_error_key = error_key
                identical_error_count = 1 if error_key else 0

            if not self.is_transient_response(response):
                if (
                    allow_media_retry and _has_retry_budget(identical_error_count)
                    and response.error_should_retry is not False
                    and response.error_status_code in (None, 400, 422)
                    and self.public_error_kind(response) == "unknown"
                    and not (isinstance(context, ProviderCallContext) and context.accepted_compaction)
                ):
                    state = context.conversation_state if isinstance(context, ProviderCallContext) else None
                    stripped = _strip_media_content(state.pending_messages if state else kw["messages"])
                    if stripped is not None:
                        if isinstance(retry_mode, RetryBudget):
                            retry_mode.take()
                        if isinstance(context, ProviderCallContext) and state is not None:
                            context = replace(context, conversation_state=state.with_pending_messages(stripped))
                        else:
                            kw = {**kw, "messages": stripped}
                        allow_media_retry = False
                        attempt += 1
                        continue
                await _finish_retry_status("cleared", response)
                return response

            if not _has_retry_budget(identical_error_count):
                break
            if isinstance(retry_mode, RetryBudget):
                retry_mode.take()

            retry_after = self._extract_retry_after_from_response(response)
            base_delay = delays[min(attempt - 1, len(delays) - 1)]
            delay = (
                retry_after + RETRY_AFTER_BUFFER
                if retry_after else random.uniform(base_delay / 2, base_delay)
            )
            if persistent:
                delay = min(delay, self._PERSISTENT_MAX_DELAY)
            logger.warning(
                "LLM transient error (attempt {}{}), retrying in {}s: {}",
                attempt,
                "+" if persistent and attempt > len(delays) else f"/{len(delays)}",
                int(round(delay)),
                (response.content or "")[:120].lower(),
            )
            await self._sleep_with_heartbeat(
                delay,
                attempt=attempt,
                persistent=persistent,
                error_kind=self.public_error_kind(response),
                max_attempts=max_attempts,
                on_retry_wait=on_retry_wait,
                on_retry_status=on_retry_status,
            )
            attempt += 1

        if persistent:
            logger.warning(
                "Stopping persistent retry after {} identical transient errors: {}",
                identical_error_count,
                (response.content or "")[:120].lower(),
            )
            exhausted_message = (
                f"Persistent retry stopped after {identical_error_count} identical errors."
            )
        else:
            logger.warning(
                "LLM request failed after {} attempts, giving up: {}",
                attempt,
                (response.content or "")[:120].lower(),
            )
            exhausted_message = f"Model request failed after {attempt} attempts, giving up."
        if on_retry_exhausted:
            await on_retry_exhausted(exhausted_message)
        await _finish_retry_status("exhausted", response)
        return response

    async def aclose(self) -> None:
        pass

    @abstractmethod
    def get_default_model(self) -> str:
        pass
