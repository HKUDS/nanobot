# pyright: reportMissingTypeStubs=false, reportPrivateUsage=false

from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import json
import re
import ssl
from collections.abc import Awaitable, Callable
from typing import Any, cast

import httpx
from loguru import logger
from oauth_cli_kit import get_token as get_codex_token
from oauth_cli_kit.providers import OPENAI_CODEX_PROVIDER
from oauth_cli_kit.storage import FileTokenStorage

from nanobot import __version__
from nanobot.events import NO_EVENTS
from nanobot.providers import langfuse as tracing
from nanobot.providers import oauth_catalog_parsing as catalog
from nanobot.providers.base import (
    CONTEXT_SAFETY_BUFFER,
    LLMProvider,
    LLMResponse,
    LLMUsage,
    ProviderCallContext,
    ProviderConversationState,
    resolve_stream_idle_timeout_s,
)
from nanobot.providers.codex_persistent import PersistentMode, is_time_reminder
from nanobot.providers.compaction import (
    NativeCompaction,
    ProviderStateCommitError,
    provider_compaction_scope,
)
from nanobot.providers.images import prepare_inline_images
from nanobot.providers.model_options import CodexFastMode, codex_supports_ultrafast
from nanobot.providers.oauth_catalog_cache import (
    OAuthCatalogAuthRequiredError,
    OAuthModelCatalog,
    OAuthModelCatalogSnapshot,
    catalog_account_key,
    oauth_catalog_auth_rejected,
)
from nanobot.providers.openai_responses import (
    ResponsesBackend,
    ResponsesWebSocketOptions,
    responses_state_matches,
)
from nanobot.providers.openai_responses.errors import (
    COMPACTION_FEATURES,
    is_unsupported_feature_error,
)
from nanobot.providers.openai_responses.state import (
    responses_compaction_items,
    without_response_item_ids,
)
from nanobot.providers.openai_responses.websocket import ResponsesWebSocketError
from nanobot.providers.registry import ProviderModelSpec
from nanobot.utils.helpers import estimate_prompt_tokens

DEFAULT_CODEX_URL = "https://chatgpt.com/backend-api/codex/responses"
DEFAULT_OPENAI_CODEX_MODELS_URL = "https://chatgpt.com/backend-api/codex/models"
# A pinned client version can hide newer models from the Codex catalog.
OPENAI_CODEX_CATALOG_CLIENT_VERSION = "99.99.99"
DEFAULT_ORIGINATOR = "nanobot"
CODEX_STREAM_IDLE_TIMEOUT_S = 300.0


_LANGFUSE_TRACE_WARNING = "Langfuse tracing failed for Codex request: {}"


def _usage_details(usage: LLMUsage | None) -> dict[str, int] | None:
    if usage is None:
        return None
    cached_tokens = (usage.cache_read_tokens or 0) + (usage.cache_write_tokens or 0)
    details = {
        "input": usage.input_tokens - cached_tokens,
        "output": usage.output_tokens,
        "total": usage.total_tokens,
    }
    if usage.cache_read_tokens is not None:
        details["input_cached_tokens"] = usage.cache_read_tokens
    if usage.cache_write_tokens is not None:
        details["input_cache_creation"] = usage.cache_write_tokens
    return details


class _CodexGenerationTracer:
    def __init__(self, generation: Any | None) -> None:
        self._generation = generation

    def record_success(self, result: LLMResponse) -> None:
        output: Any = result.content
        if result.tool_calls:
            output = {
                "content": result.content,
                "tool_calls": [
                    {"name": call.name, "arguments": call.arguments} for call in result.tool_calls
                ],
            }
        self._update(output=output, usage_details=_usage_details(result.usage))

    def record_error(self, response: LLMResponse) -> None:
        self._update(
            output=response.content,
            level="ERROR",
            status_message=response.content,
        )

    def _update(self, **kwargs: Any) -> None:
        generation = self._generation
        filtered = {k: v for k, v in kwargs.items() if v is not None}
        if generation is None or not filtered:
            return
        try:
            generation.update(**filtered)
        except Exception as exc:
            logger.warning(_LANGFUSE_TRACE_WARNING, exc)

    def close(self) -> None:
        generation = self._generation
        if generation is None:
            return
        try:
            generation.end()
        except Exception as exc:
            logger.warning(_LANGFUSE_TRACE_WARNING, exc)


