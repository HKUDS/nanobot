from __future__ import annotations

import asyncio
import json
import time
from contextlib import asynccontextmanager
from types import SimpleNamespace

import httpx
import pytest
from aiohttp import web
from openai import APIConnectionError, AsyncOpenAI

from nanobot.providers.azure_openai_provider import AzureOpenAIProvider
from nanobot.providers.base import LLMUsage, ProviderCallContext
from nanobot.providers.github_copilot_provider import GitHubCopilotProvider
from nanobot.providers.openai_compat_provider import (
    _RESPONSES_FAILURE_THRESHOLD,
    _RESPONSES_PROBE_INTERVAL_S,
    OpenAICompatProvider,
)
from nanobot.providers.openai_responses.parsing import (
    ResponsesStreamCapture,
    consume_responses_events,
    iter_sdk_events,
    iter_sse,
)
from nanobot.providers.openai_responses.state import build_responses_state
from nanobot.providers.registry import (
    ModelAPICapabilities,
    ProviderSpec,
    ResponsesCapabilities,
    find_by_name,
)


@pytest.fixture
async def responses_peer():
    requests = []
    reasoning = {
        "type": "reasoning", "id": "rs_1", "encrypted_content": "opaque-reasoning",
        "summary": [{"type": "summary_text", "text": "thinking"}],
    }
    call = {
        "type": "function_call", "id": "fc_1", "call_id": "call_1",
        "name": "read_file", "arguments": '{"path":"report.pdf"}', "status": "completed",
    }

    async def handle(request):
        body = await request.json()
        requests.append((request.path, dict(request.headers), body))
        output = [reasoning, call] if len(requests) == 1 else [{
            "type": "message", "id": "msg_2", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": "report read", "annotations": []}],
        }]
        response = {
            "id": f"resp_{len(requests)}", "object": "response", "created_at": 1,
            "status": "completed", "model": body["model"], "output": output,
            "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
        }
        if not body["stream"]:
            return web.json_response(response)
        stream = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await stream.prepare(request)
        events = []
        if len(requests) == 1:
            events.extend([
                {"type": "response.reasoning_summary_text.delta", "item_id": "rs_1",
                 "summary_index": 0, "delta": "thinking"},
                {"type": "response.output_item.done", "output_index": 0, "item": reasoning},
                {"type": "response.output_item.added", "output_index": 1,
                 "item": {**call, "arguments": "", "status": "in_progress"}},
                {"type": "response.function_call_arguments.delta", "item_id": "fc_1",
                 "output_index": 1, "delta": call["arguments"]},
                {"type": "response.function_call_arguments.done", "item_id": "fc_1",
                 "output_index": 1, "arguments": call["arguments"]},
                {"type": "response.output_item.done", "output_index": 1, "item": call},
            ])
        else:
            events.append({"type": "response.output_text.delta", "delta": "report read"})
        events.append({"type": "response.completed", "response": response})
        for index, event in enumerate(events):
            await stream.write(f"data: {json.dumps({**event, 'sequence_number': index})}\n\n".encode())
        await stream.write_eof()
        return stream

    async def token(_request):
        return web.json_response({"token": "copilot-fixture", "expires_at": 4_000_000_000})

    app = web.Application()
    app.router.add_post("/v1/responses", handle)
    app.router.add_post("/openai/v1/responses", handle)
    app.router.add_get("/copilot_token", token)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", 0).start()
    try:
        yield f"http://127.0.0.1:{runner.addresses[0][1]}", requests
    finally:
        await runner.cleanup()


