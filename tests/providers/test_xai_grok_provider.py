from __future__ import annotations

import json
import time
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from nanobot.config.schema import Config
from nanobot.providers.base import LLMUsage
from nanobot.providers.factory import make_provider
from nanobot.providers.oauth_model_catalog import OAuthModelCatalogSnapshot
from nanobot.providers.registry import ProviderModelSpec, find_by_name
from nanobot.providers.xai_grok_provider import (
    DEFAULT_XAI_GROK_MODEL,
    XAIGrokProvider,
    _bounded_error_body,
    _build_headers,
    _build_reasoning_options,
    _build_xai_http_error,
    _request_xai,
    _xai_error_response,
    _XAIHTTPError,
    _XAIIncompleteHostedToolError,
)


def _token(access: str = "subscription-token") -> SimpleNamespace:
    return SimpleNamespace(
        access=access,
        refresh="refresh-token",
        expires=int(time.time() * 1000) + 3_600_000,
        account_id="account",
    )


def _mock_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "nanobot.providers.xai_grok_provider.get_xai_oauth_token",
        lambda **_kwargs: _token(),
    )


def _mock_model_capabilities(
    monkeypatch: pytest.MonkeyPatch,
    *,
    supports_backend_search: bool,
) -> None:
    def fake_catalog(*_args, **_kwargs):
        return OAuthModelCatalogSnapshot(
            models=(
                ProviderModelSpec(
                    id="xai-grok/grok-4.5",
                    label="Grok 4.5",
                    supports_backend_search=supports_backend_search,
                ),
                ProviderModelSpec(
                    id="xai-grok/grok-4.6",
                    label="Grok 4.6",
                    supports_backend_search=supports_backend_search,
                ),
            ),
            source="remote",
            fetched_at=1,
        )

    monkeypatch.setattr(
        "nanobot.providers.xai_grok_provider.get_xai_grok_model_catalog",
        fake_catalog,
    )


def test_registry_reasoning_and_error_body_formatting() -> None:
    # Registry exposes curated x_search models
    spec = find_by_name("xai_grok")
    assert spec is not None
    assert spec.is_oauth is True
    assert spec.backend == "xai_grok"
    assert spec.builtin_models[0].id == DEFAULT_XAI_GROK_MODEL
    assert [model.id for model in spec.builtin_models] == [
        "xai-grok/grok-4.6",
        "xai-grok/grok-4.5",
    ]
    assert spec.builtin_models[0].context_window == 500000
    assert "when supported" in spec.builtin_models[0].description

    # Disabled reasoning effort omits effort key
    assert _build_reasoning_options("none") == {"summary": "concise"}

    # Plain error body redacts bearer token, collapses newlines, and bounds length
    plain_detail = _bounded_error_body("Bearer secret-token\n" + "x" * 1100)
    assert plain_detail is not None
    assert plain_detail.startswith("Bearer [REDACTED] ")
    assert plain_detail.endswith("…")
    assert len(plain_detail) == 1001

    # Client version rejection (426) explains update and preserves body
    raw_upgrade = json.dumps(
        {
            "code": "upgrade-required",
            "message": "Client version 0.2.109 is no longer supported",
        }
    )
    error = _build_xai_http_error(426, httpx.Headers(), raw_upgrade)
    response = _xai_error_response(error)
    assert error.status_code == 426
    assert error.should_retry is False
    assert error.response_body == (
        '{"code":"upgrade-required","message":"Client version 0.2.109 is no longer supported"}'
    )
    assert "xAI requires a newer Grok client version. Update nanobot and try again." in str(error)
    assert error.response_body in str(error)
    assert response.error_status_code == 426
    assert error.response_body in (response.content or "")

    # Large JSON error body redacts camelCase/kebab-case credentials before bounding
    json_detail = _bounded_error_body(
        json.dumps(
            {
                "accessToken": "access-must-not-leak",
                "refresh-token": "refresh-must-not-leak",
                "padding": "x" * 33_000,
            }
        )
    )
    assert json_detail is not None
    assert '"accessToken":"[REDACTED]"' in json_detail
    assert '"refresh-token":"[REDACTED]"' in json_detail
    assert "access-must-not-leak" not in json_detail
    assert "refresh-must-not-leak" not in json_detail
    assert json_detail.endswith("…")
    assert len(json_detail) == 1001