def _start_codex_langfuse_generation(
    *,
    name: str,
    model: str,
    body: dict[str, Any],
) -> _CodexGenerationTracer:
    try:
        if not tracing.requested():
            return _CodexGenerationTracer(None)
        if importlib.util.find_spec("langfuse"):
            from langfuse import get_client

            langfuse = get_client()
            generation = langfuse.start_observation(
                name=name,
                as_type="generation",
                model=model,
                input={
                    "instructions": body.get("instructions"),
                    "input": body.get("input"),
                    "tools": body.get("tools"),
                },
                model_parameters={
                    key: body[key]
                    for key in ("reasoning", "tool_choice", "text", "parallel_tool_calls")
                    if key in body
                },
            )
            return _CodexGenerationTracer(generation)

        logger.warning(
            "LANGFUSE_SECRET_KEY is set but langfuse is not installed; "
            "run `nanobot plugins enable langfuse` to enable tracing"
        )
        return _CodexGenerationTracer(None)
    except Exception as exc:
        logger.warning(_LANGFUSE_TRACE_WARNING, exc)
        return _CodexGenerationTracer(None)


class OpenAICodexProvider(LLMProvider):
    _chat_accepts_provider_context = True

    def __init__(
        self,
        default_model: str = "openai-codex/gpt-5.6-sol",
        proxy: str | None = None,
        extra_body: dict[str, Any] | None = None,
        *,
        fast_mode: CodexFastMode | None = None,
        provider_name: str = "openai_codex",
    ):
        super().__init__(api_key=None, api_base=None, provider_name=provider_name)
        self.default_model = default_model
        self.proxy = proxy or None
        self._extra_body = dict(extra_body or {})
        # Match the Codex client even when a preset supplies raw request fields.
        for field in ("max_output_tokens", "max_completion_tokens", "max_tokens"):
            self._extra_body.pop(field, None)
        self._fast_mode = fast_mode
        self._responses = ResponsesBackend(websocket_options=ResponsesWebSocketOptions(
            beta_header="responses_websockets=2026-02-06",
        ))
        self._tls_context: ssl.SSLContext | None = None

    async def aclose(self) -> None:
        await self._responses.aclose()

    def _ssl_context(self) -> ssl.SSLContext:
        if self._tls_context is None:
            self._tls_context = httpx.create_ssl_context(
                verify=True,
                trust_env=True,
            )
        return self._tls_context

    async def _call_codex(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        model: str | None,
        max_tokens: int,
        reasoning_effort: str | None,
        tool_choice: str | dict[str, Any] | None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        provider_context: ProviderCallContext | None = None,
    ) -> LLMResponse:
        model = model or self.default_model
        sanitized_messages = self._sanitize_empty_content(messages)
        sanitized_state = (
            provider_context.current_conversation_state if provider_context is not None else None
        )
        if sanitized_state is not None:
            sanitized_state = sanitized_state.with_pending_messages(
                self._sanitize_empty_content(sanitized_state.pending_messages)
            )
        prepared = self._responses.prepare(
            sanitized_messages, state=sanitized_state,
            provider=self._responses_state_provider(), model=_strip_model_prefix(model),
            tools=tools, tool_choice=tool_choice,
        )
        body = prepared.body
        replayed = prepared.replayed
        session_id = provider_context.session_id if provider_context is not None else None
        session_routing_key = _prompt_cache_key(session_id) if session_id else None
        body.update({
            "stream": True,
            "instructions": body["instructions"] or "",
            "text": {"verbosity": "medium"},
            "tool_choice": tool_choice or "auto",
            "parallel_tool_calls": True,
        })
        if session_routing_key:
            body["prompt_cache_key"] = session_routing_key
        body["include"] = ["reasoning.encrypted_content"]
        reasoning_options = _build_reasoning_options(reasoning_effort)
        if replayed and "gpt-5.6" in _strip_model_prefix(model).lower():
            reasoning_options = dict(reasoning_options or {})
            reasoning_options["context"] = "all_turns"
        if reasoning_options:
            body["reasoning"] = reasoning_options
        if self._extra_body:
            body.update(self._extra_body)
        options = provider_context.model_options if provider_context is not None else None
        if options is not None and options.reasoning_effort is not None:
            configured = body.get("reasoning")
            effort = options.reasoning_effort
            body["reasoning"] = {
                **(configured if isinstance(configured, dict) else {}),
                "effort": "none" if effort.lower() == "none" else effort,
            }
        fast_mode = options.codex_fast_mode if options is not None else None
        if fast_mode is None:
            fast_mode = self._fast_mode
        if fast_mode == "ultrafast":
            body["service_tier"] = "ultrafast"
        elif fast_mode is True:
            body["service_tier"] = "priority"
        elif fast_mode is False:
            body.pop("service_tier", None)
        effective_cache_key = body.get("prompt_cache_key")
        request_model = _diagnostic_token(body.get("model"))
        raw_effort = catalog.mapping(body.get("reasoning")).get("effort")
        selected_effort = raw_effort.strip().lower() if isinstance(raw_effort, str) else None
        client_mode = selected_effort in ("ultra", "persistent")
        mode: PersistentMode | None = None
        ultrafast = body.get("service_tier") == "ultrafast"

        stage = "oauth_token"
        accepted = provider_context.accepted_compaction if provider_context and replayed else None
        native_compaction_state = accepted.summary_state if accepted is not None else None
        native_compaction_event_id = accepted.event_id if accepted is not None else None
        events = provider_context.events if provider_context is not None else NO_EVENTS

        def finish_compaction(result: LLMResponse) -> LLMResponse:
            if native_compaction_state is not None:
                if result.finish_reason == "error":
                    result.preserve_provider_state_on_error = True
                if not result.provider_compaction_applied:
                    result.provider_compaction_applied = True
                    result.provider_compaction_state = native_compaction_state
                    result.provider_compaction_scope = "prior_context"
                    result.provider_compaction_event_id = native_compaction_event_id
            return result

        input_budget = (
            provider_context.compaction_input_budget if provider_context is not None else None
        )
        if input_budget is not None:
            if not replayed or not self.supports_pre_request_compaction(model):
                return LLMResponse(
                    content="Required Codex pre-request compaction is unavailable; request not sent.",
                    finish_reason="error", error_kind="context_window_exceeded",
                    error_should_retry=False,
                    preserve_provider_state_on_error=True,
                )
            if provider_context is not None and provider_context.context_window_tokens is not None:
                input_budget = min(
                    input_budget,
                    provider_context.context_window_tokens - max_tokens - CONTEXT_SAFETY_BUFFER,
                )
        try:
            if client_mode or ultrafast:
                snapshot = await asyncio.to_thread(get_openai_codex_model_catalog, self.proxy)
                wire_model = str(body["model"])
                metadata = snapshot.find(wire_model) or catalog.fallback_by_wire_id("openai_codex").get(wire_model)
                if ultrafast and codex_supports_ultrafast(wire_model, metadata) is False:
                    return LLMResponse(
                        content=f"{wire_model} does not support Ultrafast. Select Fast or turn the speed boost off.",
                        finish_reason="error", error_should_retry=False,
                    )
                if client_mode:
                    assert selected_effort is not None
                    if metadata is None and snapshot.source == "fallback":
                        return LLMResponse(
                            content=f"Could not load the Codex model catalog to resolve {selected_effort} reasoning for {wire_model}.",
                            finish_reason="error", error_kind="unavailable", error_should_retry=False,
                        )
                    if metadata is None or selected_effort not in {effort.lower() for effort in metadata.reasoning_efforts}:
                        return LLMResponse(
                            content=f"{wire_model} does not support {selected_effort} reasoning. Select a supported reasoning effort.",
                            finish_reason="error", error_should_retry=False,
                        )
                    body["reasoning"] = {**body["reasoning"], "effort": _codex_wire_effort(selected_effort, metadata)}
                    if selected_effort == "persistent":
                        mode = metadata.codex_persistent or PersistentMode.parse(None)
            token = await asyncio.to_thread(get_codex_token, proxy=self.proxy)
            headers = _build_headers(
                cast(str, token.account_id),
                token.access,
                session_routing_key=(
                    effective_cache_key if isinstance(effective_cache_key, str) else None
                ),
            )

            async def _send(
                request_body: dict[str, Any],
                *,
                emit_deltas: bool,
                trace_name: str,
                validate: Callable[[LLMResponse], object] | None = None,
            ) -> LLMResponse:
                wire_body = await prepare_inline_images(without_response_item_ids(request_body))
                tracer = _start_codex_langfuse_generation(
                    name=trace_name,
                    model=_strip_model_prefix(str(wire_body.get("model") or model)),
                    body=wire_body,
                )
                try:
                    result = None
                    if session_id:
                        result = await self._responses.websocket_request(
                            session_id, DEFAULT_CODEX_URL, headers, wire_body,
                            provider=self._responses_state_provider(),
                            timeout_s=resolve_stream_idle_timeout_s(default=CODEX_STREAM_IDLE_TIMEOUT_S),
                            verify=self._ssl_context(), proxy=self.proxy,
                            on_content_delta=on_content_delta if emit_deltas else None,
                            on_thinking_delta=on_thinking_delta if emit_deltas else None,
                            on_tool_call_delta=on_tool_call_delta if emit_deltas else None,
                        )
                    if result is None:
                        if _request_codex is _DEFAULT_REQUEST_CODEX:
                            result = await _request_codex(
                                DEFAULT_CODEX_URL,
                                headers,
                                wire_body,
                                verify=self._ssl_context(),
                                proxy=self.proxy,
                                on_content_delta=on_content_delta if emit_deltas else None,
                                on_thinking_delta=on_thinking_delta if emit_deltas else None,
                                on_tool_call_delta=on_tool_call_delta if emit_deltas else None,
                                backend=self._responses,
                            )
                        else:
                            result = await _request_codex(
                                DEFAULT_CODEX_URL,
                                headers,
                                wire_body,
                                verify=self._ssl_context(),
                                proxy=self.proxy,
                                on_content_delta=on_content_delta if emit_deltas else None,
                                on_thinking_delta=on_thinking_delta if emit_deltas else None,
                                on_tool_call_delta=on_tool_call_delta if emit_deltas else None,
                            )
                    if validate is not None:
                        validate(result)
                except Exception as exc:
                    tracer.record_error(_codex_error_response(exc))
                    raise
                else:
                    tracer.record_success(result)
                    return result
                finally:
                    tracer.close()

            if (
                accepted is None and self.supports_native_compaction(model)
                and replayed and sanitized_state is not None
            ):
                stage = "codex_compaction"

                async with provider_compaction_scope(
                    events, provider_context.compaction if provider_context else None,
                ) as compaction:
                    async def send_compaction(request: dict[str, Any]) -> LLMResponse:
                        nonlocal native_compaction_event_id
                        compaction_id = await compaction.start("provider_native")
                        compacted = await _send(
                            request,
                            emit_deltas=False,
                            trace_name="codex_compaction",
                            validate=responses_compaction_items,
                        )
                        native_compaction_event_id = compaction_id
                        return compacted

                    compacted_states = await self._responses.compact_before_request(
                        body, state=sanitized_state,
                        provider=self._responses_state_provider(), model=_strip_model_prefix(model),
                        context_window_tokens=(
                            provider_context.context_window_tokens if provider_context else None
                        ),
                        max_output_tokens=max_tokens, input_budget=input_budget,
                        should_retry=lambda exc: (
                            provider_context is not None and provider_context.retry_available
                            and self.is_transient_response(_codex_error_response(exc))
                        ),
                        send=send_compaction,
                    )
                    if compacted_states is not None:
                        continuation, native_compaction_state = compacted_states
                        assert native_compaction_event_id is not None
                        await compaction.accept(
                            NativeCompaction(
                                continuation, native_compaction_state, native_compaction_event_id,
                            ),
                            provider_context.on_native_compaction if provider_context else None,
                        )

            if mode and provider_context and provider_context.turn_clock:
                mode.apply(body, provider_context.turn_clock)
            elif replayed:
                body["input"] = [item for item in body["input"] if not is_time_reminder(item)]
            if input_budget is not None:
                estimated = await asyncio.to_thread(estimate_prompt_tokens, [{
                    "role": "user", "content": json.dumps(body, ensure_ascii=False),
                }])
                if input_budget <= 0 or estimated > input_budget:
                    return finish_compaction(LLMResponse(
                        content=(
                            "Codex input still exceeds the local budget after native compaction "
                            f"({estimated}/{input_budget} estimated tokens); request not sent."
                        ),
                        finish_reason="error", error_kind="context_window_exceeded",
                        error_should_retry=False,
                        preserve_provider_state_on_error=True,
                    ))
            stage = "codex_request"
            result = await _send(body, emit_deltas=True, trace_name="codex_request")
            return finish_compaction(result)
        except ProviderStateCommitError:
            raise
        except Exception as e:
            response = _codex_error_response(e)
            if input_budget is not None and stage != "codex_request":
                response.preserve_provider_state_on_error = True
            exc_type = "CodexHTTPError" if isinstance(e, _CodexHTTPError) else type(e).__name__
            logger.warning(
                "Codex API request failed: stage={} type={} kind={} retryable={} status={} "
                "error_type={} error_code={} retry_after={} summary={} "
                "model={} reasoning_effort={} replayed={} compaction_applied={} "
                "error_param={} error_message={} request_id={}",
                stage,
                exc_type,
                response.error_kind,
                response.error_should_retry,
                response.error_status_code,
                response.error_type,
                response.error_code,
                response.retry_after,
                _codex_log_summary(exc_type, response),
                request_model,
                _diagnostic_token(catalog.mapping(body.get("reasoning")).get("effort")),
                replayed,
                native_compaction_state is not None,
                getattr(e, "error_param", None),
                getattr(e, "error_message", None),
                getattr(e, "request_id", None),
            )
            return finish_compaction(response)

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
        return await self._call_codex(
            messages,
            tools,
            model,
            max_tokens,
            reasoning_effort,
            tool_choice,
            provider_context=provider_context,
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
        provider_context: ProviderCallContext | None = None,
    ) -> LLMResponse:
        return await self._call_codex(
            messages=messages,
            tools=tools,
            model=model,
            max_tokens=max_tokens,
            reasoning_effort=reasoning_effort,
            tool_choice=tool_choice,
            on_content_delta=on_content_delta,
            on_thinking_delta=on_thinking_delta,
            on_tool_call_delta=on_tool_call_delta,
            provider_context=provider_context,
        )

    def get_default_model(self) -> str:
        return self.default_model

    @staticmethod
    def _responses_state_provider() -> str:
        return f"openai_codex:{DEFAULT_CODEX_URL.rstrip('/')}"

    def can_resume_conversation_state(
        self,
        state: ProviderConversationState,
        model: str | None = None,
    ) -> bool:
        return responses_state_matches(
            state,
            provider=self._responses_state_provider(),
            model=_strip_model_prefix(model or self.default_model),
        )

    def supports_native_compaction(self, model: str | None = None) -> bool:
        _ = model
        return self._responses.native_compaction_available

    def supports_pre_request_compaction(self, model: str | None = None) -> bool:
        return self.supports_native_compaction(model)