@pytest.mark.parametrize("adapter", ["openai", "azure", "deepseek", "copilot"])
@pytest.mark.parametrize("streaming", [False, True])
async def test_adapters_replay_tool_results_and_reasoning(responses_peer, monkeypatch, adapter, streaming):
    url, requests = responses_peer
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)
    if adapter == "azure":
        provider = AzureOpenAIProvider(api_key="fixture", api_base=url, default_model="gpt-5.4")
    elif adapter == "copilot":
        monkeypatch.setenv("NANOBOT_COPILOT_BASE_URL", f"{url}/v1")
        monkeypatch.setenv("NANOBOT_COPILOT_TOKEN_URL", f"{url}/copilot_token")
        monkeypatch.setattr(
            "nanobot.providers.github_copilot_provider._load_github_token",
            lambda: SimpleNamespace(access="github-fixture"),
        )
        provider = GitHubCopilotProvider(default_model="github-copilot/gpt-5.4-mini")
    else:
        provider = OpenAICompatProvider(
            api_key="fixture", api_base=f"{url}/v1", spec=find_by_name(adapter),
            default_model="deepseek-v4-flash" if adapter == "deepseek" else "gpt-5.4",
            model_api=ModelAPICapabilities(("responses",), "responses"), extra_body={"store": True} if adapter == "openai" else None,
            provider_name=adapter,
        )
    progress = []
    thinking = []

    async def on_tool(event):
        progress.append(event)

    async def on_thinking(delta):
        thinking.append(delta)

    call = provider.chat_stream if streaming else provider.chat
    callbacks = {"on_tool_call_delta": on_tool, "on_thinking_delta": on_thinking} if streaming else {}
    messages = [{"role": "system", "content": "You are nanobot."}, {"role": "user", "content": "Read report.pdf"}]
    tools = [{"type": "function", "function": {"name": "read_file", "parameters": {"type": "object"}}}]
    try:
        first = await call(messages, tools=tools, **callbacks)
        assert first.finish_reason == "stop"
        assert first.tool_calls[0].name == "read_file"
        assert first.tool_calls[0].arguments == {"path": "report.pdf"}
        assert first.reasoning_content == "thinking"
        assert first.usage.total_tokens == 15
        assert first.provider_state is not None
        tool_result = {"role": "tool", "tool_call_id": first.tool_calls[0].id, "content": "PDF extracted text"}
        second = await call(
            messages, tools=tools, **callbacks,
            provider_context=ProviderCallContext(
                session_id="session-a", conversation_state=first.provider_state.with_pending_messages([tool_result]),
            ),
        )
        assert second.content == "report read"
        assert second.provider_state is not None
        assert second.provider_state.provider == first.provider_state.provider
        assert len(requests) == 2
        body = requests[1][2]
        assert body["instructions"] == "You are nanobot."
        assert body["store"] is (adapter == "openai")
        assert body["input"][0]["content"][0]["text"] == "Read report.pdf"
        assert body["input"][1]["encrypted_content"] == "opaque-reasoning"
        assert body["input"][2]["call_id"] == "call_1"
        assert body["input"][3] == {"type": "function_call_output", "call_id": "call_1", "output": "PDF extracted text"}
        assert body["tools"][0]["name"] == "read_file"
        if adapter == "copilot":
            assert body["model"] == "gpt-5.4-mini"
            assert requests[0][1]["Authorization"] == "Bearer copilot-fixture"
        if streaming:
            assert thinking == ["thinking"]
            assert any(event.get("arguments_delta") == '{"path":"report.pdf"}' for event in progress)
            assert progress[-1]["call_id"] == "call_1"
    finally:
        await provider.aclose()


# --- Responses circuit breaker & wire capabilities ---


def _make_provider() -> OpenAICompatProvider:
    p = OpenAICompatProvider(api_key="fixture", spec=find_by_name("openai"))
    p.default_model = "gpt-5"
    p._spec = find_by_name("openai")
    p._effective_base = "https://api.openai.com/v1"
    p._responses_failures = {}
    p._responses_tripped_at = {}
    return p


class _FakeAPIError(Exception):
    def __init__(self, status_code, body):
        super().__init__(str(body))
        self.status_code = status_code
        self.body = body
        self.response = None


