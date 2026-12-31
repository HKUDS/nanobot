import asyncio
import importlib.util
import json
import os
import subprocess
import sys
import textwrap
import weakref
from collections.abc import AsyncIterator, Awaitable, Callable
from unittest.mock import Mock, patch

import httpx
import openai
import pytest
from agent.runner_helpers import failed_test_consolidator
from loguru import logger
from openai import AsyncOpenAI

from nanobot.agent.hook import AgentHook
from nanobot.agent.memory import ArchiveError, MemoryArchiver, MemoryStore
from nanobot.agent.runner import AgentRunner, AgentRunSpec
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.config.schema import ModelPresetConfig
from nanobot.providers.azure_openai_provider import AzureOpenAIProvider
from nanobot.providers.base import LLMProvider, LLMResponse, RetryBudget, ToolCallRequest
from nanobot.providers.fallback_provider import FallbackProvider
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import ModelAPICapabilities, find_by_name
from nanobot.utils.llm_runtime import LLMRuntime


class _EventStream(httpx.AsyncByteStream):
    def __init__(
        self, events: list[dict], *, stall_at: int | None = None, event_delay: float = 0,
    ) -> None:
        self.events = events
        self.stall_at = stall_at
        self.event_delay = event_delay
        self.sleep: Callable[[float], Awaitable[None]] = asyncio.sleep
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for index, event in enumerate(self.events):
            if index == self.stall_at:
                await asyncio.Event().wait()
            if self.event_delay:
                await self.sleep(self.event_delay)
            yield f"data: {json.dumps(event)}\n\n".encode()

    async def aclose(self) -> None:
        self.closed = True


def _events(api: str, kind: str, *, count: int = 8) -> list[dict]:
    if api == "chat":
        deltas = {
            "content": {"content": "a"},
            "reasoning": {"reasoning_content": "thinking"},
            "tool": {"tool_calls": [{"index": 0, "function": {"arguments": " "}}]},
            "metadata": {},
        }
        return [
            {"choices": [{"index": 0, "delta": deltas[kind], "finish_reason": None}]}
            for _ in range(count)
        ] + [{"choices": [{"index": 0, "delta": {"content": "done"}, "finish_reason": "stop"}]}]
    event_types = {
        "content": "response.output_text.delta",
        "reasoning": "response.reasoning_summary_text.delta",
        "tool": "response.function_call_arguments.delta",
        "metadata": "response.in_progress",
    }
    return [
        {"type": event_types[kind], "delta": " ", "item_id": "item", "output_index": 0}
        for _ in range(count)
    ] + [{"type": "response.output_text.delta", "delta": "done"}, {
        "type": "response.completed",
        "response": {
            "id": "response",
            "status": "completed",
            "output": [{
                "id": "message", "type": "message", "role": "assistant",
                "content": [{"type": "output_text", "text": "done"}],
            }],
            "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
        },
    }]


@pytest.fixture
async def make_provider(monkeypatch):
    clients = []

    async def make(
        api: str, kind: str, *, stall_at: int | None = None,
        event_delay: float = 0, idle_timeout: float = 5, event_count: int = 8,
    ):
        monkeypatch.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", str(idle_timeout))
        stream = _EventStream(_events(api, kind, count=event_count), stall_at=stall_at, event_delay=event_delay)

        def handler(request: httpx.Request) -> httpx.Response:
            assert json.loads(request.content)["stream"] is True
            assert request.extensions["timeout"]["read"] == idle_timeout
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=stream)

        client = AsyncOpenAI(
            api_key="test", max_retries=0,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)),
        )
        clients.append(client)
        if api == "azure":
            with patch("nanobot.providers.azure_openai_provider.AsyncOpenAI", return_value=client):
                provider = AzureOpenAIProvider(api_key="test", api_base="https://example.com")
        else:
            provider = OpenAICompatProvider(
                api_key="test", default_model="gpt-5.2",
                spec=find_by_name("openai"),
                model_api=ModelAPICapabilities(("chat_completions",), "chat_completions") if api == "chat" else ModelAPICapabilities(("responses",), "responses"),
            )
        provider._client = client
        provider._CHAT_RETRY_DELAYS = ()
        return provider, stream

    yield make
    for client in clients:
        await client.close()


def _chat_event(delta=None, *, finish=None, usage=None):
    event = {
        "id": "synthetic", "object": "chat.completion.chunk", "created": 0,
        "model": "synthetic", "choices": [],
    }
    if delta is not None:
        event["choices"] = [{"index": 0, "delta": delta, "finish_reason": finish}]
    if usage is not None:
        event["usage"] = usage
    return event


def _bad_chat_event(kind):
    if kind == "usage":
        return _chat_event(usage={"prompt_tokens": "invalid", "completion_tokens": 1, "total_tokens": 2})
    return _chat_event({"tool_calls": [{
        "index": [0], "id": "bad", "type": "function",
        "function": {"name": "bad_tool", "arguments": "{}"},
    }]})