def _strip_model_prefix(model: str) -> str:
    if model.startswith("openai-codex/") or model.startswith("openai_codex/"):
        return model.split("/", 1)[1]
    return model


def _build_reasoning_options(reasoning_effort: str | None) -> dict[str, str] | None:
    if reasoning_effort and reasoning_effort.lower() == "none":
        return {"effort": "none"}
    options = {"summary": "auto"}
    if reasoning_effort:
        options["effort"] = reasoning_effort
    return options


def _codex_wire_effort(mode: str, metadata: ProviderModelSpec) -> str:
    if mode == "persistent":
        return "disabled"
    fixed = [effort for effort in metadata.reasoning_efforts if effort.lower() not in ("ultra", "persistent")]
    preferred = metadata.multi_agent_reasoning_effort
    if preferred and preferred in fixed:
        return preferred
    return "max" if "max" in fixed else fixed[-1] if fixed else "medium"


def _build_headers(
    account_id: str,
    token: str,
    *,
    session_routing_key: str | None = None,
) -> dict[str, str]:
    headers = {
        "Authorization": f"Bearer {token}",
        "chatgpt-account-id": account_id,
        "OpenAI-Beta": "responses=experimental",
        "originator": DEFAULT_ORIGINATOR,
        "User-Agent": "nanobot (python)",
        "accept": "text/event-stream",
        "content-type": "application/json",
    }
    if session_routing_key:
        headers["session-id"] = session_routing_key
    return headers