def _deepseek_provider(provider: OpenAICompatProvider) -> OpenAICompatProvider:
    provider._spec = ProviderSpec(
        name="deepseek",
        keywords=("deepseek",),
        env_key="DEEPSEEK_API_KEY",
        request_apis=("chat_completions", "responses"),
        responses=ResponsesCapabilities(
            models=("deepseek-v4-flash",),
            reasoning_replay="plaintext",
        ),
    )
    provider._effective_base = "https://api.deepseek.com"
    provider.default_model = "deepseek-v4-flash"
    provider._extra_body = {}
    return provider


def test_responses_api_routing_by_provider_and_preset_capabilities():
    assert _make_provider()._should_use_responses_api("gpt-5", None) is True

    deepseek_models = [
        "deepseek-flash",
        "deepseek-v4-flash",
        "deepseek-v4-pro",
        "deepseek-v4-flash-vision-exp",
    ]
    for model in deepseek_models:
        p = _make_provider()
        p._spec = find_by_name("deepseek")
        p._effective_base = "https://api.deepseek.com"
        p.default_model = model
        assert p._should_use_responses_api(model, None) is True, model
        assert p._should_use_responses_api("deepseek-chat", None) is False, model

        prefixed = _make_provider()
        prefixed._spec = find_by_name("deepseek")
        prefixed._effective_base = "https://api.deepseek.com"
        assert prefixed._should_use_responses_api(f"deepseek/{model}", None) is True, model

    chat_only = _make_provider()
    chat_only._preset_model_api = ModelAPICapabilities(("chat_completions",), "chat_completions")
    assert chat_only._should_use_responses_api("gpt-5", None) is False

    responses_only = _make_provider()
    responses_only.default_model = "gpt-4o"
    responses_only._preset_model_api = ModelAPICapabilities(("responses",), "responses")
    assert responses_only._should_use_responses_api("gpt-4o", None) is True


def test_responses_body_capabilities_and_server_compaction():
    custom = _make_provider()
    custom._spec = ProviderSpec(
        name="example",
        keywords=("example",),
        env_key="EXAMPLE_API_KEY",
        request_apis=("chat_completions", "responses"),
        responses=ResponsesCapabilities(
            models=("example-o3",),
            reasoning_replay="plaintext",
        ),
    )
    custom._effective_base = "https://example.test"

    assert custom._should_use_responses_api("example-o3", None) is True
    custom_body = custom._build_responses_body(
        messages=[
            {"role": "user", "content": "question"},
            {
                "role": "assistant",
                "reasoning_content": "think first",
                "content": "answer",
            },
            {"role": "user", "content": "follow-up"},
        ],
        tools=None,
        model="example-o3",
        max_tokens=100,
        temperature=0.1,
        reasoning_effort="high",
        tool_choice=None,
    )
    assert {
        "type": "reasoning",
        "content": [{"type": "reasoning_text", "text": "think first"}],
    } in custom_body["input"]
    assert "include" not in custom_body

    direct = _make_provider()
    direct._extra_body = {}
    direct_body = direct._build_responses_body(
        messages=[{"role": "user", "content": "hello"}],
        tools=None,
        model="gpt-5.6",
        max_tokens=30_000,
        temperature=0.1,
        reasoning_effort="high",
        tool_choice=None,
        provider_context=ProviderCallContext(context_window_tokens=100_000),
    )
    assert direct_body["context_management"] == [{
        "type": "compaction",
        "compact_threshold": 70_000,
    }]
    assert direct_body["include"] == ["reasoning.encrypted_content"]