class _ControlledChatStream(_EventStream):
    def __init__(self, events, *, disconnect=False, pause_at=None, close_error=None):
        super().__init__(events)
        self.disconnect = disconnect
        self.pause_at = pause_at
        self.close_error = close_error
        self.reached_pause = asyncio.Event()
        self.release = asyncio.Event()
        self.sent = 0
        self.close_calls = 0

    async def aclose(self):
        self.close_calls += 1
        self.closed = True
        if self.close_error is not None:
            raise self.close_error

    async def __aiter__(self):
        for index, event in enumerate(self.events):
            if index == self.pause_at:
                self.reached_pause.set()
                await self.release.wait()
            self.sent += 1
            yield f"data: {json.dumps(event)}\n\n".encode()
        if self.disconnect:
            raise ConnectionError("synthetic connection lost")
        yield b"data: [DONE]\n\n"


@pytest.fixture
async def chat_sdk():
    clients = []

    def make(responses):
        requests = []

        def handler(request):
            requests.append(request)
            response = responses[len(requests) - 1]
            if isinstance(response, dict):
                assert not json.loads(request.content).get("stream")
                return httpx.Response(200, json=response)
            assert json.loads(request.content)["stream"] is True
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=response)

        client = AsyncOpenAI(
            api_key="synthetic", base_url="https://synthetic.invalid/v1", max_retries=0,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)),
        )
        clients.append(client)
        provider = OpenAICompatProvider(
            api_key="synthetic", default_model="synthetic",
            model_api=ModelAPICapabilities(("chat_completions",), "chat_completions"),
        )
        provider._client = client
        provider._CHAT_RETRY_DELAYS = (0,)
        return provider, requests

    yield make
    for client in clients:
        await client.close()


@pytest.fixture
def cleanup_warnings():
    messages = []
    sink = logger.add(messages.append, format="{message}", level="WARNING")
    try:
        yield messages
    finally:
        logger.remove(sink)


def _require_minimum_sdk_for_iterator_close_failure():
    if openai.__version__ != "2.8.0":
        pytest.skip("this regression targets the 2.8.0 SDK's caller-owned close")


async def test_silent_stream_idle_timeout_and_eof_handling(make_provider, monkeypatch):
    apis = ("chat", "responses", "azure")
    kinds = ("content", "reasoning", "tool", "metadata")

    for api in apis:
        for kind in kinds:
            with monkeypatch.context() as mp:
                provider, stream = await make_provider(api, kind, event_delay=0.05, idle_timeout=0.3)
                loop = asyncio.get_running_loop()
                started_at = now = loop.time()
                mp.setattr(loop, "time", lambda: now)

                async def advance_time(delay: float) -> None:
                    nonlocal now
                    now += delay
                    await asyncio.sleep(0)

                stream.sleep = advance_time
                response = await provider.chat_stream_with_retry([{"role": "user", "content": "work"}])
                assert now - started_at > 0.3, (api, kind)
                assert response.finish_reason == "stop", (api, kind)
                assert response.content is not None and response.content.strip().endswith("done"), (api, kind)
                assert stream.closed, (api, kind)

    for api in apis:
        for stall_at in (0, 2):
            provider, stream = await make_provider(api, "reasoning", stall_at=stall_at, idle_timeout=0.04)
            response = await asyncio.wait_for(
                provider.chat_stream_with_retry([{"role": "user", "content": "work"}]),
                timeout=2,
            )
            assert response.finish_reason == "error", (api, stall_at)
            assert response.error_kind == "timeout", (api, stall_at)
            assert stream.closed, (api, stall_at)

    for api in apis:
        for kind in kinds:
            provider, stream = await make_provider(api, kind)
            stream.events.pop()

            response = await provider.chat_stream_with_retry([{"role": "user", "content": "work"}])
            assert response.finish_reason == "error", (api, kind)
            assert response.error_kind == "connection", (api, kind)
            assert not response.should_execute_tools, (api, kind)
            assert stream.closed, (api, kind)


async def test_archive_stream_failure_and_retry_budget(make_provider, chat_sdk, tmp_path):
    for api in ("chat", "responses", "azure"):
        case_dir = tmp_path / f"truncated_{api}"
        case_dir.mkdir()
        provider, stream = await make_provider(api, "content")
        stream.events.pop()
        provider._CHAT_RETRY_DELAYS = (0,)
        calls = []
        provider.set_llm_call_observer(calls.append)
        store = MemoryStore(case_dir)
        archiver = MemoryArchiver(store)
        messages = [{"role": "user", "content": "Mandatory constraint: PRESERVE_AUDIT_LOGS."}]

        with pytest.raises(RuntimeError):
            await archiver.archive(
                messages,
                runtime=LLMRuntime.capture(provider, "gpt-5.2", context_window_tokens=128_000),
                session_key="cli:archive",
                history=messages,
                request_tools=[],
            )

        assert len(calls) == 2, api
        assert all(call.finish_reason == "error" and call.error_kind == "connection" for call in calls), api
        assert store.read_unprocessed_history(since_cursor=0) == [], api
        assert stream.closed, api

    active_dir = tmp_path / "active_failover"
    active_dir.mkdir()
    primary, requests = chat_sdk([
        _ControlledChatStream([_chat_event({"content": " "}, finish="stop")]),
        _ControlledChatStream([], disconnect=True),
        _ControlledChatStream([], disconnect=True),
    ])
    primary._CHAT_RETRY_DELAYS = (0, 0, 0)
    fallback = Mock()
    chain = FallbackProvider(primary, [ModelPresetConfig(model="backup")], fallback)
    store = MemoryStore(active_dir)
    archiver = MemoryArchiver(store)
    messages = [{"role": "user", "content": "Keep the receipts."}]

    with pytest.raises(ArchiveError, match="did not complete"):
        await archiver.archive(
            messages, history=messages, session_key="cli:active", request_tools=[],
            runtime=LLMRuntime.capture(chain, "gpt-5.2", context_window_tokens=128_000),
            retry_budget=RetryBudget(2),
        )

    assert len(requests) == 3
    fallback.assert_not_called()
    assert store.read_unprocessed_history(0) == []