class _CodexHTTPError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        retry_after: float | None = None,
        error_type: str | None = None,
        error_code: str | None = None,
        should_retry: bool | None = None,
        compaction_unsupported: bool = False,
        error_param: str | None = None,
        error_message: str | None = None,
        request_id: str | None = None,
    ):
        super().__init__(message)
        self.status_code = status_code
        self.retry_after = retry_after
        self.error_type = error_type
        self.error_code = error_code
        self.should_retry = should_retry
        self.compaction_unsupported = compaction_unsupported
        self.error_param = error_param
        self.error_message = error_message
        self.request_id = request_id


async def _request_codex(
    url: str,
    headers: dict[str, str],
    body: dict[str, Any],
    verify: ssl.SSLContext | bool,
    proxy: str | None = None,
    on_content_delta: Callable[[str], Awaitable[None]] | None = None,
    on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
    on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    *,
    backend: ResponsesBackend | None = None,
) -> LLMResponse:
    if backend is not None:
        return await backend.send_sse_request(
            url, headers, body, provider=f"openai_codex:{url.rstrip('/')}",
            verify=verify, proxy=proxy, error_factory=_build_codex_http_error,
            timeout_s=resolve_stream_idle_timeout_s(default=CODEX_STREAM_IDLE_TIMEOUT_S),
            on_content_delta=on_content_delta, on_thinking_delta=on_thinking_delta,
            on_tool_call_delta=on_tool_call_delta,
        )
    return await ResponsesBackend.sse_request(
        url, headers, body, provider=f"openai_codex:{url.rstrip('/')}",
        verify=verify, proxy=proxy, error_factory=_build_codex_http_error,
        timeout_s=resolve_stream_idle_timeout_s(default=CODEX_STREAM_IDLE_TIMEOUT_S),
        on_content_delta=on_content_delta, on_thinking_delta=on_thinking_delta,
        on_tool_call_delta=on_tool_call_delta,
    )


