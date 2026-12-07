import json
import sys
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

import httpx
import pytest
from openai import AsyncOpenAI

from nanobot.providers.azure_openai_provider import (
    AzureOpenAIProvider,
    _AzureTokenProvider,
)
from nanobot.providers.base import LLMResponse, ProviderCallContext


def _install_fake_azure_identity(monkeypatch, credential_factory):
    """Install a fake ``azure.identity.aio`` module exposing ``DefaultAzureCredential``."""
    azure_mod = sys.modules.get("azure") or SimpleNamespace()
    identity_mod = SimpleNamespace()
    aio_mod = SimpleNamespace(DefaultAzureCredential=credential_factory)
    identity_mod.aio = aio_mod
    azure_mod.identity = identity_mod  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "azure", azure_mod)
    monkeypatch.setitem(sys.modules, "azure.identity", identity_mod)
    monkeypatch.setitem(sys.modules, "azure.identity.aio", aio_mod)


@pytest.fixture
async def azure_wire_requests(monkeypatch):
    """Inject only the HTTP transport; keep the SDK's request/auth path real."""
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        body = json.loads(request.content)
        return httpx.Response(200, json={
            "id": f"resp_{len(requests)}", "object": "response", "created_at": 1,
            "status": "completed", "model": body["model"],
            "output": [{
                "type": "message", "id": f"msg_{len(requests)}",
                "role": "assistant", "status": "completed",
                "content": [{
                    "type": "output_text", "text": f"reply {len(requests)}", "annotations": [],
                }],
            }],
            "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
        })

    clients: list[httpx.AsyncClient] = []

    def create_client(**kwargs):
        http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        clients.append(http_client)
        return AsyncOpenAI(http_client=http_client, **kwargs)

    monkeypatch.setattr("nanobot.providers.azure_openai_provider.AsyncOpenAI", create_client)
    try:
        yield requests
    finally:
        for client in clients:
            if not client.is_closed:
                await client.aclose()


def _make_sdk_response(
    content="Hello!", tool_calls=None, status="completed", usage=None,
):
    """Build a mock that quacks like an openai Response object."""
    resp = MagicMock()
    resp.model_dump = MagicMock(return_value={
        "output": [
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": content}]},
            *([{
                "type": "function_call",
                "call_id": tc["call_id"],
                "id": tc["id"],
                "name": tc["name"],
                "arguments": tc["arguments"],
            } for tc in (tool_calls or [])]),
        ],
        "status": status,
        "usage": {
            "input_tokens": (usage or {}).get("input_tokens", 10),
            "output_tokens": (usage or {}).get("output_tokens", 5),
            "total_tokens": (usage or {}).get("total_tokens", 15),
        },
    })
    return resp


def test_init_base_url_validation_and_default_model() -> None:
    provider = AzureOpenAIProvider(
        api_key="test-key",
        api_base="https://test-resource.openai.azure.com",
        default_model="gpt-4o-deployment",
    )
    assert provider.api_key == "test-key"
    assert provider.api_base == "https://test-resource.openai.azure.com/"
    assert provider.default_model == "gpt-4o-deployment"
    assert provider.get_default_model() == "gpt-4o-deployment"
    assert str(provider._client.base_url).rstrip("/").endswith("/openai/v1")
    assert "api-version" not in str(provider._client.base_url)
    assert provider._token_provider is None

    for base in ("https://res.openai.azure.com", "https://res.openai.azure.com/"):
        p = AzureOpenAIProvider(api_key="k", api_base=base)
        assert str(p._client.base_url).rstrip("/").endswith("/openai/v1")

    with pytest.raises(ValueError, match="Azure OpenAI api_base is required"):
        AzureOpenAIProvider(api_key="test", api_base="")

    real_import = __builtins__["__import__"] if isinstance(__builtins__, dict) else __builtins__.__import__

    def fake_import(name, *args, **kwargs):
        if name == "azure.identity.aio":
            raise ImportError("No module named 'azure.identity.aio'")
        return real_import(name, *args, **kwargs)

    with patch("builtins.__import__", side_effect=fake_import):
        with pytest.raises(RuntimeError, match=r"nanobot plugins enable azure"):
            AzureOpenAIProvider(api_key="", api_base="https://res.openai.azure.com")


