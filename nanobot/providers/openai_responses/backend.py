from __future__ import annotations

import asyncio
import inspect
import json
import ssl
from collections import OrderedDict
from collections.abc import AsyncIterable, Awaitable, Callable
from dataclasses import dataclass
from functools import lru_cache
from typing import TYPE_CHECKING, Any, cast

import httpx
from loguru import logger

from nanobot.providers.base import (
    LLMResponse,
    ProviderConversationState,
    resolve_stream_idle_timeout_s,
)
from nanobot.providers.images import prepare_inline_images
from nanobot.providers.openai_responses.compaction import (
    retained_compaction_messages,
    split_compaction_input,
)
from nanobot.providers.openai_responses.converters import convert_tools
from nanobot.providers.openai_responses.parsing import (
    ResponsesStreamCapture,
    consume_responses_events,
    iter_sdk_events,
    iter_sse,
    parse_response_output,
)
from nanobot.providers.openai_responses.state import (
    attach_responses_state,
    build_responses_compaction_state,
    build_responses_state,
    is_compaction_compatibility_error,
    prepare_responses_input,
    resolve_compact_threshold,
    responses_compaction_items,
    responses_state_context_tokens,
    responses_state_items,
)
from nanobot.utils.helpers import estimate_prompt_tokens

if TYPE_CHECKING:
    from nanobot.providers.openai_responses.websocket import ResponsesWebSocketSession


@dataclass(frozen=True, slots=True)
class ResponsesWebSocketOptions:
    """Endpoint-specific handshake options and provider-wide resource limits."""

    beta_header: str | None = None
    max_sessions: int = 32


@dataclass(slots=True)
class PreparedResponsesRequest:
    body: dict[str, Any]
    replayed: bool


_SDK_REQUEST_OPTIONS = frozenset({"extra_headers", "extra_query", "extra_body", "timeout"})
# Older supported SDKs accept server compaction through extra_body.
_EXTRA_BODY_ONLY_KEYS = frozenset({"context_management"})


def _extract_sdk_body_params(create: Any) -> frozenset[str] | None:
    try:
        params = inspect.signature(create).parameters
    except (TypeError, ValueError):
        return None
    if any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return None
    return frozenset(
        name
        for name, param in params.items()
        if param.kind in (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)
        and name != "self"
        and name not in _SDK_REQUEST_OPTIONS
        and name not in _EXTRA_BODY_ONLY_KEYS
    )


@lru_cache(maxsize=1)
def _openai_responses_create_body_params() -> frozenset[str]:
    from openai.resources.responses import AsyncResponses

    return _extract_sdk_body_params(AsyncResponses.create) or frozenset()