_DEFAULT_REQUEST_CODEX = _request_codex


def _build_codex_http_error(status_code: int, headers: httpx.Headers, raw: str) -> _CodexHTTPError:
    retry_after = LLMProvider._extract_retry_after_from_headers(headers)
    error_type, error_code = LLMProvider._extract_error_type_code(raw)
    error_param, error_message = _codex_error_details(raw)
    compaction_unsupported = is_unsupported_feature_error(status_code, raw, COMPACTION_FEATURES)
    return _CodexHTTPError(
        _friendly_error(status_code), status_code=status_code,
        retry_after=retry_after, error_type=error_type, error_code=error_code,
        should_retry=LLMProvider.retryable_http_status(status_code, error_type, error_code, raw),
        compaction_unsupported=compaction_unsupported,
        error_param=error_param, error_message=error_message,
        request_id=_diagnostic_token(headers.get("x-request-id")),
    )


def _prompt_cache_key(session_id: str) -> str:
    return hashlib.sha256(session_id.encode("utf-8")).hexdigest()


def _friendly_error(status_code: int) -> str:
    if status_code == 429:
        return "ChatGPT usage quota exceeded or rate limit triggered. Please try again later."
    return f"HTTP {status_code}: Codex API request failed"


def _diagnostic_token(value: object) -> str | None:
    if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_.:/\[\]-]{1,160}", value):
        return value
    return None


