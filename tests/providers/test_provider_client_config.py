from __future__ import annotations

import os
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch, sentinel

import httpx
import pytest
from openai.types.chat import ChatCompletionChunk

import nanobot.providers.openai_codex_provider as codex_provider
import nanobot.providers.openai_compat_provider as openai_compat_provider
from nanobot.config.schema import Config, ProviderConfig
from nanobot.providers.anthropic_provider import AnthropicProvider
from nanobot.providers.base import (
    DEFAULT_STREAM_IDLE_TIMEOUT_S,
    MAX_STREAM_IDLE_TIMEOUT_S,
    resolve_stream_idle_timeout_s,
)
from nanobot.providers.bedrock_provider import BedrockProvider
from nanobot.providers.factory import _provider_extra_headers, provider_signature
from nanobot.providers.openai_compat_provider import (
    OpenAICompatProvider,
    _is_local_endpoint,
)
from nanobot.providers.registry import ProviderSpec, find_by_name


def _make_spec(is_local: bool = False) -> MagicMock:
    spec = MagicMock()
    spec.is_local = is_local
    return spec


# --- Default headers ---


def test_kimi_coding_uses_default_user_agent_header() -> None:
    spec = find_by_name("kimi_coding")

    assert spec is not None
    assert _provider_extra_headers(spec, ProviderConfig()) == {
        "User-Agent": "claude-code/0.1.0",
    }


def test_provider_config_extra_headers_override_defaults() -> None:
    spec = find_by_name("kimi_coding")
    provider = ProviderConfig.model_validate({
        "extraHeaders": {
            "User-Agent": "custom-client/1.0",
            "X-Test": "1",
        },
    })

    assert _provider_extra_headers(spec, provider) == {
        "User-Agent": "custom-client/1.0",
        "X-Test": "1",
    }


def test_provider_signature_tracks_default_extra_headers() -> None:
    config = Config.model_validate({
        "providers": {
            "kimiCoding": {
                "apiKey": "sk-kimi-test",
            },
        },
        "modelPresets": {
            "primary": {
                "provider": "kimi_coding",
                "model": "kimi-for-coding",
            },
        },
        "agents": {
            "defaults": {
                "modelPreset": "primary",
            },
        },
    })

    assert {"User-Agent": "claude-code/0.1.0"} in provider_signature(config)


# --- Environment isolation ---


def test_provider_init_does_not_mutate_shared_env_keys(monkeypatch) -> None:
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)

    openai_spec = find_by_name("openai")
    openrouter_spec = find_by_name("openrouter")
    assert openai_spec is not None and openrouter_spec is not None

    OpenAICompatProvider(
        api_key="sk-openai-secret",
        default_model="gpt-4o",
        spec=openai_spec,
    )
    OpenAICompatProvider(
        api_key="sk-or-secret",
        default_model="openrouter/auto",
        spec=openrouter_spec,
        api_base="https://openrouter.ai/api/v1",
    )

    assert "OPENAI_API_KEY" not in os.environ
    assert "OPENROUTER_API_KEY" not in os.environ


def test_provider_init_preserves_preexisting_env_keys(monkeypatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "preexisting-user-key")

    openai_spec = find_by_name("openai")
    assert openai_spec is not None
    provider = OpenAICompatProvider(
        api_key="sk-from-config",
        default_model="gpt-4o",
        spec=openai_spec,
    )

    assert os.environ["OPENAI_API_KEY"] == "preexisting-user-key"
    assert provider._api_key_for_client == "sk-from-config"


# --- Proxy environment handling ---


class TestLocalEndpointProxyDisabled:

    @pytest.mark.parametrize("api_base,is_local", [
        ("http://localhost:11434/v1", True),
        ("http://192.168.8.188:1234/v1", False),
    ])
    async def test_local_endpoint_bypasses_environment_proxy(self, monkeypatch, api_base, is_local):
        for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"):
            monkeypatch.delenv(name, raising=False)
            monkeypatch.delenv(name.lower(), raising=False)
        monkeypatch.setenv("ALL_PROXY", "http://proxy.example:8123")
        spec = _make_spec(is_local=is_local)
        spec.env_key = ""
        spec.default_api_base = api_base
        provider = OpenAICompatProvider(api_key="test", api_base=api_base, spec=spec)
        async with await provider._ensure_client() as sdk:
            client = sdk._client
            assert client._transport_for_url(httpx.URL(api_base)) is client._transport