@pytest.mark.asyncio
async def test_aad_and_api_key_authentication_wire_contracts(monkeypatch, azure_wire_requests) -> None:
    # AAD rotating bearer tokens
    with monkeypatch.context() as mp:
        credential_instance = MagicMock()
        credential_instance.get_token = AsyncMock(side_effect=[
            SimpleNamespace(token="token-A", expires_on=time.time() + 3600),
            SimpleNamespace(token="token-B", expires_on=time.time() + 3600),
        ])
        credential_instance.close = AsyncMock()
        credential_factory = MagicMock(return_value=credential_instance)
        _install_fake_azure_identity(mp, credential_factory)
        provider = AzureOpenAIProvider(
            api_key="", api_base="https://res.openai.azure.com", default_model="gpt-4o-deployment",
        )
        try:
            responses = [
                await provider.chat([{"role": "user", "content": f"turn {turn}"}])
                for turn in (1, 2)
            ]
        finally:
            await provider.aclose()

        assert [r.content for r in responses] == ["reply 1", "reply 2"]
        assert all(r.finish_reason == "stop" for r in responses)
        assert len(azure_wire_requests) == 2
        assert [req.headers.get("Authorization") for req in azure_wire_requests] == [
            "Bearer token-A", "Bearer token-B",
        ]
        assert all(req.method == "POST" for req in azure_wire_requests)
        assert all(
            str(req.url) == "https://res.openai.azure.com/openai/v1/responses"
            for req in azure_wire_requests
        )
        bodies = [json.loads(req.content) for req in azure_wire_requests]
        assert [b["model"] for b in bodies] == ["gpt-4o-deployment", "gpt-4o-deployment"]
        assert [b["input"][0]["content"][0]["text"] for b in bodies] == ["turn 1", "turn 2"]
        credential_factory.assert_called_once_with()
        assert credential_instance.get_token.await_args_list == [
            call("https://cognitiveservices.azure.com/.default"),
            call("https://cognitiveservices.azure.com/.default"),
        ]

    # Explicit API key never constructs DefaultAzureCredential
    azure_wire_requests.clear()
    with monkeypatch.context() as mp:
        fail_factory = MagicMock(side_effect=AssertionError(
            "DefaultAzureCredential must not be constructed when api_key is set",
        ))
        _install_fake_azure_identity(mp, fail_factory)
        provider = AzureOpenAIProvider(api_key="real-key", api_base="https://res.openai.azure.com")
        try:
            response = await provider.chat([{"role": "user", "content": "hello"}])
        finally:
            await provider.aclose()
        assert response.content == "reply 1"
        assert response.finish_reason == "stop"
        assert len(azure_wire_requests) == 1
        assert azure_wire_requests[0].headers["Authorization"] == "Bearer real-key"
        fail_factory.assert_not_called()

    # _AzureTokenProvider delegates every call to Azure SDK without client-side cache
    with monkeypatch.context() as mp:
        access_token = SimpleNamespace(token="token-A", expires_on=time.time() + 3600)
        cred = MagicMock()
        cred.get_token = AsyncMock(return_value=access_token)
        _install_fake_azure_identity(mp, MagicMock(return_value=cred))
        tp = _AzureTokenProvider()
        assert await tp() == "token-A"
        cred.get_token.assert_awaited_with("https://cognitiveservices.azure.com/.default")
        assert await tp() == "token-A"
        assert cred.get_token.await_count == 2