def test_circuit_breaker_threshold_reset_probe_and_key_isolation():
    p = _make_provider()
    p._record_responses_failure("gpt-5", None)
    p._record_responses_failure("gpt-5", None)
    assert p._should_use_responses_api("gpt-5", None) is True

    p = _make_provider()
    for _ in range(_RESPONSES_FAILURE_THRESHOLD):
        p._record_responses_failure("gpt-5", None)
    assert p._should_use_responses_api("o4-mini", None) is True

    p = _make_provider()
    for _ in range(_RESPONSES_FAILURE_THRESHOLD):
        p._record_responses_failure("gpt-5", None)
    assert p._should_use_responses_api("gpt-5", None) is False
    p._record_responses_success("gpt-5", None)
    assert p._should_use_responses_api("gpt-5", None) is True

    p = _make_provider()
    for _ in range(_RESPONSES_FAILURE_THRESHOLD):
        p._record_responses_failure("gpt-5", None)
    assert p._should_use_responses_api("gpt-5", None) is False
    p._responses_tripped_at["gpt-5:"] = time.monotonic() - _RESPONSES_PROBE_INTERVAL_S - 1
    assert p._should_use_responses_api("gpt-5", None) is True

    p = _make_provider()
    for _ in range(_RESPONSES_FAILURE_THRESHOLD):
        p._record_responses_failure("o3", "high")
    assert p._should_use_responses_api("o3", "high") is False
    assert p._should_use_responses_api("o3", "low") is True

    p = _make_provider()
    for _ in range(_RESPONSES_FAILURE_THRESHOLD):
        p._record_responses_failure("o3", "High")
    assert p._should_use_responses_api("o3", "high") is False


def test_responses_error_fallback_classification():
    cases = [
        (
            400,
            {
                "message": (
                    "Failed to deserialize the JSON body into the target type: "
                    'input: invalid type: string "Michael topped up DeepSeek ...", '
                    "expected a sequence at line 1 column 268612"
                ),
                "type": "invalid_request_error",
                "param": None,
            },
            False,
        ),
        (400, "parameter `instructions` is unsupported", True),
        (400, {"code": "unsupported_parameter", "param": "instructions"}, True),
        (400, {"code": "unsupported_value", "param": "instructions", "message": "Invalid instructions"}, False),
        (404, {"message": "Previous response with id 'resp_missing' not found"}, False),
        (422, {"message": "Unsupported value for max_output_tokens: must be at most 64"}, False),
    ]
    for status, body, expected in cases:
        err = _FakeAPIError(status, body)
        assert OpenAICompatProvider._should_fallback_from_responses_error(err) is expected, (status, body)


def test_deepseek_responses_wire_shape_keeps_reasoning_content_as_array():
    full_provider = _deepseek_provider(_make_provider())
    full_body = full_provider._build_responses_body(
        messages=[
            {
                "role": "assistant",
                "reasoning_content": "Michael topped up DeepSeek with $10.",
                "content": "All systems aligned now.",
            },
            {"role": "user", "content": "audit the custom tools"},
        ],
        tools=None,
        model="deepseek-v4-flash",
        max_tokens=1000,
        temperature=0.1,
        reasoning_effort=None,
        tool_choice=None,
    )
    reasoning_items = [item for item in full_body["input"] if item.get("type") == "reasoning"]
    assert len(reasoning_items) == 1
    assert reasoning_items[0]["content"] == [
        {"type": "reasoning_text", "text": "Michael topped up DeepSeek with $10."},
    ]

    replay_provider = _deepseek_provider(_make_provider())
    prior_items = [
        {
            "type": "reasoning",
            "id": "rs_1",
            "content": [{"type": "output_text", "text": "prior reasoning"}],
        },
        {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "prior answer"}],
            "status": "completed",
            "id": "msg_0",
        },
    ]
    state = build_responses_state(
        provider=replay_provider._responses_state_provider(),
        model="deepseek-v4-flash",
        input_items=prior_items,
        output_items=[],
    ).with_pending_messages([
        {
            "role": "assistant",
            "reasoning_content": "think first",
            "content": "answer",
        },
        {"role": "user", "content": "audit the custom tools"},
    ])
    replay_body = replay_provider._build_responses_body(
        messages=[
            {"role": "system", "content": "You are KITT."},
            {"role": "user", "content": "audit the custom tools"},
        ],
        tools=None,
        model="deepseek-v4-flash",
        max_tokens=1000,
        temperature=0.1,
        reasoning_effort=None,
        tool_choice=None,
        provider_context=ProviderCallContext(conversation_state=state),
    )
    replay_reasoning = [item for item in replay_body["input"] if item.get("type") == "reasoning"]
    assert len(replay_reasoning) == 2
    assert isinstance(replay_reasoning[0]["content"], list)
    assert replay_reasoning[0]["content"][0]["type"] == "output_text"
    assert isinstance(replay_reasoning[1]["content"], list)
    assert replay_reasoning[1]["content"][0]["type"] == "reasoning_text"