class TestCloudEndpointProxyEnabled:

    async def test_cloud_respects_trust_env(self):
        spec = _make_spec(is_local=False)
        spec.env_key = ""
        spec.default_api_base = "https://api.openai.com/v1"
        provider = OpenAICompatProvider(
            api_key="test", api_base=None, spec=spec,
        )
        try:
            await provider._ensure_client()
            client = provider._client._client
            assert client._trust_env is True
        finally:
            await provider.aclose()

    async def test_explicit_provider_proxy_overrides_env(self, monkeypatch):
        spec = _make_spec(is_local=False)
        spec.env_key = ""
        spec.default_api_base = "https://api.openai.com/v1"
        proxy = "http://127.0.0.1:23458"
        monkeypatch.delenv("NANOBOT_OPENAI_COMPAT_TIMEOUT_S", raising=False)

        http_client = MagicMock()
        async_client = MagicMock(return_value=http_client)
        openai_client = MagicMock(return_value=object())
        monkeypatch.setattr(httpx, "AsyncClient", async_client)
        monkeypatch.setattr(openai_compat_provider, "AsyncOpenAI", openai_client)

        provider = OpenAICompatProvider(
            api_key="test",
            api_base=None,
            spec=spec,
            proxy=proxy,
        )
        provider._build_client()

        async_client.assert_called_once_with(
            timeout=120.0,
            proxy=proxy,
            trust_env=False,
            follow_redirects=True,
        )
        assert openai_client.call_args.kwargs["http_client"] is http_client


# --- Local endpoint detection & keepalive ---


class TestIsLocalEndpoint:

    def test_spec_is_local_true(self):
        assert _is_local_endpoint(_make_spec(is_local=True), None) is True

    def test_spec_is_local_false_no_base(self):
        assert _is_local_endpoint(_make_spec(is_local=False), None) is False

    def test_no_spec_no_base(self):
        assert _is_local_endpoint(None, None) is False

    @pytest.mark.parametrize(
        "expected, api_base",
        [
            pytest.param(True, "http://localhost:1234/v1", id="localhost"),
            pytest.param(True, "https://localhost:8080/v1", id="localhost_https"),
            pytest.param(True, "http://127.0.0.1:11434/v1", id="loopback_127"),
            pytest.param(True, "http://192.168.8.188:1234/v1", id="private_192_168"),
            pytest.param(True, "http://10.0.0.5:8000/v1", id="private_10"),
            pytest.param(True, "http://172.16.0.1:1234/v1", id="private_172_16"),
            pytest.param(True, "http://172.31.255.255:1234/v1", id="private_172_31"),
            pytest.param(False, "http://172.32.0.1:1234/v1", id="not_private_172_32"),
            pytest.param(True, "http://host.docker.internal:11434/v1", id="docker_internal"),
            pytest.param(True, "http://[::1]:1234/v1", id="ipv6_loopback"),
            pytest.param(False, "https://api.openai.com/v1", id="public_api"),
            pytest.param(False, "https://openrouter.ai/api/v1", id="openrouter"),
            pytest.param(True, "http://LOCALHOST:1234/v1", id="case_insensitive"),
            pytest.param(True, "http://192.168.1.1:8080/v1/", id="trailing_slash"),
            pytest.param(
                False,
                "https://notlocalhost.example/v1",
                id="public_hostname_containing_localhost_is_not_local",
            ),
            pytest.param(
                False,
                "https://api10.example.com/v1",
                id="public_hostname_containing_private_ip_prefix_is_not_local",
            ),
            pytest.param(True, "192.168.1.1:8080/v1", id="url_without_scheme"),
        ],
    )
    def test_endpoint_locality(self, expected, api_base):
        assert _is_local_endpoint(None, api_base) is expected

    def test_spec_overrides_public_url(self):
        assert _is_local_endpoint(_make_spec(is_local=True), "https://api.example.com/v1") is True