async def test_runner_streaming_and_chat_only_timeouts(make_provider, monkeypatch):
    for show_deltas in (False, True):
        with monkeypatch.context() as mp:
            mp.setenv("NANOBOT_LLM_TIMEOUT_S", "0.01")
            provider, _ = await make_provider("chat", "reasoning", event_delay=0.015, event_count=3)
            content_deltas: list[str] = []

            class Hook(AgentHook):
                def wants_streaming(self):
                    return show_deltas

                async def on_stream(self, context, delta):
                    content_deltas.append(delta)

            result = await AgentRunner().run(AgentRunSpec(
                initial_messages=[{"role": "user", "content": "work"}],
                tools=ToolRegistry(),
                runtime=LLMRuntime.capture(provider, "gpt-5.2", context_window_tokens=128_000),
                max_iterations=1, max_tool_result_chars=1_000, hook=Hook(),
                consolidate_history=failed_test_consolidator,
            ))
            assert result.stop_reason == "completed", show_deltas
            assert result.final_content == "done", show_deltas
            assert content_deltas == (["done"] if show_deltas else []), show_deltas

    for finalize in (False, True):
        with monkeypatch.context() as mp:
            mp.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "0.02")

            class ChatOnlyProvider(LLMProvider):
                _CHAT_RETRY_DELAYS = ()

                def __init__(self):
                    super().__init__(provider_name="test")
                    self.calls = 0

                def get_default_model(self):
                    return "test"

                async def chat(self, **kwargs):
                    self.calls += 1
                    if finalize and self.calls == 1:
                        return LLMResponse(
                            content=None, finish_reason="tool_calls",
                            tool_calls=[ToolCallRequest(id="call", name="missing", arguments={})],
                        )
                    await asyncio.Event().wait()

            provider = ChatOnlyProvider()
            result = await asyncio.wait_for(AgentRunner().run(AgentRunSpec(
                initial_messages=[{"role": "user", "content": "work"}],
                tools=ToolRegistry(),
                runtime=LLMRuntime.capture(provider, "test", context_window_tokens=128_000),
                max_iterations=1, max_tool_result_chars=1_000,
                consolidate_history=failed_test_consolidator,
                max_iterations_message="Tool budget exhausted.",
            )), timeout=1)
            assert provider.calls == (2 if finalize else 1), finalize
            assert result.stop_reason == ("max_iterations" if finalize else "error"), finalize
            if finalize:
                assert result.final_content == "Tool budget exhausted."