# --- Responses terminal stream handling ---


class _ResponseBody(httpx.AsyncByteStream):
    def __init__(self, events, tail):
        self.events = events
        self.tail = tail
        self.tail_read = False
        self.closed = False

    async def __aiter__(self):
        for event in self.events:
            yield f"data: {json.dumps(event)}\n\n".encode()
        self.tail_read = True
        if self.tail == "disconnect":
            raise httpx.RemoteProtocolError("peer closed connection without sending complete message body")
        if self.tail == "open":
            await asyncio.Event().wait()

    async def aclose(self):
        self.closed = True


@asynccontextmanager
async def _consume(transport, body):
    def handle(request):
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=body)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http_client:
        if transport == "sse":
            async with http_client.stream("POST", "https://responses.test/v1/responses") as response:
                yield consume_responses_events, iter_sse(response)
        else:
            async with AsyncOpenAI(api_key="test", http_client=http_client) as client:
                async with await client.responses.create(model="test", input="test", stream=True) as stream:
                    yield consume_responses_events, iter_sdk_events(stream)


@pytest.mark.parametrize("transport", ["sse", "sdk"])
@pytest.mark.parametrize("status", ["completed", "incomplete"])
@pytest.mark.parametrize("tail", ["disconnect", "open", "eof"])
async def test_terminal_event_returns_without_reading_transport_tail(transport, status, tail):
    output = [
        {"type": "compaction", "id": "cmp_1", "encrypted_content": "fixture"},
        {"type": "reasoning", "id": "rs_1", "summary": [{"type": "summary_text", "text": "summary"}]},
    ]
    terminal = {
        "status": status,
        "output": output,
        "incomplete_details": {"reason": "max_output_tokens"} if status == "incomplete" else None,
        "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
    }
    body = _ResponseBody([
        {"type": "response.output_text.delta", "delta": "answer"},
        {"type": f"response.{status}", "response": terminal},
    ], tail)
    capture = ResponsesStreamCapture()
    reasoning_deltas = []

    async def on_reasoning(delta):
        reasoning_deltas.append(delta)

    async with _consume(transport, body) as (consume, stream):
        result = await asyncio.wait_for(
            consume(stream, capture=capture, on_reasoning_delta=on_reasoning), timeout=1,
        )
        assert not body.tail_read

    content, tools, finish, usage, reasoning = result
    assert (content, tools, finish) == ("answer", [], "stop" if status == "completed" else "length")
    assert usage == LLMUsage.reported(input_tokens=10, output_tokens=5)
    assert reasoning == "summary"
    assert reasoning_deltas == ["summary"]
    assert capture.completed
    assert capture.output_items[0]["encrypted_content"] == "fixture"
    assert body.closed


@pytest.mark.parametrize("transport", ["sse", "sdk"])
@pytest.mark.parametrize("tail", ["disconnect", "eof"])
async def test_transport_failure_before_terminal_is_not_success(transport, tail):
    body = _ResponseBody([{"type": "response.output_text.delta", "delta": "partial"}], tail)
    capture = ResponsesStreamCapture()
    expected: tuple[type[Exception], ...] = (ConnectionError,)
    if tail == "disconnect":
        expected = (
            (APIConnectionError, httpx.RemoteProtocolError)
            if transport == "sdk"
            else (httpx.RemoteProtocolError,)
        )
    async with _consume(transport, body) as (consume, stream):
        with pytest.raises(expected):
            await consume(stream, capture=capture)
    assert not capture.completed
    assert body.closed