class TestLocalKeepaliveConfig:

    async def test_local_spec_disables_keepalive(self):
        spec = _make_spec(is_local=True)
        spec.env_key = ""
        spec.default_api_base = "http://localhost:11434/v1"
        provider = OpenAICompatProvider(
            api_key="test", api_base="http://localhost:11434/v1", spec=spec,
        )
        try:
            await provider._ensure_client()
            pool = provider._client._client._transport._pool
            assert pool._keepalive_expiry == 0
        finally:
            await provider.aclose()

    async def test_lan_ip_disables_keepalive(self):
        spec = _make_spec(is_local=False)
        spec.env_key = ""
        spec.default_api_base = None
        provider = OpenAICompatProvider(
            api_key="test", api_base="http://192.168.8.188:1234/v1", spec=spec,
        )
        try:
            await provider._ensure_client()
            pool = provider._client._client._transport._pool
            assert pool._keepalive_expiry == 0
        finally:
            await provider.aclose()

    async def test_cloud_keeps_default_keepalive(self):
        spec = _make_spec(is_local=False)
        spec.env_key = ""
        spec.default_api_base = "https://api.openai.com/v1"
        provider = OpenAICompatProvider(
            api_key="test", api_base=None, spec=spec,
        )
        try:
            await provider._ensure_client()
            pool = provider._client._client._transport._pool
            assert pool._keepalive_expiry == 5.0
        finally:
            await provider.aclose()


# --- OpenAI-compat timeouts & Langfuse tracing opt-in/out ---


def _assert_openai_compat_timeout(timeout) -> None:
    assert timeout == 120.0


async def test_openai_compat_provider_defers_sdk_client_until_first_use() -> None:
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_async_openai:
        provider = OpenAICompatProvider(api_key="test-key", api_base="https://example.com/v1")
        mock_async_openai.assert_not_called()
        await provider._ensure_client()

    kwargs = mock_async_openai.call_args.kwargs
    _assert_openai_compat_timeout(kwargs["timeout"])
    assert kwargs["http_client"] is None


async def test_openai_compat_provider_sets_timeout_on_local_http_client() -> None:
    spec = ProviderSpec(
        name="local",
        keywords=(),
        env_key="",
        request_apis=("chat_completions", "responses"),
        is_local=True,
        default_api_base="http://127.0.0.1:11434/v1",
    )

    with (
        patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_async_openai,
        patch(
            "httpx.AsyncClient",
            return_value=sentinel.http_client,
        ) as mock_http_client,
    ):
        provider = OpenAICompatProvider(spec=spec)
        mock_async_openai.assert_not_called()
        await provider._ensure_client()

    client_kwargs = mock_http_client.call_args.kwargs
    _assert_openai_compat_timeout(client_kwargs["timeout"])
    assert client_kwargs["limits"].keepalive_expiry == 0

    openai_kwargs = mock_async_openai.call_args.kwargs
    _assert_openai_compat_timeout(openai_kwargs["timeout"])
    assert openai_kwargs["http_client"] is sentinel.http_client


async def test_openai_compat_provider_timeout_can_be_overridden_by_env(monkeypatch) -> None:
    monkeypatch.setenv("NANOBOT_OPENAI_COMPAT_TIMEOUT_S", "45")

    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_async_openai:
        provider = OpenAICompatProvider(api_key="test-key", api_base="https://example.com/v1")
        await provider._ensure_client()

    assert mock_async_openai.call_args.kwargs["timeout"] == 45.0


async def test_missing_langfuse_warning_recommends_plugin_command(monkeypatch) -> None:
    monkeypatch.setenv("LANGFUSE_SECRET_KEY", "secret")
    monkeypatch.setattr(openai_compat_provider, "AsyncOpenAI", None)

    with (
        patch("importlib.util.find_spec", return_value=None),
        patch("openai.AsyncOpenAI") as mock_async_openai,
        patch("nanobot.providers.openai_compat_provider.logger.warning") as mock_warning,
    ):
        provider = OpenAICompatProvider(api_key="test-key", api_base="https://example.com/v1")
        await provider._ensure_client()

    mock_warning.assert_called_once_with(
        "LANGFUSE_SECRET_KEY is set but langfuse is not installed; "
        "run `nanobot plugins enable langfuse` to enable tracing"
    )
    mock_async_openai.assert_called_once()


async def test_tracing_opt_out_uses_plain_openai_with_env_credentials(monkeypatch) -> None:
    monkeypatch.setenv("LANGFUSE_SECRET_KEY", "test-secret")
    monkeypatch.setattr("nanobot.providers.langfuse.enabled", False)
    monkeypatch.setattr(openai_compat_provider, "AsyncOpenAI", None)
    with patch("openai.AsyncOpenAI") as plain_client, patch("importlib.util.find_spec") as probe:
        provider = OpenAICompatProvider(api_key="test-key", api_base="https://example.com/v1")
        assert await provider._ensure_client() is plain_client.return_value
        probe.assert_not_called()