def _codex_error_details(raw: str) -> tuple[str | None, str | None]:
    try:
        payload = json.loads(raw)
    except ValueError:
        return None, None
    error = cast(dict[str, object], payload).get("error") if isinstance(payload, dict) else None
    if not isinstance(error, dict):
        return None, None
    fields = cast(dict[str, object], error)
    param = _diagnostic_token(fields.get("param"))
    message = fields.get("message")
    enum = r"'(?:none|minimal|low|medium|high|xhigh|max|ultra|auto|concise|detailed)'"
    if (
        param in {"reasoning.effort", "text.verbosity"}
        and isinstance(message, str)
        and len(message) <= 512
        and re.fullmatch(
            rf"Unsupported value: {enum} is not supported with the 'gpt-[a-zA-Z0-9.-]{{1,80}}' "
            rf"model\. Supported values are: {enum}(?:(?:, |, and | and ){enum})*\.",
            message,
        )
    ):
        return param, message
    return param, None


def _codex_error_response(exc: Exception) -> LLMResponse:
    if isinstance(exc, RuntimeError) and _codex_login_required(exc):
        return LLMResponse(
            content="OpenAI Codex authorization expired. Please sign in again.",
            finish_reason="error",
            error_kind="oauth_auth_required",
            error_should_retry=False,
        )
    exc_type = "CodexHTTPError" if isinstance(exc, _CodexHTTPError) else type(exc).__name__
    detail = str(exc).strip()

    status_code = getattr(exc, "status_code", None)
    error_kind: str | None = None
    default_detail: str | None = None
    should_retry: bool | None = getattr(exc, "should_retry", None)

    if isinstance(exc, (httpx.TimeoutException, asyncio.TimeoutError)):
        error_kind = "timeout"
        default_detail = "timed out waiting for response"
        should_retry = True if should_retry is None else should_retry
    elif isinstance(exc, httpx.RemoteProtocolError):
        error_kind = "connection"
        default_detail = "network protocol error while reading response"
        should_retry = True if should_retry is None else should_retry
    elif isinstance(exc, (ConnectionError, httpx.NetworkError, httpx.TransportError)):
        error_kind = "connection"
        default_detail = "network connection failed"
        should_retry = True if should_retry is None else should_retry
    elif isinstance(exc, (_CodexHTTPError, ResponsesWebSocketError)):
        error_kind = "http"
        default_detail = "HTTP request failed"

    if status_code is not None and should_retry is None:
        retry_content = (
            None if int(status_code) == 429 and isinstance(exc, _CodexHTTPError) else detail
        )
        should_retry = LLMProvider.retryable_http_status(
            int(status_code),
            getattr(exc, "error_type", None),
            getattr(exc, "error_code", None),
            retry_content,
        )

    detail = detail or default_detail or "unexpected error"
    message = f"Error calling Codex ({exc_type}): {detail}"
    retry_after = getattr(exc, "retry_after", None) or LLMProvider._extract_retry_after(message)
    return LLMResponse(
        content=message,
        finish_reason="error",
        retry_after=retry_after,
        error_status_code=int(status_code) if status_code is not None else None,
        error_kind=error_kind,
        error_type=getattr(exc, "error_type", None),
        error_code=getattr(exc, "error_code", None),
        error_retry_after_s=retry_after,
        error_should_retry=should_retry,
    )