def test_supports_temperature_and_build_body_variants() -> None:
    assert AzureOpenAIProvider._supports_temperature("o3-mini") is False
    assert AzureOpenAIProvider._supports_temperature("gpt-5-chat") is False
    assert AzureOpenAIProvider._supports_temperature("o4-mini") is False
    assert AzureOpenAIProvider._supports_temperature("gpt-4o", reasoning_effort="medium") is False

    provider = AzureOpenAIProvider(
        api_key="k", api_base="https://res.openai.azure.com", default_model="gpt-4o",
    )

    basic = provider._build_body(
        [{"role": "system", "content": "You are helpful."}, {"role": "user", "content": "Hi"}],
        None, None, 4096, 0.7, None, None,
    )
    assert basic["model"] == "gpt-4o"
    assert basic["instructions"] == "You are helpful."
    assert basic["temperature"] == 0.7
    assert basic["max_output_tokens"] == 4096
    assert basic["store"] is False
    assert "reasoning" not in basic
    assert "include" not in basic
    assert any(item.get("role") == "user" for item in basic["input"])

    # Server compaction
    compact_provider = AzureOpenAIProvider(
        api_key="k", api_base="https://res.openai.azure.com", default_model="gpt-5.6",
    )
    compact_body = compact_provider._build_body(
        [{"role": "user", "content": "hello"}],
        None, None, 10_000, 0.1, "high", None,
        provider_context=ProviderCallContext(context_window_tokens=200_000),
    )
    assert compact_body["context_management"] == [{"type": "compaction", "compact_threshold": 180_000}]

    # Max tokens minimum clamped to 1
    assert provider._build_body([{"role": "user", "content": "x"}], None, None, 0, 0.7, None, None)[
        "max_output_tokens"
    ] == 1

    # Tools
    with_tools = provider._build_body(
        [{"role": "user", "content": "weather?"}],
        [{"type": "function", "function": {"name": "get_weather", "parameters": {}}}],
        None, 4096, 0.7, None, None,
    )
    assert with_tools["tools"] == [
        {"type": "function", "name": "get_weather", "description": "", "parameters": {}, "strict": False},
    ]
    assert with_tools["tool_choice"] == "auto"

    # Reasoning effort vs "none"
    reasoning_body = provider._build_body(
        [{"role": "user", "content": "think"}], None, "gpt-5-chat", 4096, 0.7, "medium", None,
    )
    assert reasoning_body["reasoning"] == {"effort": "medium"}
    assert "reasoning.encrypted_content" in reasoning_body.get("include", [])
    assert "temperature" not in reasoning_body

    none_reasoning = provider._build_body(
        [{"role": "user", "content": "hi"}], None, "gpt-4o", 4096, 0.7, "none", None,
    )
    assert "reasoning" not in none_reasoning
    assert none_reasoning["temperature"] == 0.7

    # Image conversion and single dict content sanitization
    img_body = provider._build_body(
        [{
            "role": "user",
            "content": [
                {"type": "text", "text": "What's in this image?"},
                {"type": "image_url", "image_url": {"url": "https://example.com/img.png"}},
            ],
        }],
        None, None, 4096, 0.7, None, None,
    )
    content_types = [b["type"] for b in img_body["input"][0]["content"]]
    assert "input_text" in content_types and "input_image" in content_types
    image_block = next(b for b in img_body["input"][0]["content"] if b["type"] == "input_image")
    assert image_block["image_url"] == "https://example.com/img.png"

    dict_body = provider._build_body(
        [{"role": "user", "content": {"type": "text", "text": "Hi from dict content"}}],
        None, None, 4096, 0.7, None, None,
    )
    assert dict_body["input"][0]["content"] == [{"type": "input_text", "text": "Hi from dict content"}]


@pytest.mark.asyncio
async def test_chat_requests_models_tools_reasoning_compaction_and_errors() -> None:
    # Basic success, default model, custom model, reasoning param format
    provider = AzureOpenAIProvider(
        api_key="test-key", api_base="https://test.openai.azure.com", default_model="my-deployment",
    )
    provider._client.responses = MagicMock()
    provider._client.responses.create = AsyncMock(return_value=_make_sdk_response(content="Hello!"))

    res = await provider.chat([{"role": "user", "content": "Hi"}])
    assert isinstance(res, LLMResponse)
    assert res.content == "Hello!"
    assert res.finish_reason == "stop"
    assert res.usage is not None and res.usage.input_tokens == 10
    assert provider._client.responses.create.call_args[1]["model"] == "my-deployment"

    await provider.chat([{"role": "user", "content": "test"}], model="custom-deploy")
    assert provider._client.responses.create.call_args[1]["model"] == "custom-deploy"

    await provider.chat([{"role": "user", "content": "think"}], model="gpt-5-chat", reasoning_effort="medium")
    call_kwargs = provider._client.responses.create.call_args[1]
    assert call_kwargs["reasoning"] == {"effort": "medium"}
    assert "reasoning_effort" not in call_kwargs

    # Tool calls
    provider._client.responses.create = AsyncMock(return_value=_make_sdk_response(
        content=None,
        tool_calls=[{
            "call_id": "call_123",
            "id": "fc_1",
            "name": "get_weather",
            "arguments": '{"location": "SF"}',
        }],
    ))
    tc_res = await provider.chat(
        [{"role": "user", "content": "Weather?"}],
        tools=[{"type": "function", "function": {"name": "get_weather", "parameters": {}}}],
    )
    assert len(tc_res.tool_calls) == 1
    assert tc_res.tool_calls[0].name == "get_weather"
    assert tc_res.tool_calls[0].arguments == {"location": "SF"}
    assert tc_res.provider_state is not None

    # Retries without unsupported server compaction
    compact_provider = AzureOpenAIProvider(
        api_key="test-key", api_base="https://test.openai.azure.com", default_model="gpt-5.6",
    )

    class UnsupportedCompactionError(Exception):
        status_code = 400
        body = {"error": {"message": "Unknown parameter: context_management"}}

    compact_provider._client.responses = MagicMock()
    compact_provider._client.responses.create = AsyncMock(side_effect=[
        UnsupportedCompactionError(),
        _make_sdk_response(content="compaction fallback"),
    ])
    fb_res = await compact_provider.chat(
        [{"role": "user", "content": "Hi"}],
        provider_context=ProviderCallContext(context_window_tokens=200_000),
    )
    create = compact_provider._client.responses.create
    assert fb_res.content == "compaction fallback"
    assert fb_res.provider_state is not None
    assert create.await_count == 2
    assert "context_management" in create.call_args_list[0].kwargs["extra_body"]
    assert "context_management" not in create.call_args_list[1].kwargs
    assert compact_provider.supports_native_compaction() is False

    # Error handling
    provider._client.responses.create = AsyncMock(side_effect=Exception("Connection failed"))
    err_res = await provider.chat([{"role": "user", "content": "Hi"}])
    assert isinstance(err_res, LLMResponse)
    assert "Connection failed" in err_res.content
    assert err_res.finish_reason == "error"