@pytest.mark.asyncio
async def test_provider_request_building_hosted_search_and_factory(monkeypatch) -> None:
    read_file_tool = {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read a file",
            "parameters": {"type": "object"},
        },
    }
    colliding_x_search_tool = {
        "type": "function",
        "function": {
            "name": "x_search",
            "description": "A colliding local tool",
            "parameters": {"type": "object"},
        },
    }
    expected_read_file = {
        "type": "function",
        "name": "read_file",
        "description": "Read a file",
        "parameters": {"type": "object"},
        "strict": False,
    }

    # Case 1: injects hosted x_search, drops colliding local tool, sets required proxy headers
    with monkeypatch.context() as mp:
        _mock_token(mp)
        _mock_model_capabilities(mp, supports_backend_search=True)
        calls: list[tuple[str, dict[str, str], dict[str, Any]]] = []

        async def fake_request(url, headers, body, **_kwargs):
            calls.append((url, headers, body))
            return "answer [[1]](https://x.com/example/status/1)", [], "stop", {}, None

        mp.setattr("nanobot.providers.xai_grok_provider._request_xai", fake_request)
        provider = XAIGrokProvider()
        response = await provider.chat(
            [{"role": "user", "content": "What is happening on X?"}],
            tools=[read_file_tool, colliding_x_search_tool],
            max_tokens=1234,
            temperature=0.2,
            reasoning_effort="high",
        )

        assert response.content == "answer [[1]](https://x.com/example/status/1)"
        url, headers, body = calls[0]
        assert url == "https://cli-chat-proxy.grok.com/v1/responses"
        assert body["model"] == "grok-4.6"
        assert body["tools"] == [expected_read_file, {"type": "x_search"}]
        assert body["max_output_tokens"] == 1234
        assert body["temperature"] == 0.2
        assert body["stream_tool_calls"] is True
        assert body["reasoning"] == {"summary": "concise", "effort": "high"}
        assert body["store"] is False
        assert body["max_turns"] == 5
        assert headers["Authorization"] == "Bearer subscription-token"
        assert headers["X-XAI-Token-Auth"] == "xai-grok-cli"
        assert headers["x-authenticateresponse"] == "authenticate-response"
        assert headers["x-grok-client-identifier"] == "nanobot"
        assert headers["x-grok-client-mode"] == "headless"
        assert headers["x-grok-model-override"] == "grok-4.6"

    # Case 2: explicit parameterized x_search is preserved without catalog lookup
    with monkeypatch.context() as mp:
        _mock_token(mp)
        bodies: list[dict[str, Any]] = []

        def unexpected_catalog_lookup(*_args, **_kwargs):
            raise AssertionError("explicit raw tools must not depend on model catalog metadata")

        async def fake_request_param(_url, _headers, body, **_kwargs):
            bodies.append(body)
            return "ok", [], "stop", {}, None

        mp.setattr(
            "nanobot.providers.xai_grok_provider.get_xai_grok_model_catalog",
            unexpected_catalog_lookup,
        )
        mp.setattr("nanobot.providers.xai_grok_provider._request_xai", fake_request_param)
        hosted_tool = {
            "type": "x_search",
            "allowed_x_handles": ["nanobot_ai"],
            "from_date": "2026-01-01",
        }
        provider = XAIGrokProvider(
            extra_body={
                "parallel_tool_calls": False,
                "tools": [hosted_tool, {"type": "code_interpreter", "container": "auto"}],
            }
        )
        response = await provider.chat(
            [{"role": "user", "content": "search"}],
            tools=[read_file_tool, colliding_x_search_tool],
        )

        assert response.content == "ok"
        assert bodies[0]["parallel_tool_calls"] is False
        assert bodies[0]["tools"] == [
            expected_read_file,
            hosted_tool,
            {"type": "code_interpreter", "container": "auto"},
        ]

    # Case 3: explicit empty tools disables catalog lookup and hosted tool
    with monkeypatch.context() as mp:
        _mock_token(mp)
        bodies = []

        def unexpected_catalog_lookup_empty(*_args, **_kwargs):
            raise AssertionError("explicitly disabled X Search must not fetch model capabilities")

        async def fake_request_empty(_url, _headers, body, **_kwargs):
            bodies.append(body)
            return "ok", [], "stop", {}, None

        mp.setattr(
            "nanobot.providers.xai_grok_provider.get_xai_grok_model_catalog",
            unexpected_catalog_lookup_empty,
        )
        mp.setattr("nanobot.providers.xai_grok_provider._request_xai", fake_request_empty)
        provider = XAIGrokProvider(extra_body={"tools": []})
        response = await provider.chat(
            [{"role": "user", "content": "hello"}],
            tools=[read_file_tool],
        )

        assert response.content == "ok"
        assert bodies[0]["tools"] == [expected_read_file]
        assert "max_turns" not in bodies[0]

    # Case 4: keeps local x_search when model does not support hosted search
    with monkeypatch.context() as mp:
        _mock_token(mp)
        _mock_model_capabilities(mp, supports_backend_search=False)
        bodies = []

        async def fake_request_local(_url, _headers, body, **_kwargs):
            bodies.append(body)
            return "ok", [], "stop", {}, None

        mp.setattr("nanobot.providers.xai_grok_provider._request_xai", fake_request_local)
        provider = XAIGrokProvider()
        local_tools = [
            {
                "type": "function",
                "function": {
                    "name": "x_search",
                    "description": "A local search fallback",
                    "parameters": {"type": "object"},
                },
            }
        ]
        response = await provider.chat([{"role": "user", "content": "search"}], tools=local_tools)

        assert response.content == "ok"
        assert bodies[0]["tools"] == [
            {
                "type": "function",
                "name": "x_search",
                "description": "A local search fallback",
                "parameters": {"type": "object"},
                "strict": False,
            }
        ]
        assert "max_turns" not in bodies[0]
        assert bodies[0]["instructions"] == ""

    # Case 5: factory builds XAIGrokProvider with proxy and explicit body overrides
    with monkeypatch.context() as mp:
        _mock_token(mp)
        _mock_model_capabilities(mp, supports_backend_search=True)
        bodies = []

        async def fake_request_factory(_url, _headers, body, **_kwargs):
            bodies.append(body)
            return "ok", [], "stop", {}, None

        mp.setattr("nanobot.providers.xai_grok_provider._request_xai", fake_request_factory)
        config = Config.model_validate(
            {
                "agents": {
                    "defaults": {
                        "model": "xai-grok/grok-4.5",
                        "provider": "xai_grok",
                    }
                },
                "network": {"proxy": "http://127.0.0.1:7890"},
                "providers": {
                    "xaiGrok": {
                        "useProxy": True,
                        "extraBody": {
                            "parallel_tool_calls": False,
                            "max_turns": 2,
                        },
                    }
                },
            }
        )
        provider = make_provider(config)
        response = await provider.chat([{"role": "user", "content": "hello"}])

        assert isinstance(provider, XAIGrokProvider)
        assert provider.proxy == "http://127.0.0.1:7890"
        assert response.content == "ok"
        assert bodies[0]["parallel_tool_calls"] is False
        assert bodies[0]["max_turns"] == 2
        assert {"type": "x_search"} in bodies[0]["tools"]