def _codex_log_summary(exc_type: str, response: LLMResponse) -> str:
    if response.error_status_code is not None:
        parts = [f"HTTP {response.error_status_code}"]
        if response.error_type:
            parts.append(f"type={response.error_type}")
        if response.error_code:
            parts.append(f"code={response.error_code}")
        return " ".join(parts)

    kind = (response.error_kind or "").strip()
    if kind:
        return f"{exc_type} {kind}"

    return exc_type


def _codex_catalog_key(proxy: str | None, *, import_cli_token: bool = True) -> str:
    storage = FileTokenStorage(token_filename=OPENAI_CODEX_PROVIDER.token_filename, import_codex_cli=import_cli_token)
    account_key = catalog_account_key(getattr(storage.load(), "account_id", None))
    return f"{storage.get_token_path()}\0{account_key}\0{proxy or ''}"


def get_openai_codex_model_catalog(proxy: str | None = None, *, refresh: bool = False) -> OAuthModelCatalogSnapshot:
    return _OPENAI_CODEX_MODEL_CATALOG.get(cache_key=_codex_catalog_key(proxy), proxy=proxy, refresh=refresh)


def peek_openai_codex_model_catalog(proxy: str | None = None) -> OAuthModelCatalogSnapshot:
    key = _codex_catalog_key(proxy, import_cli_token=False)
    return _OPENAI_CODEX_MODEL_CATALOG.peek(cache_key=key) or OAuthModelCatalogSnapshot(
        catalog.fallback_models("openai_codex"), "fallback", 0,
    )


def invalidate_openai_codex_model_catalog() -> None:
    _OPENAI_CODEX_MODEL_CATALOG.invalidate()