# --- Stream idle timeout config ---


class _AsyncStream:
    def __init__(self, chunks: list[Any]) -> None:
        self._chunks = chunks
        self._idx = 0
        self.close = AsyncMock()

    def __aiter__(self) -> _AsyncStream:
        return self

    async def __anext__(self) -> Any:
        if self._idx >= len(self._chunks):
            raise StopAsyncIteration
        chunk = self._chunks[self._idx]
        self._idx += 1
        return chunk


class _AnthropicStream(_AsyncStream):
    def __init__(self, chunks: list[Any]) -> None:
        super().__init__(chunks)
        self.get_final_message = AsyncMock(return_value=SimpleNamespace(
            content=[SimpleNamespace(type="text", text="ok")],
            stop_reason="end_turn",
            usage=SimpleNamespace(input_tokens=1, output_tokens=1),
        ))

    async def __aenter__(self) -> _AnthropicStream:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        pass


class _BedrockClient:
    def converse_stream(self, **_kwargs: Any) -> dict[str, Any]:
        return {"stream": iter([
            {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "ok"}}},
            {"messageStop": {"stopReason": "end_turn"}},
        ])}


def test_stream_idle_timeout_parser_rejects_invalid_values() -> None:
    assert resolve_stream_idle_timeout_s(env_value="abc") == DEFAULT_STREAM_IDLE_TIMEOUT_S
    assert resolve_stream_idle_timeout_s(env_value="-1") == DEFAULT_STREAM_IDLE_TIMEOUT_S
    assert resolve_stream_idle_timeout_s(env_value="0") == DEFAULT_STREAM_IDLE_TIMEOUT_S


def test_stream_idle_timeout_parser_accepts_and_clamps_numeric_values() -> None:
    assert resolve_stream_idle_timeout_s(env_value="1.5") == 1.5
    assert resolve_stream_idle_timeout_s(env_value="7200") == MAX_STREAM_IDLE_TIMEOUT_S


@pytest.mark.asyncio
async def test_openai_compat_stream_ignores_invalid_idle_timeout_env(monkeypatch) -> None:
    monkeypatch.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "abc")
    provider = OpenAICompatProvider(api_key="sk-test", api_base="https://example.com/v1")

    chunk = ChatCompletionChunk.model_validate({
        "id": "chatcmpl-timeout",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "test-model",
        "choices": [{"index": 0, "delta": {"content": "ok"}, "finish_reason": "stop"}],
    })
    stream = _AsyncStream([chunk])
    provider._client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(
            create=AsyncMock(return_value=stream),
        )),
    )

    result = await provider.chat_stream(messages=[{"role": "user", "content": "hi"}])

    assert result.content == "ok"
    stream.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_anthropic_stream_ignores_invalid_idle_timeout_env(monkeypatch) -> None:
    monkeypatch.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "abc")
    with patch("anthropic.AsyncAnthropic"):
        provider = AnthropicProvider(api_key="sk-test")
    provider._client = MagicMock()
    provider._client.messages.stream = MagicMock(return_value=_AnthropicStream([]))

    result = await provider.chat_stream(messages=[{"role": "user", "content": "hi"}])

    assert result.content == "ok"


@pytest.mark.asyncio
async def test_bedrock_stream_ignores_invalid_idle_timeout_env(monkeypatch) -> None:
    monkeypatch.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "abc")
    provider = BedrockProvider(region="us-east-1", client=_BedrockClient())

    result = await provider.chat_stream(messages=[{"role": "user", "content": "hi"}])

    assert result.content == "ok"


@pytest.mark.asyncio
async def test_codex_stream_ignores_invalid_idle_timeout_env(monkeypatch) -> None:
    monkeypatch.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "abc")
    original_client = httpx.AsyncClient
    seen: dict[str, float] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, request=request,
            text='data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
        )

    def fake_client(*, timeout: float, verify: bool) -> httpx.AsyncClient:
        seen["timeout"] = timeout
        return original_client(transport=httpx.MockTransport(handler), timeout=timeout)

    monkeypatch.setattr(codex_provider.httpx, "AsyncClient", fake_client)

    await codex_provider._request_codex(
        "https://codex.example/responses",
        {},
        {"input": []},
        verify=True,
    )

    assert seen["timeout"] == 300