def _partition_sdk_body(
    create: Any,
    body: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    accepted = _extract_sdk_body_params(create)
    if accepted is None:
        accepted = _openai_responses_create_body_params()
    sdk_body: dict[str, Any] = {}
    sdk_extra_body: dict[str, Any] = {}
    for key, value in body.items():
        if key in accepted:
            sdk_body[key] = value
        else:
            sdk_extra_body[key] = value
    return sdk_body, sdk_extra_body


class ResponsesBackend:
    """Share protocol behavior while adapters supply authentication and capabilities."""

    def __init__(self, *, websocket_options: ResponsesWebSocketOptions | None = None) -> None:
        self.native_compaction_available = True
        self.websocket_options = websocket_options
        self._sessions: OrderedDict[str, ResponsesWebSocketSession] = OrderedDict()
        self._sessions_lock = asyncio.Lock()

    async def aclose(self) -> None:
        """Release transports after the owning provider's requests have stopped."""
        sessions = list(self._sessions.values())
        self._sessions.clear()
        await asyncio.gather(*(session.aclose() for session in sessions))

    async def websocket_request(
        self,
        session_id: str,
        url: str,
        headers: dict[str, str],
        body: dict[str, Any],
        *,
        provider: str,
        verify: ssl.SSLContext,
        proxy: str | None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> LLMResponse | None:
        from nanobot.providers.openai_responses.websocket import ResponsesWebSocketSession

        options = self.websocket_options
        if options is None:
            return None
        async with self._sessions_lock:
            session = self._sessions.get(session_id)
            if session is None:
                if len(self._sessions) >= options.max_sessions:
                    idle_id = next((
                        key for key, value in self._sessions.items() if value.active_requests == 0
                    ), None)
                    if idle_id is None:
                        return None
                    await self._sessions.pop(idle_id).aclose()
                session = ResponsesWebSocketSession(beta_header=options.beta_header)
                self._sessions[session_id] = session
            self._sessions.move_to_end(session_id)
            # Reserve before dropping the pool lock, including requests queued on this session.
            session.active_requests += 1
        try:
            return await session.request(
                url, headers, body, provider=provider, verify=verify, proxy=proxy,
                on_content_delta=on_content_delta, on_thinking_delta=on_thinking_delta,
                on_tool_call_delta=on_tool_call_delta,
            )
        finally:
            session.active_requests -= 1

    def prepare(
        self,
        messages: list[dict[str, Any]],
        *,
        provider: str,
        model: str,
        state: ProviderConversationState | None = None,
        tools: list[dict[str, Any]] | None = None,
        tool_choice: str | dict[str, Any] | None = None,
        preserve_reasoning: bool = False,
    ) -> PreparedResponsesRequest:
        instructions, items, replayed = prepare_responses_input(
            messages, state=state, provider=provider, model=model,
            preserve_reasoning=preserve_reasoning,
        )
        body: dict[str, Any] = {
            "model": model,
            "instructions": instructions or None,
            "input": items,
            "store": False,
            "stream": False,
        }
        if tools:
            body["tools"] = convert_tools(tools)
            body["tool_choice"] = tool_choice or "auto"
        return PreparedResponsesRequest(body, replayed)

    def add_compaction(
        self, body: dict[str, Any], context_window_tokens: int | None, max_output_tokens: int,
    ) -> None:
        threshold = resolve_compact_threshold(context_window_tokens, max_output_tokens)
        if self.native_compaction_available and threshold is not None:
            body["context_management"] = [{"type": "compaction", "compact_threshold": threshold}]

    async def compact_before_request(
        self,
        body: dict[str, Any],
        *,
        provider: str,
        model: str,
        state: ProviderConversationState,
        context_window_tokens: int | None,
        max_output_tokens: int,
        input_budget: int | None,
        send: Callable[[dict[str, Any]], Awaitable[LLMResponse]],
    ) -> tuple[ProviderConversationState, ProviderConversationState] | None:
        """Return resumable and summary-only states, keeping pending tool pairs intact."""
        threshold = resolve_compact_threshold(context_window_tokens, max_output_tokens)
        if input_budget is None and (
            threshold is None or responses_state_context_tokens(state) < threshold
        ):
            return None
        history = responses_state_items(state) or []
        items = cast(list[dict[str, Any]], body["input"])
        pending = items[len(history):]
        history, delta = split_compaction_input(history, pending)
        try:
            compacted = await send({**body, "input": [*history, {"type": "compaction_trigger"}]})
            compact_items = responses_compaction_items(compacted)
        except Exception as exc:
            if is_compaction_compatibility_error(exc):
                self.native_compaction_available = False
            if input_budget is not None:
                # Required compaction cannot fall through to the original oversized request.
                raise
            logger.warning(
                "Responses trigger compaction unavailable; continuing without it "
                "(type={} status={} disabled={})",
                type(exc).__name__, getattr(exc, "status_code", None),
                not self.native_compaction_available,
            )
            return None

        # Calls paired with pending outputs belong to the reusable prefix; the
        # Chat-style pending delta is kept separately and converted exactly once.
        relocated_calls = delta[:len(delta) - len(pending)]
        prefix = [*retained_compaction_messages(history), *compact_items, *relocated_calls]
        body["input"] = [*prefix, *pending]
        continuation = build_responses_state(
            provider=provider, model=model, input_items=prefix, output_items=[],
        ).with_pending_messages(state.pending_messages)
        # Compaction usage measures the old input, not the retained prefix.
        continuation.payload["context_tokens"] = await asyncio.to_thread(estimate_prompt_tokens, [{
            "role": "user", "content": json.dumps({**body, "input": prefix}, ensure_ascii=False),
        }])
        continuation.payload["context_tokens_source"] = "estimated"
        summary = build_responses_compaction_state(
            provider=provider, model=model, output_items=compact_items,
        )
        assert summary is not None  # Validated by responses_compaction_items above.
        return continuation, summary

    @staticmethod
    async def consume(
        events: AsyncIterable[dict[str, Any]],
        *,
        provider: str | None = None,
        body: dict[str, Any] | None = None,
        capture: ResponsesStreamCapture | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_response_event: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> LLMResponse:
        capture = capture if capture is not None else ResponsesStreamCapture()
        content, tools, finish, usage, reasoning = await consume_responses_events(
            events, on_content_delta=on_content_delta, on_tool_call_delta=on_tool_call_delta,
            on_reasoning_delta=on_thinking_delta, on_response_event=on_response_event,
            capture=capture,
        )
        result = LLMResponse(
            content=content, tool_calls=tools, finish_reason=finish,
            usage=usage, reasoning_content=reasoning,
        )
        if capture.completed and provider is not None and body is not None:
            attach_responses_state(
                result, provider=provider, model=str(body.get("model") or ""),
                input_items=cast(list[dict[str, Any]], body.get("input") or []),
                output_items=capture.output_items,
            )
        return result

    @staticmethod
    async def sse_request(
        url: str,
        headers: dict[str, str],
        body: dict[str, Any],
        *,
        error_factory: Callable[[int, httpx.Headers, str], Exception],
        provider: str | None = None,
        verify: ssl.SSLContext | bool | None = None,
        proxy: str | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_response_event: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> LLMResponse:
        options: dict[str, Any] = {"timeout": resolve_stream_idle_timeout_s()}
        body = await prepare_inline_images(body)
        if verify is not None:
            options["verify"] = verify
        if proxy:
            options.update(proxy=proxy, trust_env=False)
        async with httpx.AsyncClient(**options) as client:
            async with client.stream("POST", url, headers=headers, json=body) as response:
                if response.status_code != 200:
                    raw = (await response.aread()).decode("utf-8", "ignore")
                    raise error_factory(response.status_code, response.headers, raw)
                return await ResponsesBackend.consume(
                    iter_sse(response), provider=provider, body=body,
                    on_content_delta=on_content_delta, on_thinking_delta=on_thinking_delta,
                    on_tool_call_delta=on_tool_call_delta, on_response_event=on_response_event,
                )

    async def sdk_request(
        self,
        client: Any,
        body: dict[str, Any],
        *,
        provider: str,
        extra_headers: dict[str, str] | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> LLMResponse:
        options: dict[str, Any] = {}
        body = await prepare_inline_images(body)
        if extra_headers is not None:
            options["extra_headers"] = extra_headers
        idle_timeout = resolve_stream_idle_timeout_s()
        if body.get("stream"):
            options["timeout"] = idle_timeout
        sdk_body, sdk_extra_body = _partition_sdk_body(client.responses.create, body)
        if sdk_extra_body:
            options["extra_body"] = sdk_extra_body
        try:
            response = await client.responses.create(**sdk_body, **options)
        except Exception as exc:
            if "context_management" not in body or not is_compaction_compatibility_error(exc):
                raise
            self.native_compaction_available = False
            body.pop("context_management")
            retry_extra_body = {
                key: value for key, value in sdk_extra_body.items() if key != "context_management"
            }
            if retry_extra_body:
                options["extra_body"] = retry_extra_body
            else:
                options.pop("extra_body", None)
            logger.warning(
                "Responses server compaction unsupported; disabled for {} (status={})",
                provider, getattr(exc, "status_code", None),
            )
            response = await client.responses.create(**sdk_body, **options)
        if not body.get("stream"):
            return parse_response_output(
                response, state_provider=provider, state_model=str(body["model"]),
                state_input_items=cast(list[dict[str, Any]], body["input"]),
            )

        async def timed_events() -> AsyncIterable[dict[str, Any]]:
            events = iter_sdk_events(response).__aiter__()
            while True:
                try:
                    yield await asyncio.wait_for(anext(events), idle_timeout)
                except StopAsyncIteration:
                    return

        async with response:
            result = await self.consume(
                timed_events(), provider=provider, body=body,
                on_content_delta=on_content_delta, on_thinking_delta=on_thinking_delta,
                on_tool_call_delta=on_tool_call_delta,
            )
        result.content = result.content or None
        return result