def _codex_login_required(exc: RuntimeError) -> bool:
    detail = str(exc)
    if detail == "OAuth credentials not found. Please run the login command.":
        return True
    # oauth-cli-kit embeds refresh failures in exception text, not typed HTTP errors.
    prefix = "Token refresh failed: "
    if detail.startswith(prefix):
        status, _, body = detail[len(prefix):].partition(" ")
        payload: object = None
        if len(body) <= 16_384:
            try:
                payload = json.loads(body)
            except ValueError:
                pass
        return status.isdecimal() and oauth_catalog_auth_rejected(int(status), payload)
    return False


def _fetch_openai_codex_models(proxy: str | None) -> tuple[ProviderModelSpec, ...]:
    try:
        token = get_codex_token(proxy=proxy)
    except RuntimeError as exc:
        if _codex_login_required(exc):
            raise OAuthCatalogAuthRequiredError() from None
        raise
    account_id = getattr(token, "account_id", None)
    if not isinstance(account_id, str) or not account_id:
        raise RuntimeError("OpenAI Codex OAuth token has no account ID")
    client_kwargs: dict[str, Any] = {"timeout": 10.0, "follow_redirects": False}
    if proxy:
        client_kwargs.update(proxy=proxy, trust_env=False)
    with httpx.Client(**client_kwargs) as client:
        response = client.get(
            DEFAULT_OPENAI_CODEX_MODELS_URL,
            params={"client_version": OPENAI_CODEX_CATALOG_CLIENT_VERSION},
            headers={
                "Authorization": f"Bearer {token.access}",
                "chatgpt-account-id": account_id,
                "originator": DEFAULT_ORIGINATOR,
                "User-Agent": f"nanobot/{__version__} (python)",
                "accept": "application/json",
            },
        )
    response.raise_for_status()
    return _parse_openai_codex_models(response.json())


def _catalog_ultrafast(row: dict[str, Any], fallback: ProviderModelSpec | None) -> bool | None:
    tiers: list[str] = []
    seen = False
    for key in ("service_tiers", "additional_speed_tiers"):
        if isinstance(row.get(key), list):
            seen = True
            tiers.extend(catalog.text_values(row[key], "id", "value", "tier"))
    if seen:
        return any(tier.lower() == "ultrafast" for tier in tiers)
    return fallback.supports_ultrafast if fallback else None


def _parse_openai_codex_models(payload: Any) -> tuple[ProviderModelSpec, ...]:
    rows = catalog.mapping(payload).get("models")
    fallback_by_id = catalog.fallback_by_wire_id("openai_codex")
    parsed: list[tuple[int, ProviderModelSpec]] = []
    seen: set[str] = set()
    for row in catalog.model_rows(rows):
        wire_id = catalog.first_text(row, "slug", "id")
        if not wire_id or wire_id in seen or row.get("visibility") in {"hide", "none"}:
            continue
        seen.add(wire_id)
        fallback = fallback_by_id.get(wire_id)
        priority = row.get("priority")
        parsed.append(
            (
                priority if isinstance(priority, int) and not isinstance(priority, bool) else 2**31,
                ProviderModelSpec(
                    id=f"openai-codex/{wire_id}",
                    label=(
                        catalog.first_text(row, "display_name", "name")
                        or (fallback.label if fallback is not None else wire_id)
                    ),
                    description=(
                        catalog.first_text(row, "description")
                        or (fallback.description if fallback is not None else "")
                    ),
                    owned_by="OpenAI Codex",
                    codex_persistent=PersistentMode.parse(row["model_messages"]) if row.get("model_messages") else None,
                    supports_ultrafast=_catalog_ultrafast(row, fallback),
                    multi_agent_reasoning_effort=(catalog.first_text(row, "multi_agent_reasoning_effort")
                                                  or (fallback.multi_agent_reasoning_effort if fallback else None)),
                    context_window=(
                        catalog.positive_int(row, "context_window")
                        or (fallback.context_window if fallback is not None else None)
                    ),
                    reasoning_efforts=(
                        catalog.text_values(row.get("supported_reasoning_levels"), "effort", "value", "id")
                        or (fallback.reasoning_efforts if fallback is not None else ())
                    ),
                ),
            )
        )
    parsed.sort(key=lambda item: item[0])
    return tuple(model for _, model in parsed)


_OPENAI_CODEX_MODEL_CATALOG = OAuthModelCatalog(
    fallback_models=catalog.fallback_models("openai_codex"),
    fetch=_fetch_openai_codex_models,
)