@pytest.mark.asyncio
async def test_provider_auth_401_refresh_and_stream_eof_retry(monkeypatch) -> None:
    # Case 1: retries stream EOF before returning content
    with monkeypatch.context() as mp:
        _mock_token(mp)
        _mock_model_capabilities(mp, supports_backend_search=False)
        calls = 0

        async def fake_eof_request(*_args, **_kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                raise ConnectionError("stream ended early")
            return "complete answer", [], "stop", None, None

        mp.setattr("nanobot.providers.xai_grok_provider._request_xai", fake_eof_request)
        provider = XAIGrokProvider()
        provider._CHAT_RETRY_DELAYS = (0,)
        response = await provider.chat_stream_with_retry([{"role": "user", "content": "hello"}])

        assert response.content == "complete answer"
        assert response.finish_reason == "stop"
        assert calls == 2

    # Case 2: refreshes and retries exactly once after 401
    with monkeypatch.context() as mp:
        _mock_model_capabilities(mp, supports_backend_search=False)
        token_calls: list[tuple[str | None, bool]] = []

        def fake_token(*, proxy=None, force_refresh=False):
            token_calls.append((proxy, force_refresh))
            return _token("fresh-token" if force_refresh else "stale-token")

        mp.setattr("nanobot.providers.xai_grok_provider.get_xai_oauth_token", fake_token)
        request_tokens: list[str] = []

        async def fake_401_once(_url, headers, _body, **_kwargs):
            request_tokens.append(headers["Authorization"])
            if len(request_tokens) == 1:
                raise _XAIHTTPError("unauthorized", status_code=401, should_retry=False)
            return "ok", [], "stop", {}, None

        mp.setattr("nanobot.providers.xai_grok_provider._request_xai", fake_401_once)
        provider = XAIGrokProvider(proxy="http://127.0.0.1:7890")
        response = await provider.chat([{"role": "user", "content": "hello"}])

        assert response.content == "ok"
        assert token_calls == [
            ("http://127.0.0.1:7890", False),
            ("http://127.0.0.1:7890", True),
        ]
        assert request_tokens == ["Bearer stale-token", "Bearer fresh-token"]

    # Case 3: second 401 is non-retryable and prompts reauthentication
    with monkeypatch.context() as mp:
        _mock_token(mp)
        _mock_model_capabilities(mp, supports_backend_search=False)

        async def always_unauthorized(*_args, **_kwargs):
            raise _XAIHTTPError(
                "xAI rejected the login. Sign in again with `nanobot provider login xai-grok`.",
                status_code=401,
                should_retry=False,
            )

        mp.setattr("nanobot.providers.xai_grok_provider._request_xai", always_unauthorized)
        provider = XAIGrokProvider()
        response = await provider.chat([{"role": "user", "content": "hello"}])

        assert response.finish_reason == "error"
        assert response.error_status_code == 401
        assert response.error_kind == "http"
        assert response.error_should_retry is False
        assert "nanobot provider login xai-grok" in (response.content or "")


@pytest.mark.asyncio
async def test_raw_response_streams_text_usage_and_hosted_search_lifecycles(monkeypatch) -> None:
    original_client = httpx.AsyncClient

    def _install_sse_client(mp: pytest.MonkeyPatch, events: list[dict[str, Any]], captured: dict[str, Any] | None = None) -> None:
        content = "".join(f"data: {json.dumps(event)}\n\n" for event in events)

        def handler(request: httpx.Request) -> httpx.Response:
            if captured is not None:
                captured["request"] = request
                captured["json"] = json.loads(request.content)
            return httpx.Response(200, content=content, request=request)

        def fake_client(**kwargs) -> httpx.AsyncClient:
            if captured is not None:
                captured["kwargs"] = kwargs
            return original_client(
                transport=httpx.MockTransport(handler),
                timeout=kwargs["timeout"],
            )

        mp.setattr("nanobot.providers.xai_grok_provider.httpx.AsyncClient", fake_client)

    # Case 1: streams text deltas, usage, and inline citations
    with monkeypatch.context() as mp:
        captured: dict[str, Any] = {}
        _install_sse_client(
            mp,
            [
                {"type": "response.output_text.delta", "delta": "Live result "},
                {
                    "type": "response.output_text.delta",
                    "delta": "[[1]](https://x.com/example/status/1)",
                },
                {
                    "type": "response.completed",
                    "response": {
                        "status": "completed",
                        "usage": {"input_tokens": 8, "output_tokens": 4, "total_tokens": 12},
                    },
                },
            ],
            captured,
        )
        deltas: list[str] = []
        result = await _request_xai(
            "https://cli-chat-proxy.grok.com/v1/responses",
            _build_headers("secret", "grok-4.5"),
            {"model": "grok-4.5", "tools": [{"type": "x_search"}]},
            on_content_delta=lambda delta: _append(deltas, delta),
        )

        assert result[0] == "Live result [[1]](https://x.com/example/status/1)"
        assert result[2] == "stop"
        assert result[3] == LLMUsage.reported(input_tokens=8, output_tokens=4)
        assert deltas == ["Live result ", "[[1]](https://x.com/example/status/1)"]
        assert captured["json"]["tools"] == [{"type": "x_search"}]

    # Case 2: streams custom_tool_call hosted x_search lifecycle without leaking output
    with monkeypatch.context() as mp:
        _install_sse_client(
            mp,
            [
                {
                    "type": "response.custom_tool_call_input.done",
                    "item_id": "x-search-1",
                    "input": '{"query":"nanobot oauth"}',
                },
                {
                    "type": "response.output_item.done",
                    "item": {
                        "type": "custom_tool_call",
                        "id": "x-search-1",
                        "name": "x_semantic_search",
                        "input": '{"query":"nanobot oauth"}',
                        "output": [{"text": "large hosted result must not enter activity events"}],
                    },
                },
                {
                    "type": "response.completed",
                    "response": {"status": "completed", "usage": {}},
                },
            ],
        )
        tool_events: list[dict[str, Any]] = []
        result = await _request_xai(
            "https://cli-chat-proxy.grok.com/v1/responses",
            _build_headers("secret", "grok-4.5"),
            {"model": "grok-4.5", "tools": [{"type": "x_search"}]},
            on_tool_call_delta=lambda event: _append(tool_events, event),
        )

        assert result[0] == ""
        assert tool_events == [
            {
                "kind": "hosted_tool",
                "phase": "start",
                "call_id": "x-search-1",
                "name": "x_search",
                "arguments": {"query": "nanobot oauth"},
                "result": None,
            },
            {
                "kind": "hosted_tool",
                "phase": "end",
                "call_id": "x-search-1",
                "name": "x_search",
                "arguments": {"query": "nanobot oauth"},
                "result": {"name": "x_semantic_search"},
            },
        ]
        assert "large hosted result" not in json.dumps(tool_events)

    # Case 3: streams official x_search_call lifecycle
    with monkeypatch.context() as mp:
        _install_sse_client(
            mp,
            [
                {
                    "type": "response.output_item.added",
                    "item": {
                        "type": "x_search_call",
                        "id": "x-search-1",
                        "status": "in_progress",
                        "action": {"query": "nanobot oauth"},
                    },
                },
                {
                    "type": "response.output_item.done",
                    "item": {
                        "type": "x_search_call",
                        "id": "x-search-1",
                        "status": "completed",
                        "action": {"query": "nanobot oauth"},
                    },
                },
                {
                    "type": "response.completed",
                    "response": {"status": "completed", "usage": {}},
                },
            ],
        )
        tool_events = []
        await _request_xai(
            "https://cli-chat-proxy.grok.com/v1/responses",
            _build_headers("secret", "grok-4.6"),
            {"model": "grok-4.6", "tools": [{"type": "x_search"}]},
            on_tool_call_delta=lambda event: _append(tool_events, event),
        )

        assert [(event["phase"], event["name"]) for event in tool_events] == [
            ("start", "x_search"),
            ("end", "x_search"),
        ]
        assert tool_events[-1]["result"] == {"status": "completed"}


@pytest.mark.asyncio
async def test_raw_response_unfinished_hosted_tool_and_http_error_redaction(monkeypatch) -> None:
    original_client = httpx.AsyncClient

    # Case 1: rejects unfinished hosted tool and emits error progress event with usage
    with monkeypatch.context() as mp:
        events = [
            {
                "type": "response.custom_tool_call_input.done",
                "item_id": "x-search-1",
                "input": '{"query":"nanobot oauth"}',
            },
            {"type": "response.output_text.delta", "delta": "I will keep searching."},
            {
                "type": "response.completed",
                "response": {
                    "status": "completed",
                    "usage": {"input_tokens": 8, "output_tokens": 4, "total_tokens": 12},
                },
            },
        ]
        content = "".join(f"data: {json.dumps(event)}\n\n" for event in events)

        def handler_unfinished(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, content=content, request=request)

        def fake_client_unfinished(**kwargs) -> httpx.AsyncClient:
            return original_client(
                transport=httpx.MockTransport(handler_unfinished),
                timeout=kwargs["timeout"],
            )

        mp.setattr("nanobot.providers.xai_grok_provider.httpx.AsyncClient", fake_client_unfinished)
        tool_events: list[dict[str, Any]] = []

        with pytest.raises(_XAIIncompleteHostedToolError) as caught_incomplete:
            await _request_xai(
                "https://cli-chat-proxy.grok.com/v1/responses",
                _build_headers("secret", "grok-4.6"),
                {"model": "grok-4.6", "tools": [{"type": "x_search"}]},
                on_tool_call_delta=lambda event: _append(tool_events, event),
            )

        assert caught_incomplete.value.usage == LLMUsage.reported(input_tokens=8, output_tokens=4)
        assert [event["phase"] for event in tool_events] == ["start", "error"]
        assert "before this hosted tool completed" in tool_events[-1]["error"]

    # Case 2: HTTP 400 error preserves bounded redacted response body
    with monkeypatch.context() as mp:
        raw = json.dumps(
            {
                "code": "invalid-argument",
                "message": "Hosted x_search is not supported by grok-4.5",
                "access_token": "must-not-leak",
            }
        )

        def handler_error(request: httpx.Request) -> httpx.Response:
            return httpx.Response(400, content=raw, request=request)

        def fake_client_error(**kwargs) -> httpx.AsyncClient:
            return original_client(
                transport=httpx.MockTransport(handler_error),
                timeout=kwargs["timeout"],
            )

        mp.setattr("nanobot.providers.xai_grok_provider.httpx.AsyncClient", fake_client_error)

        with pytest.raises(_XAIHTTPError) as caught_http:
            await _request_xai(
                "https://cli-chat-proxy.grok.com/v1/responses",
                _build_headers("secret", "grok-4.5"),
                {"model": "grok-4.5"},
            )

        error = caught_http.value
        assert error.status_code == 400
        assert error.error_code == "invalid-argument"
        assert error.should_retry is False
        assert error.response_body == (
            '{"code":"invalid-argument","message":"Hosted x_search is not supported by '
            'grok-4.5","access_token":"[REDACTED]"}'
        )
        assert f"Response body: {error.response_body}" in str(error)
        assert "must-not-leak" not in str(error)

        provider_response = _xai_error_response(error)
        assert provider_response.error_status_code == 400
        assert provider_response.error_code == "invalid-argument"
        assert error.response_body in (provider_response.content or "")


@pytest.mark.asyncio
async def test_provider_unfinished_hosted_tool_recovery_and_usage_accounting(monkeypatch) -> None:
    # Case 1: recovers once with fresh req-id, notifies on_stream_recover, and sums usage
    with monkeypatch.context() as mp:
        _mock_token(mp)
        _mock_model_capabilities(mp, supports_backend_search=True)
        attempts = 0
        request_ids: list[str] = []
        streamed: list[str] = []
        recovered: list[bool] = []
        first_usage = LLMUsage.reported(input_tokens=10, output_tokens=2)
        second_usage = LLMUsage.reported(input_tokens=11, output_tokens=4)

        async def fake_recover_once(_url, headers, body, **kwargs):
            nonlocal attempts
            attempts += 1
            request_ids.append(headers["x-grok-req-id"])
            assert body["max_turns"] == 5
            if attempts == 1:
                await kwargs["on_content_delta"]("I will keep searching.")
                raise _XAIIncompleteHostedToolError(
                    [{"name": "x_search", "call_id": "search-1"}],
                    usage=first_usage,
                )
            await kwargs["on_content_delta"]("Final researched answer.")
            return "Final researched answer.", [], "stop", second_usage, None

        async def on_recover() -> None:
            recovered.append(True)

        mp.setattr("nanobot.providers.xai_grok_provider._request_xai", fake_recover_once)
        provider = XAIGrokProvider()
        response = await provider.chat_stream_with_retry(
            [{"role": "user", "content": "Search X"}],
            on_content_delta=lambda delta: _append(streamed, delta),
            on_stream_recover=on_recover,
        )

        assert attempts == 2
        assert len(set(request_ids)) == 2
        assert recovered == [True]
        assert streamed == ["I will keep searching.", "Final researched answer."]
        assert response.content == "Final researched answer."
        assert response.usage == first_usage + second_usage

    # Case 2: preserves summed usage when recovery attempt also fails
    with monkeypatch.context() as mp:
        _mock_token(mp)
        _mock_model_capabilities(mp, supports_backend_search=True)
        attempts = 0
        usage = LLMUsage.reported(input_tokens=10, output_tokens=2)

        async def fake_always_incomplete(*_args, **_kwargs):
            nonlocal attempts
            attempts += 1
            raise _XAIIncompleteHostedToolError(
                [{"name": "x_search", "call_id": f"search-{attempts}"}],
                usage=usage,
            )

        mp.setattr("nanobot.providers.xai_grok_provider._request_xai", fake_always_incomplete)
        provider = XAIGrokProvider()
        response = await provider.chat_stream_with_retry(
            [{"role": "user", "content": "Search X"}],
            on_stream_recover=lambda: _append([], True),
        )

        assert attempts == 2
        assert response.finish_reason == "error"
        assert response.usage == usage + usage


async def _append(target: list[Any], value: Any) -> None:
    target.append(value)