async def test_chat_sdk_stream_parsing_deltas_and_chunk_gc(chat_sdk, monkeypatch):
    stream = _ControlledChatStream([
        _chat_event({
            "content": "hello ", "reasoning_content": "think ",
            "tool_calls": [{
                "id": "call_1", "type": "function",
                "function": {"name": "write_file", "arguments": '{"path":', "vendor_fn": "f"},
                "extra_content": {"google": {"thought_signature": "signed"}},
                "vendor_call": "c",
            }],
        }),
        _chat_event({"tool_calls": [{"id": "call_2", "function": {"name": "read_file", "arguments": '{"path":'}}]}),
        _chat_event({
            "content": "world", "reasoning": "more",
            "tool_calls": [{"function": {"arguments": '"a.txt"}'}}, {"function": {"arguments": '"b.txt"}'}}],
        }),
        _chat_event({"tool_calls": [{
            "index": 2, "id": "call_1", "type": "function",
            "function": {"name": "read_file", "arguments": '{"path":"b.txt"}'},
        }]}),
        _chat_event({}, finish="tool_calls"),
        _chat_event(usage={
            "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 16,
            "prompt_tokens_details": {"cached_tokens": 3},
        }),
    ])
    provider, requests = chat_sdk([stream])
    callbacks: list[tuple[str, object]] = []

    async def content(value):
        callbacks.append(("content", value))

    async def thinking(value):
        callbacks.append(("thinking", value))

    async def tool(value):
        callbacks.append(("tool", value))

    result = await provider.chat_stream(
        [{"role": "user", "content": "work"}], on_content_delta=content,
        on_thinking_delta=thinking, on_tool_call_delta=tool,
    )
    assert callbacks == [
        ("thinking", "think "), ("content", "hello "),
        ("tool", {"index": 0, "call_id": "call_1", "name": "write_file", "arguments_delta": '{"path":'}),
        ("tool", {"index": 1, "call_id": "call_2", "name": "read_file", "arguments_delta": '{"path":'}),
        ("thinking", "more"), ("content", "world"),
        ("tool", {"index": 0, "call_id": "", "name": "", "arguments_delta": '"a.txt"}'}),
        ("tool", {"index": 1, "call_id": "", "name": "", "arguments_delta": '"b.txt"}'}),
        ("tool", {"index": 2, "call_id": "call_1", "name": "read_file", "arguments_delta": '{"path":"b.txt"}'}),
    ]
    assert len(requests) == 1 and stream.closed
    assert result.finish_reason == "tool_calls"
    assert result.content == "hello world" and result.reasoning_content == "think more"
    assert result.usage is not None
    assert (result.usage.input_tokens, result.usage.output_tokens, result.usage.total_tokens) == (10, 5, 16)
    assert result.usage.cache_read_tokens == 3
    first, second, duplicate = result.tool_calls
    assert (first.id, first.name, first.arguments) == ("call_1", "write_file", {"path": "a.txt"})
    assert first.extra_content == {"google": {"thought_signature": "signed"}}
    assert first.provider_specific_fields == {"vendor_call": "c"}
    assert first.function_provider_specific_fields == {"vendor_fn": "f"}
    assert (second.id, second.name, second.arguments) == ("call_2", "read_file", {"path": "b.txt"})
    assert duplicate.id and duplicate.id not in {first.id, second.id}
    assert (duplicate.name, duplicate.arguments) == ("read_file", {"path": "b.txt"})

    stream = _ControlledChatStream([
        _chat_event({
            "content": [
                {"type": "thinking", "thinking": [{"type": "text", "text": "ponder"}]},
                {"type": "text", "text": "hello"},
            ],
            "function_call": {"name": "old_tool", "arguments": '{"n":'},
        }),
        _chat_event({"function_call": {"arguments": "1}"}}, finish="function_call"),
        _chat_event(usage={"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6}),
    ])
    provider, _ = chat_sdk([stream])
    callbacks = []
    result = await provider.chat_stream(
        [{"role": "user", "content": "work"}], on_content_delta=content,
        on_thinking_delta=thinking, on_tool_call_delta=tool,
    )
    assert callbacks == [
        ("thinking", "ponder"), ("content", "hello"),
        ("tool", {"index": 0, "call_id": "", "name": "old_tool", "arguments_delta": '{"n":'}),
        ("tool", {"index": 0, "call_id": "", "name": "", "arguments_delta": "1}"}),
    ]
    assert result.finish_reason == "function_call" and result.content == "hello"
    assert result.reasoning_content == "ponder"
    assert len(result.tool_calls) == 1
    assert result.tool_calls[0].name == "old_tool" and result.tool_calls[0].arguments == {"n": 1}
    assert result.usage is not None and result.usage.total_tokens == 6
    assert stream.closed

    for bad in (False, True):
        with monkeypatch.context() as mp:
            stream = _ControlledChatStream([
                _chat_event({"content": "first"}),
                _bad_chat_event("usage") if bad else _chat_event({"content": "second"}),
                _chat_event({"content": "third"}), _chat_event({"content": "fourth"}),
                _chat_event({}, finish="stop", usage={
                    "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15,
                }),
            ])
            provider, _ = chat_sdk([stream])
            references: list[weakref.ref] = []
            released: list[bool] = []
            deltas: list[str] = []
            original_add = OpenAICompatProvider._ChatStreamAccumulator.add

            class Lifetime:
                pass

            def track_add(accumulator, chunk, *args, _refs=references, _orig=original_add):
                if isinstance(chunk, dict):
                    chunk["_lifetime"] = Lifetime()
                    _refs.append(weakref.ref(chunk["_lifetime"]))
                else:
                    _refs.append(weakref.ref(chunk))
                _orig(accumulator, chunk, *args)

            mp.setattr(OpenAICompatProvider._ChatStreamAccumulator, "add", track_add)

            async def on_content(value, _deltas=deltas, _released=released, _refs=references):
                _deltas.append(value)
                if value == "fourth":
                    _released.extend(ref() is None for ref in _refs[:2])

            result = await provider.chat_stream(
                [{"role": "user", "content": "work"}], on_content_delta=on_content,
            )
            assert released == [True, True], bad
            assert deltas == (["first", "third", "fourth"] if bad else ["first", "second", "third", "fourth"]), bad
            assert result.finish_reason == ("error" if bad else "stop"), bad
            if not bad:
                assert result.content == "".join(deltas)
                assert result.usage is not None and result.usage.total_tokens == 15
            assert stream.closed, bad


@pytest.mark.parametrize("reason", ["insufficient_system_resource", "aborted"])
async def test_deepseek_interruption_is_not_a_completed_chat(chat_sdk, reason):
    partial = {"content": "partial reply", "tool_calls": [{
        "index": 0, "id": "call_1", "type": "function",
        "function": {"name": "write_file", "arguments": '{"path":"unfinished'},
    }]}
    usage = {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}
    stream = _EventStream([_chat_event(partial), _chat_event({}, finish=reason), _chat_event(usage=usage)])
    provider, requests = chat_sdk([stream])
    response = {"choices": [{"message": partial, "finish_reason": reason}], "usage": usage}
    assert provider._parse(response).finish_reason == reason  # Not a DeepSeek provider.
    provider._spec = find_by_name("deepseek")
    streamed = await provider.chat_stream_with_retry(messages=[{"role": "user", "content": "work"}])
    assert len(requests) == 1
    parsed = provider._parse(response)
    assert parsed.error_should_retry is (reason == "insufficient_system_resource")
    assert streamed.error_should_retry is False
    for result in (parsed, streamed):
        assert result.finish_reason == "error" and result.error_code == reason
        assert "partial reply" not in result.content
        assert not result.tool_calls
        assert result.usage.total_tokens == 7
        assert result.preserve_provider_state_on_error
        assert LLMProvider.public_error_kind(result) == "server"


@pytest.mark.parametrize(("code", "recorded"), [
    ("invalid_prompt", [("error", 7)]),
    ("server_error", [("error", 7), ("stop", 7)]),
])
async def test_deepseek_failed_response_keeps_reported_usage(chat_sdk, code, recorded):
    usage = {"input_tokens": 5, "output_tokens": 2, "total_tokens": 7}
    provider, requests = chat_sdk([
        _EventStream([{"type": "response.failed", "response": {
            "status": "failed", "error": {"code": code, "message": "failed"}, "usage": usage,
        }}]),
        _EventStream([{"type": "response.completed", "response": {
            "status": "completed", "output": [], "usage": usage,
        }}]),
    ])
    provider._spec = find_by_name("deepseek")
    provider._preset_model_api = ModelAPICapabilities(("responses",), "responses")
    calls = []
    provider.set_llm_call_observer(calls.append)
    result = await provider.chat_stream_with_retry(messages=[{"role": "user", "content": "work"}])
    assert all(request.url.path.endswith("/responses") for request in requests)
    assert [(call.finish_reason, call.usage and call.usage.total_tokens) for call in calls] == recorded
    assert result.usage.total_tokens == 7


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("reason", ["insufficient_system_resource", "aborted"])
async def test_deepseek_interruption_retry_and_failover(chat_sdk, streaming, reason):
    def reply(finish, text):
        if streaming:
            return _EventStream([_chat_event({"content": text}, finish=finish)])
        return {"choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": finish}]}

    primary, attempts = chat_sdk([reply(reason, "" if streaming else "partial") for _ in range(2)])
    primary._spec = find_by_name("deepseek")
    backup, failovers = chat_sdk([reply("stop", "recovered")])
    chain = FallbackProvider(primary, [ModelPresetConfig(model="backup")], Mock(return_value=backup))
    call = chain.chat_stream_with_retry if streaming else chain.chat_with_retry
    result = await call([{"role": "user", "content": "work"}])
    if reason == "aborted":
        assert len(attempts) == 1 and not failovers
        assert result.finish_reason == "error" and result.error_code == reason
    else:
        assert len(attempts) == 2 and len(failovers) == 1
        assert result.is_fallback and result.content == "recovered"