@pytest.mark.asyncio
async def test_chat_stream_text_tool_calls_and_errors() -> None:
    provider = AzureOpenAIProvider(
        api_key="test-key", api_base="https://test.openai.azure.com", default_model="gpt-4o",
    )
    provider._client.responses = MagicMock()

    # Streaming text with delta callback
    events = [
        MagicMock(type="response.output_text.delta", delta="Hello"),
        MagicMock(type="response.output_text.delta", delta=" world"),
        MagicMock(type="response.completed", response=MagicMock(status="completed")),
    ]

    async def text_stream():
        for e in events:
            yield e

    stream_obj = MagicMock()
    stream_obj.__aiter__.side_effect = text_stream
    provider._client.responses.create = AsyncMock(return_value=stream_obj)
    deltas: list[str] = []

    async def on_delta(text: str) -> None:
        deltas.append(text)

    res = await provider.chat_stream([{"role": "user", "content": "Hi"}], on_content_delta=on_delta)
    assert res.content == "Hello world"
    assert res.finish_reason == "stop"
    assert deltas == ["Hello", " world"]
    stream_obj.__aexit__.assert_awaited_once()

    # Streaming tool calls
    item_added = MagicMock(type="function_call", call_id="call_1", id="fc_1", arguments="")
    item_added.name = "get_weather"
    item_done = MagicMock(type="function_call", call_id="call_1", id="fc_1", arguments='{"location":"SF"}')
    item_done.name = "get_weather"
    resp_obj = MagicMock(status="completed")
    resp_obj.model_dump.return_value = {"status": "completed", "output": []}
    tc_events = [
        MagicMock(type="response.output_item.added", item=item_added),
        MagicMock(type="response.function_call_arguments.delta", call_id="call_1", delta='{"loc'),
        MagicMock(type="response.function_call_arguments.done", call_id="call_1", arguments='{"location":"SF"}'),
        MagicMock(type="response.output_item.done", item=item_done),
        MagicMock(type="response.completed", response=resp_obj),
    ]

    async def tc_stream():
        for e in tc_events:
            yield e

    tc_stream_obj = MagicMock()
    tc_stream_obj.__aiter__.side_effect = tc_stream
    provider._client.responses.create = AsyncMock(return_value=tc_stream_obj)
    tc_res = await provider.chat_stream(
        [{"role": "user", "content": "weather?"}],
        tools=[{"type": "function", "function": {"name": "get_weather", "parameters": {}}}],
    )
    assert len(tc_res.tool_calls) == 1
    assert tc_res.tool_calls[0].name == "get_weather"
    assert tc_res.tool_calls[0].arguments == {"location": "SF"}
    assert tc_res.provider_state is not None

    # Streaming error
    provider._client.responses.create = AsyncMock(side_effect=Exception("Connection failed"))
    err_res = await provider.chat_stream([{"role": "user", "content": "Hi"}])
    assert "Connection failed" in err_res.content
    assert err_res.finish_reason == "error"

    # Delta-only archive requests must never be sent without replayed state
    for method in (provider.chat, provider.chat_stream):
        provider._client.responses.create = AsyncMock(side_effect=AssertionError("must not call SDK"))
        res = await method(
            [{"role": "user", "content": "summarize"}],
            provider_context=ProviderCallContext(requires_conversation_state=True),
        )
        assert res.finish_reason == "error" and res.error_should_retry is False
        provider._client.responses.create.assert_not_awaited()
