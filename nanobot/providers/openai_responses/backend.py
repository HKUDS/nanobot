from __future__ import annotations

import asyncio
import json
import ssl
import weakref
from collections import OrderedDict
from collections.abc import AsyncIterable, Awaitable, Callable
from dataclasses import dataclass
from http.cookiejar import CookieJar, DefaultCookiePolicy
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
    beta_header: str | None = None
    max_sessions: int = 32


@dataclass(slots=True)
class PreparedResponsesRequest:
    body: dict[str, Any]
    replayed: bool


_REAL_ASYNC_CLIENT = httpx.AsyncClient
_HTTPPoolKey = tuple[int, ssl.SSLContext | bool | None, str | None]


class ResponsesBackend:
    def __init__(self, *, websocket_options: ResponsesWebSocketOptions | None = None) -> None:
        self.native_compaction_available = True
        self.websocket_options = websocket_options
        self._sessions: OrderedDict[str, ResponsesWebSocketSession] = OrderedDict()
        self._sessions_lock = asyncio.Lock()
        self._http_clients: dict[
            _HTTPPoolKey,
            tuple[weakref.ref[asyncio.AbstractEventLoop], httpx.AsyncClient],
        ] = {}

    async def aclose(self) -> None:
        sessions = list(self._sessions.values())
        self._sessions.clear()
        current_loop = asyncio.get_running_loop()
        clients = [
            client
            for owner_ref, client in self._http_clients.values()
            if not client.is_closed and owner_ref() is current_loop
        ]
        self._http_clients.clear()
        await asyncio.gather(
            *(session.aclose() for session in sessions),
            *(client.aclose() for client in clients),
        )

    def _get_http_client(
        self,
        *,
        verify: ssl.SSLContext | bool | None = None,
        proxy: str | None = None,
    ) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        stale = [
            key
            for key, (owner_ref, client) in self._http_clients.items()
            if (owner := owner_ref()) is None or owner.is_closed() or client.is_closed
        ]
        for key in stale:
            self._http_clients.pop(key, None)
        normalized_proxy = proxy or None
        key: _HTTPPoolKey = (id(loop), verify, normalized_proxy)
        entry = self._http_clients.get(key)
        if entry is not None:
            owner_ref, client = entry
            if owner_ref() is loop and not client.is_closed:
                return client
            self._http_clients.pop(key, None)
        options: dict[str, Any] = {
            "cookies": CookieJar(policy=DefaultCookiePolicy(allowed_domains=())),
        }
        if verify is not None:
            options["verify"] = verify
        if normalized_proxy:
            options.update(proxy=normalized_proxy, trust_env=False)
        client = httpx.AsyncClient(**options)
        self._http_clients[key] = (weakref.ref(loop), client)
        return client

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
        timeout_s: float,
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
            session.active_requests += 1
        try:
            return await session.request(
                url, headers, body, provider=provider, verify=verify, proxy=proxy, timeout_s=timeout_s,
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
        should_retry: Callable[[Exception], bool],
        send: Callable[[dict[str, Any]], Awaitable[LLMResponse]],
    ) -> tuple[ProviderConversationState, ProviderConversationState] | None:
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
            if input_budget is not None or (self.native_compaction_available and should_retry(exc)):
                raise
            logger.warning(
                "Responses trigger compaction unavailable; continuing without it "
                "(type={} status={} disabled={})",
                type(exc).__name__, getattr(exc, "status_code", None),
                not self.native_compaction_available,
            )
            return None

        relocated_calls = delta[:len(delta) - len(pending)]
        prefix = [*retained_compaction_messages(history), *compact_items, *relocated_calls]
        body["input"] = [*prefix, *pending]
        continuation = build_responses_state(
            provider=provider, model=model, input_items=prefix, output_items=[],
        ).with_pending_messages(state.pending_messages)
        continuation.payload["context_tokens"] = await asyncio.to_thread(estimate_prompt_tokens, [{
            "role": "user", "content": json.dumps({**body, "input": prefix}, ensure_ascii=False),
        }])
        continuation.payload["context_tokens_source"] = "estimated"
        summary = build_responses_compaction_state(
            provider=provider, model=model, output_items=compact_items,
        )
        assert summary is not None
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
    async def _stream_sse_request(
        client: httpx.AsyncClient,
        url: str,
        headers: dict[str, str],
        body: dict[str, Any],
        *,
        error_factory: Callable[[int, httpx.Headers, str], Exception],
        timeout: float | None = None,
        drain_for_keepalive: bool = False,
        provider: str | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_response_event: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> LLMResponse:
        if timeout is None:
            stream = client.stream("POST", url, headers=headers, json=body)
        else:
            stream = client.stream("POST", url, headers=headers, json=body, timeout=timeout)
        async with stream as response:
            if response.status_code != 200:
                raw = (await response.aread()).decode("utf-8", "ignore")
                raise error_factory(response.status_code, response.headers, raw)
            events = iter_sse(response)
            try:
                result = await ResponsesBackend.consume(
                    events, provider=provider, body=body,
                    on_content_delta=on_content_delta, on_thinking_delta=on_thinking_delta,
                    on_tool_call_delta=on_tool_call_delta, on_response_event=on_response_event,
                )
                if drain_for_keepalive:
                    # consume() stops at the terminal SSE event before httpx observes EOF,
                    # which would otherwise force httpcore to close the connection instead of
                    # returning it to the keep-alive pool.
                    try:
                        async with asyncio.timeout(0.05):
                            async for _ in events:
                                pass
                    except (TimeoutError, httpx.HTTPError, OSError):
                        pass
                return result
            finally:
                await events.aclose()

    @staticmethod
    async def sse_request(
        url: str,
        headers: dict[str, str],
        body: dict[str, Any],
        *,
        error_factory: Callable[[int, httpx.Headers, str], Exception],
        timeout_s: float | None = None,
        provider: str | None = None,
        verify: ssl.SSLContext | bool | None = None,
        proxy: str | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_response_event: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> LLMResponse:
        idle_timeout = resolve_stream_idle_timeout_s() if timeout_s is None else timeout_s
        options: dict[str, Any] = {"timeout": idle_timeout}
        body = await prepare_inline_images(body)
        if verify is not None:
            options["verify"] = verify
        if proxy:
            options.update(proxy=proxy, trust_env=False)
        async with httpx.AsyncClient(**options) as client:
            return await ResponsesBackend._stream_sse_request(
                client, url, headers, body, error_factory=error_factory,
                provider=provider, on_content_delta=on_content_delta,
                on_thinking_delta=on_thinking_delta,
                on_tool_call_delta=on_tool_call_delta,
                on_response_event=on_response_event,
            )

    async def send_sse_request(
        self,
        url: str,
        headers: dict[str, str],
        body: dict[str, Any],
        *,
        error_factory: Callable[[int, httpx.Headers, str], Exception],
        timeout_s: float | None = None,
        provider: str | None = None,
        verify: ssl.SSLContext | bool | None = None,
        proxy: str | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
        on_response_event: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> LLMResponse:
        if httpx.AsyncClient is not _REAL_ASYNC_CLIENT:
            return await ResponsesBackend.sse_request(
                url, headers, body, error_factory=error_factory, timeout_s=timeout_s,
                provider=provider, verify=verify, proxy=proxy,
                on_content_delta=on_content_delta, on_thinking_delta=on_thinking_delta,
                on_tool_call_delta=on_tool_call_delta, on_response_event=on_response_event,
            )
        idle_timeout = resolve_stream_idle_timeout_s() if timeout_s is None else timeout_s
        body = await prepare_inline_images(body)
        client = self._get_http_client(verify=verify, proxy=proxy)
        return await ResponsesBackend._stream_sse_request(
            client, url, headers, body, error_factory=error_factory, timeout=idle_timeout,
            drain_for_keepalive=True, provider=provider, on_content_delta=on_content_delta,
            on_thinking_delta=on_thinking_delta,
            on_tool_call_delta=on_tool_call_delta,
            on_response_event=on_response_event,
        )

    async def sdk_request(
        self,
        client: Any,
        body: dict[str, Any],
        *,
        provider: str,
        extra_headers: dict[str, str] | None = None,
        timeout_s: float | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> LLMResponse:
        options: dict[str, Any] = {}
        body = await prepare_inline_images(body)
        if extra_headers is not None:
            options["extra_headers"] = extra_headers
        idle_timeout = resolve_stream_idle_timeout_s() if timeout_s is None else timeout_s
        if timeout_s is not None:
            options["timeout"] = httpx.Timeout(timeout_s, connect=min(timeout_s, 60.0))
        elif body.get("stream"):
            options["timeout"] = idle_timeout
        sdk_body = dict(body)
        # Older OpenAI SDKs accept context_management through extra_body but not as a keyword.
        if "context_management" in sdk_body:
            options["extra_body"] = {"context_management": sdk_body.pop("context_management")}
        try:
            response = await client.responses.create(**sdk_body, **options)
        except Exception as exc:
            if "context_management" not in body or not is_compaction_compatibility_error(exc):
                raise
            self.native_compaction_available = False
            body.pop("context_management")
            options.pop("extra_body")
            logger.warning(
                "Responses server compaction unsupported; disabled for {} (status={})",
                provider, getattr(exc, "status_code", None),
            )
            response = await client.responses.create(**body, **options)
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