@pytest.mark.parametrize("delta", [
    {"content": "partial"}, {"reasoning_content": "thinking"},
    {"tool_calls": [{"index": 0, "function": {"name": "read_file", "arguments": "{"}}]},
])
async def test_deepseek_overload_after_stream_output_never_replays(chat_sdk, delta):
    stream = _EventStream([_chat_event(delta), _chat_event({}, finish="insufficient_system_resource")])
    primary, attempts = chat_sdk([stream])
    primary._spec = find_by_name("deepseek")
    fallback = Mock()
    chain = FallbackProvider(primary, [ModelPresetConfig(model="backup")], fallback)
    seen = []

    async def collect(value):
        seen.append(value)

    result = await chain.chat_stream_with_retry(
        [{"role": "user", "content": "work"}],
        on_content_delta=collect, on_thinking_delta=collect, on_tool_call_delta=collect,
    )
    assert len(seen) == len(attempts) == 1
    fallback.assert_not_called()
    assert result.error_kind == "overloaded" and result.error_should_retry is False
    assert not result.tool_calls


async def test_chat_parse_failure_interruption_and_retry_precedence(chat_sdk):
    for first_bad in ("usage", "index"):
        other_bad = "index" if first_bad == "usage" else "usage"
        stream = _ControlledChatStream([
            _bad_chat_event(first_bad), _bad_chat_event(other_bad),
            _chat_event({
                "content": "later", "reasoning_content": "thought",
                "tool_calls": [{"index": 1, "id": "good", "type": "function",
                                "function": {"name": "tool", "arguments": "{}"}}],
            }),
            _chat_event({}, finish="stop"),
        ], pause_at=3)
        provider, _ = chat_sdk([stream])
        callbacks: list[tuple[str, object]] = []

        async def content(value, _cb=callbacks):
            _cb.append(("content", value))

        async def thinking(value, _cb=callbacks):
            _cb.append(("thinking", value))

        async def tool(value, _cb=callbacks):
            _cb.append(("tool", value))

        task = asyncio.create_task(provider.chat_stream(
            [{"role": "user", "content": "work"}], on_content_delta=content,
            on_thinking_delta=thinking, on_tool_call_delta=tool,
        ))
        try:
            await asyncio.wait_for(stream.reached_pause.wait(), timeout=1)
            assert not task.done(), first_bad
            assert callbacks == [
                ("tool", {"index": [0], "call_id": "bad", "name": "bad_tool", "arguments_delta": "{}"}),
                ("thinking", "thought"), ("content", "later"),
                ("tool", {"index": 1, "call_id": "good", "name": "tool", "arguments_delta": "{}"}),
            ], first_bad
            stream.release.set()
            result = await task
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

        assert result.finish_reason == "error", first_bad
        assert ("invalid literal" if first_bad == "usage" else "unhashable type") in result.content, first_bad
        assert stream.closed, first_bad

    for bad in ("usage", "index"):
        for interruption in ("disconnect", "eof", "disconnect-after-finish"):
            events = [_bad_chat_event(bad), _chat_event({"reasoning_content": "before retry"})]
            if interruption == "disconnect-after-finish":
                events.append(_chat_event({}, finish="stop"))
            first = _ControlledChatStream(events, disconnect=interruption != "eof")
            second = _ControlledChatStream([
                _chat_event({"content": "recovered"}), _chat_event({}, finish="stop"),
                _chat_event(usage={"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}),
            ])
            provider, requests = chat_sdk([first, second])
            thinking_deltas: list[str] = []
            content_deltas: list[str] = []

            async def on_thinking(value, _t=thinking_deltas):
                _t.append(value)

            async def on_content(value, _c=content_deltas):
                _c.append(value)

            result = await provider.chat_stream_with_retry(
                [{"role": "user", "content": "work"}],
                on_thinking_delta=on_thinking, on_content_delta=on_content,
            )
            case = (bad, interruption)
            assert len(requests) == 2, case
            assert thinking_deltas == ["before retry"], case
            assert content_deltas == ["recovered"], case
            assert result.finish_reason == "stop" and result.content == "recovered", case
            assert result.usage is not None and result.usage.total_tokens == 15, case
            assert first.closed and second.closed, case

    first = _ControlledChatStream([
        _bad_chat_event("usage"), _chat_event({"content": "already shown"}),
    ], disconnect=True)
    provider, requests = chat_sdk([first])
    shown: list[str] = []

    async def on_content_shown(value):
        shown.append(value)

    result = await provider.chat_stream_with_retry(
        [{"role": "user", "content": "work"}], on_content_delta=on_content_shown,
    )
    assert len(requests) == 1 and shown == ["already shown"]
    assert result.error_kind == "connection" and "synthetic connection lost" in result.content
    assert first.closed


async def test_chat_stream_failure_and_cancellation_close_stream(chat_sdk, monkeypatch):
    for parse_first in (False, True):
        prefix = [_bad_chat_event("usage")] if parse_first else []
        stream = _ControlledChatStream(prefix + [
            _chat_event({"content": "fail callback"}), _chat_event({}, finish="stop"),
        ])
        provider, _ = chat_sdk([stream])

        async def on_content_fail(value):
            raise RuntimeError("callback failed")

        result = await provider.chat_stream(
            [{"role": "user", "content": "work"}], on_content_delta=on_content_fail,
        )
        assert result.finish_reason == "error" and "callback failed" in result.content, parse_first
        assert stream.sent == len(prefix) + 1 and stream.closed, parse_first

    for parse_first in (False, True):
        for blocked in ("read", "callback"):
            prefix = [_bad_chat_event("usage")] if parse_first else []
            stream = _ControlledChatStream(prefix + [
                _chat_event({"content": "wait"}), _chat_event({}, finish="stop"),
            ], pause_at=len(prefix) if blocked == "read" else None)
            provider, _ = chat_sdk([stream])
            callback_started = asyncio.Event()

            async def on_content_block(value, _started=callback_started):
                _started.set()
                await asyncio.Event().wait()

            task = asyncio.create_task(provider.chat_stream(
                [{"role": "user", "content": "work"}], on_content_delta=on_content_block,
            ))
            try:
                started = stream.reached_pause if blocked == "read" else callback_started
                await asyncio.wait_for(started.wait(), timeout=1)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                assert stream.closed, (parse_first, blocked)
            finally:
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)

    with monkeypatch.context() as mp:
        mp.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "0.02")
        stream = _ControlledChatStream([
            _bad_chat_event("usage"), _chat_event({}, finish="stop"),
        ], pause_at=1)
        provider, _ = chat_sdk([stream])
        result = await provider.chat_stream([{"role": "user", "content": "work"}])
        assert result.error_kind == "timeout"
        assert stream.closed

    stream = _ControlledChatStream([
        _bad_chat_event("usage"), {"error": {"message": "provider stream error", "code": "bad_stream"}},
        _chat_event({}, finish="stop"),
    ])
    provider, _ = chat_sdk([stream])
    result = await provider.chat_stream([{"role": "user", "content": "work"}])
    assert result.finish_reason == "error" and "provider stream error" in result.content
    assert result.error_code == "bad_stream"
    assert stream.sent == 2 and stream.closed