@pytest.mark.parametrize("transport", ["sse", "sdk"])
@pytest.mark.parametrize("id_field", ["item_id", "call_id"])
async def test_interleaved_tool_argument_events_reach_the_correct_call(transport, id_field):
    items = [
        {"type": "function_call", "id": "fc_read", "call_id": "call_read",
         "name": "read_file", "arguments": '{"path":"a.txt"}'},
        {"type": "function_call", "id": "fc_write", "call_id": "call_write",
         "name": "write_file", "arguments": '{"path":"b.txt","content":"hi"}'},
    ]
    events = [
        {"type": "response.output_item.added", "output_index": index,
         "item": {**item, "arguments": ""}}
        for index, item in enumerate(items)
    ]
    chunks = [(1, '{"path":"b.txt",'), (0, '{"path":"a.txt"}'), (1, '"content":"hi"}')]
    for index, delta in chunks:
        item = items[index]
        events.append({
            "type": "response.function_call_arguments.delta", "output_index": index,
            id_field: item["id" if id_field == "item_id" else "call_id"], "delta": delta,
        })
    for index in (1, 0):
        item = items[index]
        events.append({
            "type": "response.function_call_arguments.done", "output_index": index,
            id_field: item["id" if id_field == "item_id" else "call_id"],
            "arguments": item["arguments"],
        })
    for index, item in enumerate(items):
        events.append({"type": "response.output_item.done", "output_index": index, "item": item})
    events.append({"type": "response.completed", "response": {"status": "completed", "output": items}})
    for sequence_number, event in enumerate(events):
        event["sequence_number"] = sequence_number
    body = _ResponseBody(events, "eof")
    tool_events = []

    async def on_tool_event(event):
        tool_events.append(event)

    async with _consume(transport, body) as (consume, stream):
        _, calls, finish, _, _ = await consume(stream, on_tool_call_delta=on_tool_event)

    assert [(call.name, call.arguments) for call in calls] == [
        ("read_file", {"path": "a.txt"}),
        ("write_file", {"path": "b.txt", "content": "hi"}),
    ]
    for index, item in enumerate(items):
        call_events = [event for event in tool_events if event["call_id"] == item["call_id"]]
        assert all(event["name"] == item["name"] for event in call_events)
        assert [event["arguments_delta"] for event in call_events if "arguments_delta" in event] == [
            "", *(delta for chunk_index, delta in chunks if chunk_index == index),
        ]
        assert [event["arguments"] for event in call_events if "arguments" in event] == [item["arguments"]]
    assert [event["call_id"] for event in tool_events if "arguments" in event] == ["call_write", "call_read"]
    assert finish == "stop"
    assert body.closed


@pytest.mark.parametrize("provider_kind", ["compat", "azure"])
@pytest.mark.parametrize("tail", ["disconnect", "open"])
async def test_provider_returns_and_closes_stream_at_terminal(monkeypatch, provider_kind, tail):
    body = _ResponseBody([
        {"type": "response.output_text.delta", "delta": "answer"},
        {"type": "response.completed", "response": {
            "status": "completed",
            "output": [{"type": "compaction", "id": "cmp_1", "encrypted_content": "fixture"}],
            "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
        }},
    ], tail)
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=body)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http_client:
        async with AsyncOpenAI(api_key="test", http_client=http_client) as client:
            module = "azure_openai_provider" if provider_kind == "azure" else "openai_compat_provider"
            monkeypatch.setattr(f"nanobot.providers.{module}.AsyncOpenAI", lambda **kwargs: client)
            if provider_kind == "azure":
                provider = AzureOpenAIProvider(api_key="test", api_base="https://azure.test", default_model="gpt-5")
            else:
                provider = OpenAICompatProvider(api_key="test", default_model="gpt-5", spec=find_by_name("openai"))
            result = await asyncio.wait_for(
                provider.chat_stream([{"role": "user", "content": "hello"}]), timeout=2,
            )
            assert result.content == "answer"
            assert result.finish_reason == "stop"
            assert result.usage == LLMUsage.reported(input_tokens=10, output_tokens=5)
            assert result.provider_compaction_state is not None
            assert body.closed
            assert not body.tail_read
            assert len(requests) == 1
            assert requests[0].url.path == "/v1/responses"