async def test_chat_callback_and_cancel_errors_win_over_close_error(chat_sdk, cleanup_warnings):
    cleanup_warnings.clear()
    stream = _ControlledChatStream([
        _chat_event({"content": "waiting"}), _chat_event({}, finish="stop"),
    ], close_error=httpx.CloseError("connection reset"))
    retry = _ControlledChatStream([_chat_event({"content": "unexpected"}, finish="stop")])
    provider, requests = chat_sdk([stream, retry])
    callback_started = asyncio.Event()

    async def on_content_wait(value):
        if value == "waiting":
            callback_started.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(provider.chat_stream_with_retry(
        [{"role": "user", "content": "work"}], on_content_delta=on_content_wait,
    ))
    try:
        await asyncio.wait_for(callback_started.wait(), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    assert len(requests) == 1 and stream.closed and stream.close_calls == 1
    assert any("connection reset" in message for message in cleanup_warnings)

    cleanup_warnings.clear()
    stream = _ControlledChatStream([
        _bad_chat_event("usage"), _chat_event({"content": "fail"}),
    ], close_error=httpx.CloseError("connection reset"))
    provider, requests = chat_sdk([stream])

    async def on_content_fail(value):
        raise RuntimeError("callback failed")

    result = await provider.chat_stream(
        [{"role": "user", "content": "work"}], on_content_delta=on_content_fail,
    )
    assert result.finish_reason == "error" and "callback failed" in result.content
    assert len(requests) == 1 and stream.closed and stream.close_calls == 1
    assert any("connection reset" in message for message in cleanup_warnings)

    for close_fails in (False, True):
        for error_type in (RuntimeError, ConnectionError):
            stream = _ControlledChatStream(
                [_chat_event({"reasoning_content": "thinking"})],
                close_error=httpx.CloseError("connection reset") if close_fails else None,
            )
            retry = _ControlledChatStream([_chat_event({"content": "unexpected"}, finish="stop")])
            provider, requests = chat_sdk([stream, retry])
            messages = [{"role": "user", "content": [
                {"type": "text", "text": "work"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}},
            ]}]
            original = json.loads(json.dumps(messages))

            async def on_thinking(_value, _err=error_type):
                raise _err("callback failed")

            result = await provider.chat_stream_with_retry(messages, on_thinking_delta=on_thinking)
            case = (close_fails, error_type.__name__)
            assert result.finish_reason == "error" and "callback failed" in result.content, case
            assert result.error_kind == "callback" and result.error_should_retry is False, case
            assert len(requests) == 1, case
            assert messages == original, case
            assert stream.closed, case


async def test_chat_iterator_close_error_precedence_on_sdk_2_8(chat_sdk, cleanup_warnings, monkeypatch):
    _require_minimum_sdk_for_iterator_close_failure()

    cleanup_warnings.clear()
    stream = _ControlledChatStream([
        _chat_event({"content": "waiting"}), _chat_event({}, finish="stop"),
    ], pause_at=0, close_error=httpx.CloseError("connection reset"))
    retry = _ControlledChatStream([_chat_event({"content": "unexpected"}, finish="stop")])
    provider, requests = chat_sdk([stream, retry])

    async def on_content_noop(value):
        return None

    task = asyncio.create_task(provider.chat_stream_with_retry(
        [{"role": "user", "content": "work"}], on_content_delta=on_content_noop,
    ))
    try:
        await asyncio.wait_for(stream.reached_pause.wait(), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    assert len(requests) == 1 and stream.closed and stream.close_calls == 1
    assert any("connection reset" in message for message in cleanup_warnings)

    for parse_first in (False, True):
        cleanup_warnings.clear()
        prefix = [_bad_chat_event("usage")] if parse_first else []
        stream = _ControlledChatStream(prefix + [{"error": {
            "message": "quota exhausted", "type": "insufficient_quota", "code": "insufficient_quota",
        }}], close_error=httpx.CloseError("connection reset"))
        retry = _ControlledChatStream([_chat_event({"content": "unexpected"}, finish="stop")])
        provider, requests = chat_sdk([stream, retry])

        result = await provider.chat_stream_with_retry([{"role": "user", "content": "work"}])
        assert result.finish_reason == "error", parse_first
        assert result.error_type == result.error_code == "insufficient_quota", parse_first
        assert "quota exhausted" in result.content, parse_first
        assert len(requests) == 1 and stream.closed and stream.close_calls == 1, parse_first
        assert any("connection reset" in message for message in cleanup_warnings), parse_first

    cleanup_warnings.clear()
    first = _ControlledChatStream([
        _bad_chat_event("usage"), _chat_event({"reasoning_content": "thinking"}),
    ], disconnect=True, close_error=httpx.CloseError("connection reset"))
    second = _ControlledChatStream([_chat_event({"content": "recovered"}, finish="stop")])
    provider, requests = chat_sdk([first, second])

    result = await provider.chat_stream_with_retry([{"role": "user", "content": "work"}])
    assert result.finish_reason == "stop" and result.content == "recovered"
    assert len(requests) == 2 and first.closed and second.closed
    assert any("after ConnectionError: connection reset" in message for message in cleanup_warnings)

    cleanup_warnings.clear()
    with monkeypatch.context() as mp:
        mp.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "0.05")
        stream = _ControlledChatStream([
            _bad_chat_event("usage"), _chat_event({}, finish="stop"),
        ], pause_at=1, close_error=httpx.CloseError("connection reset"))
        provider, requests = chat_sdk([stream])

        result = await provider.chat_stream([{"role": "user", "content": "work"}])
        assert result.error_kind == "timeout" and len(requests) == 1 and stream.closed
        assert any("connection reset" in message for message in cleanup_warnings)


def test_langfuse_async_openai_chat_stream():
    if importlib.util.find_spec("langfuse") is None:
        pytest.skip("optional Langfuse dependency is not installed")

    script = textwrap.dedent("""
        import asyncio
        import runpy
        import sys
        from pathlib import Path

        import httpx
        import langfuse.openai as langfuse_openai
        from nanobot.providers.openai_compat_provider import OpenAICompatProvider
        from nanobot.providers.registry import ModelAPICapabilities

        test_file = Path(sys.argv[2]).resolve()
        sys.path.insert(0, str(test_file.parent.parent))
        helpers = runpy.run_path(str(test_file))
        event, stream_type = helpers["_chat_event"], helpers["_ControlledChatStream"]
        mode = sys.argv[1]
        starts, ends = [], []

        class Generation:
            def update(self, **kwargs):
                return self
            def end(self):
                ends.append(True)
        class Tracer:
            def start_observation(self, **kwargs):
                starts.append(True)
                return Generation()
        langfuse_openai.get_client = lambda **kwargs: Tracer()

        events = ([{"error": {"message": "quota exhausted", "type": "insufficient_quota",
                              "code": "insufficient_quota"}}] if mode == "quota" else
                  [event({"content": "complete"}, finish="stop")])
        stream = stream_type(events, close_error=(
            httpx.CloseError("connection reset") if mode != "success" else None))
        requests = []
        def handler(request):
            requests.append(request)
            reply = stream if len(requests) == 1 else stream_type([
                event({"content": "unexpected retry"}, finish="stop")])
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=reply)

        async def main():
            client = langfuse_openai.AsyncOpenAI(
                api_key="synthetic", base_url="https://synthetic.invalid/v1", max_retries=0,
                http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler), trust_env=False))
            provider = OpenAICompatProvider(
                api_key="synthetic", default_model="synthetic",
                model_api=ModelAPICapabilities(("chat_completions",), "chat_completions"))
            provider._client = client
            provider._CHAT_RETRY_DELAYS = (0,)
            try:
                if mode == "cancel":
                    started = asyncio.Event()
                    async def on_content(value):
                        started.set()
                        await asyncio.Event().wait()
                    task = asyncio.create_task(provider.chat_stream_with_retry(
                        [{"role": "user", "content": "work"}], on_content_delta=on_content))
                    await asyncio.wait_for(started.wait(), timeout=5)
                    task.cancel()
                    try:
                        await task
                    except asyncio.CancelledError:
                        pass
                    else:
                        raise AssertionError("caller cancellation was lost")
                else:
                    result = await provider.chat_stream_with_retry(
                        [{"role": "user", "content": "work"}])
                    if mode == "success":
                        assert result.finish_reason == "stop" and result.content == "complete"
                    else:
                        assert result.finish_reason == "error"
                        assert result.error_type == result.error_code == "insufficient_quota"
                assert len(requests) == 1 and stream.closed and stream.close_calls == 1
                assert len(starts) == len(ends) == 1
            finally:
                await client.close()
        asyncio.run(main())
    """)
    env = {
        key: os.environ[key]
        for key in (
            "PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA",
            "LOCALAPPDATA", "PYTHONPATH", "PYTHONDONTWRITEBYTECODE", "LD_LIBRARY_PATH",
        )
        if key in os.environ
    }
    modes = ("success", "quota", "cancel")
    for mode in modes:
        if mode == "quota" and openai.__version__ != "2.8.0":
            continue
        result = subprocess.run(
            [sys.executable, "-B", "-c", script, mode, __file__], env=env,
            capture_output=True, text=True, timeout=30, check=False,
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        )
        assert result.returncode == 0, f"mode={mode}\n{result.stdout}{result.stderr}"
