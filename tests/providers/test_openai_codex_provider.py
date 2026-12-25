from __future__ import annotations

import asyncio
import io
import json
import ssl
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from loguru import logger

import nanobot.providers.base as provider_base
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.events import ContextCompactionEvent, EventSink
from nanobot.providers.factory import make_provider
from nanobot.providers.fallback_provider import FallbackProvider
from nanobot.providers.oauth_catalog_cache import OAuthModelCatalogSnapshot
from nanobot.providers.openai_codex_provider import (
    OpenAICodexProvider,
    _build_codex_http_error,
    _build_reasoning_options,
    _codex_error_details,
    _codex_error_response,
    _CodexHTTPError,
    _parse_openai_codex_models,
    _request_codex,
)
from nanobot.providers.openai_responses import (
    build_responses_state,
    responses_state_items,
)
from nanobot.providers.registry import find_by_name


def _mock_codex_token(monkeypatch: pytest.MonkeyPatch) -> None:
    def fake_token(**_kwargs):
        return SimpleNamespace(account_id="acct", access="token")

    fallback = OAuthModelCatalogSnapshot(find_by_name("openai_codex").builtin_models, "fallback", 0)
    monkeypatch.setattr("nanobot.providers.openai_codex_provider.get_openai_codex_model_catalog", lambda _: fallback)
    monkeypatch.setattr(
        "nanobot.providers.openai_codex_provider.get_codex_token",
        fake_token,
    )


async def _append(target: list[str], value: str) -> None:
    target.append(value)


@pytest.fixture
def codex_warning_log(monkeypatch):
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)
    sink = io.StringIO()
    logger.enable("nanobot")
    handler_id = logger.add(
        sink, format="{message}", level="WARNING",
        filter="nanobot.providers.openai_codex_provider", backtrace=True, diagnose=True,
    )
    try:
        yield sink
    finally:
        logger.remove(handler_id)


@pytest.mark.asyncio
async def test_image_failure_preserves_input_and_required_compaction(monkeypatch) -> None:
    scenarios = [
        (None, False, False),
        (1000, False, False),
        (1000, True, False),
        (1000, False, True),
    ]
    for stream in (False, True):
        for input_budget, fail_after_compaction, with_fallback in scenarios:
            with monkeypatch.context() as mp:
                _mock_codex_token(mp)
                provider = OpenAICodexProvider(default_model="gpt-5.6-sol")
                history = {
                    "role": "user",
                    "content": "earlier discussion " * (10 if fail_after_compaction else 1000),
                }
                question = {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "Describe this image."},
                        {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}},
                    ],
                }
                state = build_responses_state(
                    provider=provider._responses_state_provider(),
                    model="gpt-5.6-sol",
                    input_items=[history],
                    output_items=[],
                ).with_pending_messages([question])
                submitted: list[str] = []
                bodies: list[dict[str, Any]] = []
                notices: list[ContextCompactionEvent] = []
                compact_item = {"type": "compaction", "encrypted_content": "synthetic compacted state"}

                async def observe(event, target=notices):
                    if isinstance(event, ContextCompactionEvent):
                        target.append(event)

                async def request(
                    _url,
                    _headers,
                    body,
                    *,
                    _provider=provider,
                    _submitted=submitted,
                    _bodies=bodies,
                    _fail_after=fail_after_compaction,
                    _compact_item=compact_item,
                    **_kwargs,
                ):
                    compacting = body["input"][-1].get("type") == "compaction_trigger"
                    _submitted.append("compaction" if compacting else "generation")
                    _bodies.append(body)
                    if compacting and _fail_after:
                        return provider_base.LLMResponse(
                            content=None,
                            provider_state=build_responses_state(
                                provider=_provider._responses_state_provider(),
                                model="gpt-5.6-sol",
                                input_items=body["input"],
                                output_items=[_compact_item],
                            ),
                        )
                    if len(_submitted) == (2 if _fail_after else 1):
                        raise _CodexHTTPError(
                            "fixture rejection", status_code=400, error_code="unsupported_value",
                        )
                    return provider_base.LLMResponse(content="unexpected repeated generation")

                mp.setattr("nanobot.providers.openai_codex_provider._request_codex", request)
                caller = (
                    FallbackProvider(
                        primary=provider,
                        fallback_presets=[
                            ModelPresetConfig(model="openai-codex/gpt-5.6-sol", provider="openai_codex"),
                        ],
                        provider_factory=lambda _preset, p=provider: p,
                    )
                    if with_fallback
                    else provider
                )
                invoke = caller.chat_stream_with_retry if stream else caller.chat_with_retry
                try:
                    response = await invoke(
                        [history, question],
                        max_tokens=64,
                        retry_mode="persistent" if with_fallback else "standard",
                        provider_context=provider_base.ProviderCallContext(
                            conversation_state=state,
                            context_window_tokens=10000,
                            compaction_input_budget=input_budget,
                            events=EventSink(observe),
                        ),
                    )
                    if input_budget is not None:
                        assert submitted == (
                            ["compaction", "generation"] if fail_after_compaction else ["compaction"]
                        )
                        assert response.finish_reason == "error"
                        assert response.error_status_code == 400
                        assert response.error_code == "unsupported_value"
                        assert question["content"][1]["type"] == "image_url"
                        if fail_after_compaction:
                            assert response.provider_compaction_applied is True
                            assert response.provider_compaction_state is not None
                            assert responses_state_items(response.provider_compaction_state) == [compact_item]
                            assert response.provider_compaction_scope == "prior_context"
                            assert [notice.phase for notice in notices] == ["started", "succeeded"]
                            assert (
                                response.provider_compaction_event_id
                                == notices[0].compaction_id
                                == notices[1].compaction_id
                            )
                        else:
                            assert response.preserve_provider_state_on_error is True
                    else:
                        assert submitted == ["generation"]
                        assert response.finish_reason == "error"
                        assert response.error_status_code == 400
                        assert response.error_code == "unsupported_value"
                        assert "data:image/png;base64,abc" in str(bodies[-1])
                        assert question["content"][1]["type"] == "image_url"
                finally:
                    await provider.aclose()


@pytest.mark.asyncio
async def test_codex_defaults_tls_reuse_and_certificate_verification(monkeypatch) -> None:
    spec = find_by_name("openai_codex")
    assert spec is not None
    assert spec.builtin_models
    assert OpenAICodexProvider().get_default_model() == spec.builtin_models[0].id

    for proxy in (None, "http://127.0.0.1:23458"):
        with monkeypatch.context() as mp:
            _mock_codex_token(mp)
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            context_calls: list[tuple[bool, bool]] = []
            request_contexts: list[object] = []

            def fake_create_ssl_context(
                *,
                verify: bool,
                cert: object = None,
                trust_env: bool = True,
                _calls=context_calls,
                _ctx=context,
            ) -> ssl.SSLContext:
                _ = cert
                _calls.append((verify, trust_env))
                return _ctx

            async def fake_request(_url, _headers, _body, *, verify, _req_ctx=request_contexts, **_kwargs):
                _req_ctx.append(verify)
                await asyncio.sleep(0)
                return provider_base.LLMResponse(content="ok")

            mp.setattr("nanobot.providers.openai_codex_provider.httpx.create_ssl_context", fake_create_ssl_context)
            mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_request)

            provider = OpenAICodexProvider(proxy=proxy)
            responses = await asyncio.gather(*(
                provider.chat([{"role": "user", "content": f"request {index}"}])
                for index in range(3)
            ))
            assert [response.content for response in responses] == ["ok", "ok", "ok"]
            assert context_calls == [(True, True)]
            assert request_contexts == [context, context, context]

    for session_id in (None, "tls-failure"):
        with monkeypatch.context() as mp:
            _mock_codex_token(mp)
            req_contexts: list[ssl.SSLContext] = []
            ws_contexts: list[ssl.SSLContext] = []

            async def fake_connect(_url, _ws=ws_contexts, **kwargs):
                _ws.append(kwargs["ssl"])
                raise ssl.SSLCertVerificationError("CERTIFICATE_VERIFY_FAILED")

            async def fake_cert_request(_url, headers, _body, *, verify, _rc=req_contexts, **_kwargs):
                _rc.append(verify)
                assert headers["Authorization"] == "Bearer token"
                if verify.verify_mode == ssl.CERT_NONE:
                    return provider_base.LLMResponse(content="untrusted response")
                raise httpx.ConnectError("[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed")

            mp.setattr("nanobot.providers.openai_responses.websocket.connect", fake_connect)
            mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_cert_request)
            provider = OpenAICodexProvider()
            try:
                response = await provider.chat(
                    [{"role": "user", "content": "private prompt"}],
                    provider_context=provider_base.ProviderCallContext(session_id=session_id),
                )
            finally:
                await provider.aclose()

            assert response.finish_reason == "error"
            assert "CERTIFICATE_VERIFY_FAILED" in (response.content or "")
            assert len(req_contexts) == 1
            assert req_contexts[0].verify_mode == ssl.CERT_REQUIRED
            assert req_contexts[0].check_hostname is True
            assert ws_contexts == (req_contexts if session_id else [])


@pytest.mark.asyncio
async def test_codex_error_sanitization_classification_and_http_metadata(monkeypatch) -> None:
    raw = "raw upstream body with PRIVATE PROMPT MUST NOT APPEAR"
    message = str(_build_codex_http_error(500, httpx.Headers(), raw))
    assert message == "HTTP 500: Codex API request failed"
    assert "PRIVATE PROMPT MUST NOT APPEAR" not in message

    for raw_err in (
        "PRIVATE PROMPT MUST NOT APPEAR",
        "[]",
        '{"error": "PRIVATE PROMPT MUST NOT APPEAR"}',
        '{"error": {"param": "input[0].content", "message": "PRIVATE PROMPT MUST NOT APPEAR"}}',
        '{"error": {"param": "reasoning.effort", "message": "PRIVATE PROMPT MUST NOT APPEAR"}}',
        '{"error": {"param": "injected\\nlog", "message": "PRIVATE PROMPT MUST NOT APPEAR"}}',
    ):
        param, err_msg = _codex_error_details(raw_err)
        assert err_msg is None, raw_err
        assert param in {None, "input[0].content", "reasoning.effort"}

    fallback_resp = _codex_error_response(
        _CodexHTTPError(
            "ChatGPT usage quota exceeded or rate limit triggered. Please try again later.",
            status_code=429,
        )
    )
    assert fallback_resp.error_status_code == 429
    assert fallback_resp.error_should_retry is True

    for raw_429, expected_retry in (
        ('{"error":{"type":"rate_limit_exceeded","code":"rate_limit_exceeded"}}', True),
        ('{"error":{"type":"insufficient_quota","code":"insufficient_quota"}}', False),
    ):
        assert _build_codex_http_error(429, httpx.Headers(), raw_429).should_retry is expected_retry

    assert _build_reasoning_options(None) == {"summary": "auto"}
    assert _build_reasoning_options("high") == {"summary": "auto", "effort": "high"}
    assert _build_reasoning_options("none") == {"effort": "none"}

    original_client = httpx.AsyncClient
    with monkeypatch.context() as mp:
        def handler_429(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                429,
                headers={"retry-after": "2"},
                json={"error": {"type": "rate_limit_exceeded", "code": "rate_limit_exceeded"}},
                request=request,
            )

        def fake_client_429(*, timeout: int, verify: bool, **_kwargs: object) -> httpx.AsyncClient:
            assert timeout == 300
            assert verify is True
            return original_client(transport=httpx.MockTransport(handler_429), timeout=timeout)

        mp.setattr("nanobot.providers.openai_codex_provider.httpx.AsyncClient", fake_client_429)
        with pytest.raises(_CodexHTTPError) as caught:
            await _request_codex("https://codex.example/responses", {}, {"input": []}, verify=True)

        err = caught.value
        assert str(err) == "ChatGPT usage quota exceeded or rate limit triggered. Please try again later."
        assert err.status_code == 429
        assert err.retry_after == 2.0
        assert err.error_type == "rate_limit_exceeded"
        assert err.error_code == "rate_limit_exceeded"
        assert err.should_retry is True

    secret = "PRIVATE PROMPT MUST NOT BE RETAINED"
    for unsupported in (False, True):
        with monkeypatch.context() as mp:
            def handler_compact(request: httpx.Request, _unsup=unsupported) -> httpx.Response:
                return httpx.Response(
                    400,
                    json={
                        "error": {
                            "message": (
                                f"Unknown input type compaction_trigger; {secret}"
                                if _unsup
                                else f"Invalid compaction_trigger: input exceeds context window; {secret}"
                            ),
                        },
                    },
                    request=request,
                )

            def fake_client_compact(*, timeout: int, verify: bool, _h=handler_compact, **_kwargs: object):
                return original_client(transport=httpx.MockTransport(_h), timeout=timeout)

            mp.setattr("nanobot.providers.openai_codex_provider.httpx.AsyncClient", fake_client_compact)
            with pytest.raises(_CodexHTTPError) as caught:
                await _request_codex(
                    "https://codex.example/responses",
                    {},
                    {"input": [{"type": "compaction_trigger"}]},
                    verify=True,
                )
            assert caught.value.compaction_unsupported is unsupported
            assert secret not in str(caught.value)
            assert not hasattr(caught.value, "body")


@pytest.mark.asyncio
async def test_codex_diagnostic_logging_and_prompt_redaction(monkeypatch, codex_warning_log) -> None:
    from nanobot.utils.log_config import add_console_log_sink

    original_client = httpx.AsyncClient

    with monkeypatch.context() as mp:
        _mock_codex_token(mp)
        safe_msg = (
            "Unsupported value: 'none' is not supported with the 'gpt-6-astra' model. "
            "Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'."
        )

        def handler_safe(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content)
            assert body["model"] == "gpt-6-astra"
            assert body["reasoning"] == {"effort": "none"}
            return httpx.Response(400, headers={"x-request-id": "req-title-test"}, json={
                "error": {
                    "type": "invalid_request_error",
                    "code": "unsupported_value",
                    "param": "reasoning.effort",
                    "message": safe_msg,
                },
                "private": "PRIVATE UPSTREAM BODY",
            })

        mp.setattr(
            "nanobot.providers.openai_codex_provider.httpx.AsyncClient",
            lambda **kwargs: original_client(transport=httpx.MockTransport(handler_safe)),
        )
        provider = OpenAICodexProvider(extra_body={"reasoning": {"effort": "none"}})
        sink = io.StringIO()
        logger.enable("nanobot")
        handler_id = add_console_log_sink(sink)
        try:
            with logger.contextualize(purpose="chat", session_key="websocket:diagnostic"):
                response = await provider.chat(
                    [{"role": "user", "content": "PRIVATE PROMPT MUST NOT APPEAR"}],
                    model="openai-codex/gpt-6-astra",
                )
            logger.warning("Outside chat request")
        finally:
            logger.remove(handler_id)

        assert response.finish_reason == "error"
        log, outside_log = sink.getvalue().splitlines()
        assert "purpose=chat" not in outside_log
        assert "session=websocket:diagnostic" not in outside_log
        for field in (
            "stage=codex_request", "model=gpt-6-astra", "purpose=chat",
            "reasoning_effort=none", "replayed=False", "compaction_applied=False",
            "error_param=reasoning.effort", f"error_message={safe_msg}",
            "request_id=req-title-test", "session=websocket:diagnostic",
        ):
            assert field in log
        assert "PRIVATE" not in log

    for failed_stage in ("codex_compaction", "codex_request"):
        codex_warning_log.seek(0)
        codex_warning_log.truncate(0)
        with monkeypatch.context() as mp:
            _mock_codex_token(mp)
            state_provider = "openai_codex:https://chatgpt.com/backend-api/codex/responses"
            state = build_responses_state(
                provider=state_provider,
                model="gpt-5.6-sol",
                input_items=[{"role": "user", "content": "old question"}],
                output_items=[],
            ).with_pending_messages([{"role": "user", "content": "new question"}])

            async def fake_stage_request(url, headers, body, _stage=failed_stage, _sp=state_provider, **kwargs):
                compacting = body["input"][-1].get("type") == "compaction_trigger"
                if compacting and _stage != "codex_compaction":
                    return provider_base.LLMResponse(
                        content=None,
                        provider_state=build_responses_state(
                            provider=_sp,
                            model="gpt-5.6-sol",
                            input_items=body["input"],
                            output_items=[{"type": "compaction", "encrypted_content": "PRIVATE STATE"}],
                        ),
                    )
                raise _CodexHTTPError(
                    "HTTP 400: Codex API request failed",
                    status_code=400,
                    error_type="invalid_request_error",
                    error_code="unsupported_value",
                    error_param="input[1].type",
                    request_id="req-compaction-test",
                )

            mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_stage_request)
            resp = await OpenAICodexProvider(extra_body={"reasoning": {"effort": "low"}}).chat(
                [{"role": "user", "content": "new question"}],
                reasoning_effort="high",
                provider_context=provider_base.ProviderCallContext(
                    conversation_state=state, compaction_input_budget=10000,
                ),
            )
            assert resp.finish_reason == "error"
            logs = codex_warning_log.getvalue().splitlines()
            assert len(logs) == 1
            log = logs[0]
            assert f"stage={failed_stage}" in log
            assert f"compaction_applied={failed_stage == 'codex_request'}" in log
            assert "replayed=True" in log
            assert "reasoning_effort=low" in log
            assert "error_param=input[1].type" in log
            assert "request_id=req-compaction-test" in log
            assert "PRIVATE STATE" not in log
            assert "Traceback" not in log

    codex_warning_log.seek(0)
    codex_warning_log.truncate(0)
    with monkeypatch.context() as mp:
        _mock_codex_token(mp)
        prompt = "timeout-prompt-canary-38bc7a"

        async def fake_timeout(_url, _headers, body, **_kwargs):
            assert body["input"][0]["content"][0]["text"] == prompt
            raise httpx.ReadTimeout("")

        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_timeout)
        response = await OpenAICodexProvider().chat(
            [{"role": "user", "content": prompt}],
            model="openai-codex/gpt-5.6-sol",
            reasoning_effort="high",
        )
        assert response.content == "Error calling Codex (ReadTimeout): timed out waiting for response"
        logs = codex_warning_log.getvalue().splitlines()
        assert len(logs) == 1
        log = logs[0]
        for field in (
            "Codex API request failed", "stage=codex_request", "type=ReadTimeout",
            "kind=timeout", "retryable=True", "status=None", "error_type=None",
            "error_code=None", "retry_after=None", "summary=ReadTimeout timeout",
            "model=gpt-5.6-sol", "reasoning_effort=high", "replayed=False",
            "compaction_applied=False", "error_param=None", "error_message=None", "request_id=None",
        ):
            assert field in log
        assert prompt not in log
        assert "Traceback" not in log

    sink_diag = io.StringIO()
    handler_diag = logger.add(sink_diag, format="{message}", backtrace=True, diagnose=True)
    try:
        with monkeypatch.context() as mp:
            _mock_codex_token(mp)

            async def fake_timeout_plain(*_a: Any, **_k: Any):
                raise httpx.ReadTimeout("")

            mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_timeout_plain)
            diag_resp = await OpenAICodexProvider().chat(
                [{"role": "user", "content": "PRIVATE PROMPT MUST NOT APPEAR"}],
            )
    finally:
        logger.remove(handler_diag)
    assert diag_resp.error_kind == "timeout"
    assert "Codex API request failed" in sink_diag.getvalue()
    assert "ReadTimeout" in sink_diag.getvalue()
    assert "PRIVATE PROMPT MUST NOT APPEAR" not in sink_diag.getvalue()

    codex_warning_log.seek(0)
    codex_warning_log.truncate(0)
    with monkeypatch.context() as mp:
        _mock_codex_token(mp)
        prompt_500 = "http-prompt-canary-471fde"
        upstream_body = "http-upstream-body-canary-639ca2"
        requests: list[httpx.Request] = []

        def handler_500(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            assert prompt_500.encode() in request.content
            return httpx.Response(
                500,
                headers={"retry-after": "2.5", "x-request-id": "req-http-diagnostic"},
                json={
                    "error": {
                        "type": "server_error",
                        "code": "overloaded",
                        "param": "input[0].content",
                        "message": upstream_body,
                    },
                    "private": upstream_body,
                },
            )

        mp.setattr(
            "nanobot.providers.openai_codex_provider.httpx.AsyncClient",
            lambda **kwargs: original_client(transport=httpx.MockTransport(handler_500)),
        )
        provider_500 = OpenAICodexProvider()
        try:
            resp_500 = await provider_500.chat(
                [{"role": "user", "content": prompt_500}],
                model="openai-codex/gpt-5.6-sol",
                reasoning_effort="high",
            )
        finally:
            await provider_500.aclose()

        assert len(requests) == 1
        assert resp_500.finish_reason == "error"
        assert resp_500.content == "Error calling Codex (CodexHTTPError): HTTP 500: Codex API request failed"
        assert resp_500.error_status_code == 500
        assert resp_500.error_should_retry is True
        logs_500 = codex_warning_log.getvalue().splitlines()
        assert len(logs_500) == 1
        log_500 = logs_500[0]
        for field in (
            "Codex API request failed", "stage=codex_request", "type=CodexHTTPError",
            "kind=http", "retryable=True", "status=500", "error_type=server_error",
            "error_code=overloaded", "retry_after=2.5",
            "summary=HTTP 500 type=server_error code=overloaded", "model=gpt-5.6-sol",
            "reasoning_effort=high", "replayed=False", "compaction_applied=False",
            "error_param=input[0].content", "error_message=None", "request_id=req-http-diagnostic",
        ):
            assert field in log_500
        for secret in (prompt_500, upstream_body):
            assert secret not in log_500
            assert secret not in resp_500.content
        assert "Traceback" not in log_500


@pytest.mark.asyncio
async def test_codex_transport_env_proxy_cache_keys_and_extra_body(monkeypatch) -> None:
    original_client = httpx.AsyncClient
    ok_sse = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n'

    with monkeypatch.context() as mp:
        mp.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "5")
        seen_timeout: dict[str, int] = {}

        def fake_client_timeout(*, timeout: int, verify: bool, **_kwargs: object) -> httpx.AsyncClient:
            seen_timeout["timeout"] = timeout
            return original_client(
                transport=httpx.MockTransport(lambda req: httpx.Response(200, request=req, text=ok_sse)),
                timeout=timeout,
            )

        mp.setattr("nanobot.providers.openai_codex_provider.httpx.AsyncClient", fake_client_timeout)
        await _request_codex("https://codex.example/responses", {}, {"input": []}, verify=True)
        assert seen_timeout["timeout"] == 5

    proxy = "http://127.0.0.1:23458"
    with monkeypatch.context() as mp:
        seen_proxy: dict[str, object] = {}

        def fake_client_proxy(
            *, timeout: int, verify: bool, proxy: str | None = None, trust_env: bool = True,
        ) -> httpx.AsyncClient:
            seen_proxy["proxy"] = proxy
            seen_proxy["trust_env"] = trust_env
            return original_client(
                transport=httpx.MockTransport(lambda req: httpx.Response(200, request=req, text=ok_sse)),
                timeout=timeout,
            )

        mp.setattr("nanobot.providers.openai_codex_provider.httpx.AsyncClient", fake_client_proxy)
        await _request_codex("https://codex.example/responses", {}, {"input": []}, verify=True, proxy=proxy)
        assert seen_proxy == {"proxy": proxy, "trust_env": False}

    with monkeypatch.context() as mp:
        seen_both: dict[str, object] = {}

        def fake_proxy_token(*, proxy=None):
            seen_both["token_proxy"] = proxy
            return SimpleNamespace(account_id="acct", access="token")

        async def fake_proxy_request(url, headers, body, verify, proxy=None, **_kwargs):
            seen_both["request_proxy"] = proxy
            return provider_base.LLMResponse(content="ok")

        mp.setattr("nanobot.providers.openai_codex_provider.get_codex_token", fake_proxy_token)
        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_proxy_request)
        resp = await OpenAICodexProvider(proxy=proxy).chat([{"role": "user", "content": "hello"}])
        assert resp.content == "ok"
        assert seen_both == {"token_proxy": proxy, "request_proxy": proxy}

    with monkeypatch.context() as mp:
        _mock_codex_token(mp)
        bodies: list[dict[str, Any]] = []
        headers_seen: list[dict[str, str]] = []

        async def capture_request(_url, headers, body, **_kwargs):
            bodies.append(body)
            headers_seen.append(headers)
            return provider_base.LLMResponse(content="ok")

        async def http_only(_self, *_args, **_kwargs):
            return None

        mp.setattr("nanobot.providers.openai_responses.websocket.ResponsesWebSocketSession.request", http_only)
        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", capture_request)

        provider = OpenAICodexProvider()
        await provider.chat([
            {"role": "system", "content": "You are nanobot."},
            {"role": "user", "content": "first request"},
            {"role": "assistant", "content": "first answer"},
        ])
        assert "prompt_cache_key" not in bodies[0]
        assert "session-id" not in headers_seen[0]
        assert "service_tier" not in bodies[0]

        bodies.clear()
        headers_seen.clear()
        for session_id, first_request in (
            ("session-a", "first request"),
            ("session-a", "different visible prefix"),
            ("session-b", "first request"),
        ):
            await provider.chat(
                [{"role": "system", "content": "You are nanobot."}, {"role": "user", "content": first_request}],
                provider_context=provider_base.ProviderCallContext(session_id=session_id),
            )
        assert bodies[0]["prompt_cache_key"] == bodies[1]["prompt_cache_key"]
        assert bodies[0]["prompt_cache_key"] != bodies[2]["prompt_cache_key"]
        assert headers_seen[0]["session-id"] != "session-a"
        assert headers_seen[2]["session-id"] != "session-b"
        assert headers_seen[0]["session-id"] == bodies[0]["prompt_cache_key"]
        assert headers_seen[1]["session-id"] == bodies[1]["prompt_cache_key"]
        assert headers_seen[2]["session-id"] == bodies[2]["prompt_cache_key"]

        bodies.clear()
        headers_seen.clear()
        config = Config.model_validate({
            "agents": {"defaults": {"model": "openai-codex/gpt-5.6-sol", "maxTokens": 1}},
            "providers": {
                "openaiCodex": {
                    "extraBody": {
                        "service_tier": "priority",
                        "prompt_cache_key": "explicit-cache-key",
                        "max_output_tokens": 1,
                        "max_completion_tokens": 2,
                        "max_tokens": 3,
                    },
                },
            },
        })
        configured = make_provider(config)
        cfg_resp = await configured.chat([{"role": "user", "content": "hello"}], max_tokens=1)
        assert cfg_resp.content == "ok"
        assert not {"max_tokens", "max_completion_tokens", "max_output_tokens"}.intersection(bodies[0])
        # An ignored limit must not change when nanobot compacts history either.
        auto = ModelPresetConfig(provider="openai_codex", model=configured.get_default_model())
        assert configured.generation == auto.to_generation_settings()
        assert configured.generation.auto_output_limit is None
        assert bodies[0]["service_tier"] == "priority"
        assert bodies[0]["prompt_cache_key"] == "explicit-cache-key"
        assert headers_seen[0]["session-id"] == "explicit-cache-key"


@pytest.mark.asyncio
async def test_codex_error_handling_retries_and_429_semantics(monkeypatch) -> None:
    with monkeypatch.context() as mp:
        _mock_codex_token(mp)

        async def raise_timeout(*_a, **_k):
            raise httpx.ReadTimeout("")

        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", raise_timeout)
        resp = await OpenAICodexProvider().chat([{"role": "user", "content": "hello"}])
        assert resp.finish_reason == "error"
        assert resp.content == "Error calling Codex (ReadTimeout): timed out waiting for response"
        assert resp.error_kind == "timeout"
        assert resp.error_should_retry is True

    with monkeypatch.context() as mp:
        _mock_codex_token(mp)

        provider = OpenAICodexProvider()
        mp.setattr(provider, "_CHAT_RETRY_DELAYS", (0,))
        original_client = httpx.AsyncClient

        async def stream_sse(*first_events: dict[str, Any]):
            calls = 0
            deltas: list[str] = []

            def handle(request: httpx.Request) -> httpx.Response:
                nonlocal calls
                calls += 1
                events = first_events if calls == 1 else (
                    {"type": "response.output_text.delta", "delta": "answer"},
                    {"type": "response.completed", "response": {"status": "completed"}},
                )
                text = "".join(f"data: {json.dumps(event)}\n\n" for event in events)
                return httpx.Response(200, request=request, text=text)

            mp.setattr(httpx, "AsyncClient", lambda **kw: original_client(transport=httpx.MockTransport(handle)))
            result = await provider.chat_stream_with_retry(
                [{"role": "user", "content": "hello"}],
                on_content_delta=lambda text: _append(deltas, text),
            )
            return result, calls, deltas

        for code, failure in (
            ("server_error", {"type": "error", "code": "server_error", "message": "busy"}),
            ("overloaded", {"type": "response.failed", "response": {
                "instructions": "PRIVATE INPUT" * 60, "error": {"code": "overloaded", "message": "busy"},
            }}),
        ):
            resp, calls, deltas = await stream_sse(failure)
            assert calls == 2
            assert resp.finish_reason == "stop"
            assert resp.content == "answer"
            assert deltas == ["answer"]

            resp, calls, deltas = await stream_sse(
                {"type": "response.output_text.delta", "delta": "partial"}, failure,
            )
            assert calls == 1
            assert deltas == ["partial"]
            assert resp.finish_reason == "error"
            assert resp.error_code == code
            assert resp.error_should_retry is True
            assert "PRIVATE INPUT" not in resp.content
            assert provider_base.LLMProvider.is_transient_response(resp) is True

        for code in ("invalid_request_error", "insufficient_quota", "rate_limit_exceeded"):
            resp, calls, deltas = await stream_sse({"type": "error", "code": code, "message": "Request failed"})
            assert calls == 1
            assert deltas == []
            assert resp.finish_reason == "error"
            assert resp.content == "Error calling Codex (RuntimeError): Response failed: Request failed"
            assert provider_base.LLMProvider.is_transient_response(resp) is False

    for err in (httpx.ReadTimeout(""), ConnectionError("stream ended early")):
        with monkeypatch.context() as mp:
            _mock_codex_token(mp)
            calls = 0
            delays: list[float] = []

            async def flaky_request(*_a, _err=err, **_k):
                nonlocal calls
                calls += 1
                if calls == 1:
                    raise _err
                return provider_base.LLMResponse(content="ok")

            async def fake_sleep(delay: float, _delays=delays) -> None:
                _delays.append(delay)

            mp.setattr("nanobot.providers.openai_codex_provider._request_codex", flaky_request)
            mp.setattr(provider_base.asyncio, "sleep", fake_sleep)
            resp = await OpenAICodexProvider().chat_with_retry(messages=[{"role": "user", "content": "hello"}])
            assert resp.content == "ok"
            assert calls == 2
            assert len(delays) == 1
            assert 0.5 <= delays[0] <= 1.0

    with monkeypatch.context() as mp:
        _mock_codex_token(mp)

        async def raise_503(*_a, **_k):
            raise _CodexHTTPError(
                "HTTP 503: backend unavailable",
                status_code=503,
                retry_after=2.5,
                error_type="server_error",
                error_code="overloaded",
            )

        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", raise_503)
        resp = await OpenAICodexProvider().chat([{"role": "user", "content": "hello"}])
        assert resp.finish_reason == "error"
        assert resp.content == "Error calling Codex (CodexHTTPError): HTTP 503: backend unavailable"
        assert resp.error_status_code == 503
        assert resp.error_kind == "http"
        assert resp.error_type == "server_error"
        assert resp.error_code == "overloaded"
        assert resp.retry_after == 2.5
        assert resp.error_should_retry is True

    for error_type, error_code, expected_retry in (
        ("rate_limit_exceeded", "rate_limit_exceeded", True),
        ("insufficient_quota", "insufficient_quota", False),
    ):
        with monkeypatch.context() as mp:
            _mock_codex_token(mp)

            async def raise_429(*_a, _et=error_type, _ec=error_code, _er=expected_retry, **_k):
                raise _CodexHTTPError(
                    "ChatGPT usage quota exceeded or rate limit triggered. Please try again later.",
                    status_code=429,
                    error_type=_et,
                    error_code=_ec,
                    should_retry=_er,
                )

            mp.setattr("nanobot.providers.openai_codex_provider._request_codex", raise_429)
            resp = await OpenAICodexProvider().chat([{"role": "user", "content": "hello"}])
            assert resp.error_status_code == 429
            assert resp.error_type == error_type
            assert resp.error_code == error_code
            assert resp.error_should_retry is expected_retry


@pytest.mark.asyncio
async def test_codex_replay_streaming_tools_and_session_fast_mode(monkeypatch) -> None:
    from nanobot.providers.model_options import ModelOptions

    with monkeypatch.context() as mp:
        _mock_codex_token(mp)
        provider = OpenAICodexProvider(default_model="openai-codex/gpt-5.6-sol")
        state = build_responses_state(
            provider=provider._responses_state_provider(),
            model="gpt-5.6-sol",
            input_items=[{
                "id": "msg_user",
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "Check the weather"}],
            }],
            output_items=[
                {"id": "rs_reasoning", "type": "reasoning", "encrypted_content": "opaque reasoning", "summary": []},
                {
                    "id": "fc_read",
                    "type": "function_call",
                    "call_id": "call_read",
                    "name": "read_file",
                    "arguments": '{"path":"weather/SKILL.md"}',
                    "status": "completed",
                },
            ],
        )
        replay_bodies: list[dict[str, Any]] = []

        async def capture_replay(_url, _headers, body, **_kwargs):
            replay_bodies.append(body)
            return provider_base.LLMResponse(content="done")

        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", capture_replay)
        resp = await provider.chat(
            [{"role": "user", "content": "Check the weather"}],
            provider_context=provider_base.ProviderCallContext(
                conversation_state=state.with_pending_messages([{
                    "role": "tool",
                    "tool_call_id": "call_read|fc_read",
                    "content": "weather skill contents",
                }]),
            ),
        )
        assert resp.content == "done"
        assert len(replay_bodies) == 1
        input_items = replay_bodies[0]["input"]
        assert [item.get("type") for item in input_items] == [
            "message", "reasoning", "function_call", "function_call_output",
        ]
        assert all("id" not in item for item in input_items)
        assert input_items[1]["encrypted_content"] == "opaque reasoning"
        assert input_items[2]["call_id"] == "call_read"
        assert input_items[3]["call_id"] == "call_read"

    with monkeypatch.context() as mp:
        _mock_codex_token(mp)

        async def fake_stream_req(
            url, headers, body, verify, proxy=None,
            on_content_delta=None, on_thinking_delta=None, on_tool_call_delta=None,
        ):
            _ = url, headers, verify, proxy, on_tool_call_delta
            assert body["reasoning"] == {"summary": "auto", "effort": "medium"}
            if on_content_delta:
                await on_content_delta("answer")
            if on_thinking_delta:
                await on_thinking_delta("summary")
            return provider_base.LLMResponse(
                content="answer",
                finish_reason="stop",
                usage=provider_base.LLMUsage.reported(input_tokens=10, output_tokens=5),
                reasoning_content="summary",
            )

        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_stream_req)
        content_deltas: list[str] = []
        thinking_deltas: list[str] = []
        stream_resp = await OpenAICodexProvider().chat_stream(
            [{"role": "user", "content": "hi"}],
            reasoning_effort="medium",
            on_content_delta=lambda delta: _append(content_deltas, delta),
            on_thinking_delta=lambda delta: _append(thinking_deltas, delta),
        )
        assert content_deltas == ["answer"]
        assert thinking_deltas == ["summary"]
        assert stream_resp.content == "answer"
        assert stream_resp.usage == provider_base.LLMUsage.reported(input_tokens=10, output_tokens=5)
        assert stream_resp.reasoning_content == "summary"

    with monkeypatch.context() as mp:
        _mock_codex_token(mp)
        captured: dict[str, Any] = {}

        async def capture_tool(_url, _headers, body, **_kwargs):
            captured.update(body)
            return provider_base.LLMResponse(content="ok")

        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", capture_tool)
        parameters = {"type": "object", "properties": {"query": {"type": "string"}}, "required": []}
        tool_resp = await OpenAICodexProvider().chat(
            [{"role": "user", "content": "Search issues"}],
            tools=[{"type": "function", "function": {"name": "list_issues", "parameters": parameters}}],
        )
        assert tool_resp.content == "ok"
        assert captured["tools"][0]["strict"] is False
        assert captured["tools"][0]["parameters"] == parameters

    with monkeypatch.context() as mp:
        _mock_codex_token(mp)
        bodies = []

        async def capture_mode(_url, _headers, body, **_kwargs):
            bodies.append(body)
            return provider_base.LLMResponse(content="ok")

        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", capture_mode)
        snapshot = OAuthModelCatalogSnapshot(_parse_openai_codex_models({"models": [{
            "slug": "test-future", "multi_agent_reasoning_effort": "high",
            "supported_reasoning_levels": ["high", "max", "ultra", "persistent"],
            "service_tiers": [{"id": "priority"}],
        }, {
            "slug": "test-legacy-speed",
            "supported_reasoning_levels": ["high", "max"],
            "service_tiers": [],
            "additional_speed_tiers": ["fast", "ultrafast"],
        }, {"slug": "test-unlisted-tiers", "supported_reasoning_levels": ["high", "max", "ultra"]}]}), "remote", 0)
        assert snapshot.find("test-legacy-speed").supports_ultrafast is True
        mp.setattr("nanobot.providers.openai_codex_provider.get_openai_codex_model_catalog", lambda _: snapshot)
        provider = OpenAICodexProvider(default_model="openai-codex/test-future")
        messages = [{"role": "system", "content": "Existing instructions"}, {"role": "user", "content": "hello"}]
        for override in ("Ultra", "persistent", None):
            result = await provider.chat(messages, reasoning_effort="max", provider_context=provider_base.ProviderCallContext(
                model_options=ModelOptions(override, True),
            ))
            assert result.content == "ok"
        assert [body["reasoning"]["effort"] for body in bodies] == ["high", "disabled", "max"]
        assert all(body["instructions"] == "Existing instructions" for body in bodies)
        result = await provider.chat(messages, provider_context=provider_base.ProviderCallContext(
            model_options=ModelOptions(codex_fast_mode="ultrafast"),
        ))
        assert result.finish_reason == "error" and len(bodies) == 3
        result = await provider.chat(messages, model="test-unlisted-tiers", provider_context=provider_base.ProviderCallContext(
            model_options=ModelOptions("persistent"),
        ))
        assert result.finish_reason == "error" and result.error_should_retry is False and len(bodies) == 3
        result = await provider.chat(messages, model="test-unlisted-tiers", provider_context=provider_base.ProviderCallContext(
            model_options=ModelOptions("ultra", "ultrafast"),
        ))
        assert result.content == "ok" and bodies[-1]["service_tier"] == "ultrafast"
        assert bodies[-1]["reasoning"]["effort"] == "max"
        mp.setattr(
            "nanobot.providers.openai_codex_provider.get_openai_codex_model_catalog",
            lambda _: OAuthModelCatalogSnapshot(find_by_name("openai_codex").builtin_models, "fallback", 0),
        )
        result = await provider.chat(messages, model="unlisted-on-fallback", provider_context=provider_base.ProviderCallContext(
            model_options=ModelOptions("ultra"),
        ))
        assert result.finish_reason == "error" and result.error_should_retry is False and len(bodies) == 4
        await provider.aclose()

    for configured in (None, "priority"):
        with monkeypatch.context() as mp:
            _mock_codex_token(mp)
            bodies: list[dict[str, Any]] = []

            async def capture_fast(_url, _headers, body, _b=bodies, **_kwargs):
                _b.append(body)
                return provider_base.LLMResponse(content="synthetic answer")

            mp.setattr("nanobot.providers.openai_codex_provider._request_codex", capture_fast)
            extra_body: dict[str, Any] = {"text": {"verbosity": "low"}}
            if configured is not None:
                extra_body["service_tier"] = configured
            provider = OpenAICodexProvider(extra_body=extra_body)
            for choice in (None, True, False, None):
                await provider.chat(
                    [{"role": "user", "content": "synthetic prompt"}],
                    reasoning_effort="low",
                    provider_context=provider_base.ProviderCallContext(
                        model_options=ModelOptions(codex_fast_mode=choice),
                    ),
                )
            assert [b.get("service_tier") for b in bodies] == [configured, "priority", None, configured]
            assert all(b["reasoning"]["effort"] == "low" for b in bodies)
            assert all(b["text"] == {"verbosity": "low"} for b in bodies)
            assert extra_body == {
                "text": {"verbosity": "low"},
                **({"service_tier": configured} if configured else {}),
            }
            await provider.aclose()

    with monkeypatch.context() as mp:
        _mock_codex_token(mp)
        preset_bodies: list[dict[str, Any]] = []

        async def capture_preset(_url, _headers, body, **_kwargs):
            preset_bodies.append(body)
            return provider_base.LLMResponse(content="synthetic answer")

        mp.setattr("nanobot.providers.openai_codex_provider._request_codex", capture_preset)
        config = Config.model_validate({
            "providers": {"openaiCodex": {"extraBody": {"service_tier": "priority"}}},
            "modelPresets": {
                "standard": {
                    "model": "gpt-6.2-sol",
                    "provider": "openai_codex",
                    "codexFastMode": "ultrafast",
                    "extraBody": {"reasoning": {"effort": "high", "summary": "detailed"}},
                },
            },
        })
        preset_provider = make_provider(config, preset_name="standard")
        try:
            for options in (
                ModelOptions(),
                ModelOptions("low", True),
                ModelOptions(codex_fast_mode=False),
                ModelOptions(codex_fast_mode="ultrafast"),
                ModelOptions(),
            ):
                await preset_provider.chat(
                    [{"role": "user", "content": "synthetic prompt"}],
                    reasoning_effort=options.reasoning_effort,
                    provider_context=provider_base.ProviderCallContext(model_options=options),
                )
        finally:
            await preset_provider.aclose()
        assert [b.get("service_tier") for b in preset_bodies] == [
            "ultrafast", "priority", None, "ultrafast", "ultrafast",
        ]
        assert "service_tier" not in preset_bodies[2]
        assert [b["reasoning"] for b in preset_bodies] == [
            {"effort": effort, "summary": "detailed"} for effort in ["high", "low", "high", "high", "high"]
        ]


@pytest.mark.asyncio
async def test_codex_compacts_at_ninety_percent_and_disables_unsupported(monkeypatch) -> None:
    for inline_compaction in (False, True):
        with monkeypatch.context() as mp:
            _mock_codex_token(mp)
            provider = OpenAICodexProvider(default_model="openai-codex/gpt-5.6-sol")
            state_provider = provider._responses_state_provider()
            state = build_responses_state(
                provider=state_provider,
                model="gpt-5.6-sol",
                input_items=[{"type": "message", "role": "user", "content": "old question"}],
                output_items=[
                    {"type": "reasoning", "encrypted_content": "old opaque reasoning"},
                    {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "old answer"}],
                    },
                ],
                usage=provider_base.LLMUsage.reported(input_tokens=90, output_tokens=5),
            )
            bodies: list[dict[str, Any]] = []
            timeline: list[str] = []
            notices: list[ContextCompactionEvent] = []

            async def observe(event, _tl=timeline, _n=notices) -> None:
                if isinstance(event, ContextCompactionEvent):
                    _tl.append(event.phase)
                    _n.append(event)

            async def answer_delta(text: str, _tl=timeline) -> None:
                _tl.append(f"answer:{text}")

            async def fake_request(
                url, headers, body, verify, proxy=None,
                on_content_delta=None, on_thinking_delta=None, on_tool_call_delta=None,
                _bodies=bodies, _tl=timeline, _prov=provider, _sp=state_provider, _inline=inline_compaction,
            ):
                _ = (url, headers, verify, proxy, on_thinking_delta, on_tool_call_delta)
                _bodies.append(body)
                if body["input"][-1].get("type") == "compaction_trigger":
                    _tl.append("compact-request")
                    compact_item = {"type": "compaction", "encrypted_content": "compacted opaque state"}

                    async def compact_events():
                        yield {
                            "type": "response.completed",
                            "response": {
                                "status": "completed",
                                "output": [compact_item],
                                "usage": {"input_tokens": 95, "output_tokens": 2},
                            },
                        }

                    return await _prov._responses.consume(compact_events(), provider=_sp, body=body)
                _tl.append("generation-request")

                async def answer_events():
                    yield {"type": "response.output_text.delta", "delta": "done"}
                    yield {
                        "type": "response.completed",
                        "response": {
                            "status": "completed",
                            "output": [
                                *([{"type": "compaction", "encrypted_content": "new inline state"}] if _inline else []),
                                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "done"}]},
                            ],
                        },
                    }

                return await _prov._responses.consume(
                    answer_events(), provider=_sp, body=body, on_content_delta=on_content_delta,
                )

            mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_request)
            response = await provider.chat_stream_with_retry(
                [{"role": "system", "content": "system"}, {"role": "user", "content": "new question"}],
                max_tokens=5,
                on_content_delta=answer_delta,
                provider_context=provider_base.ProviderCallContext(
                    conversation_state=state.with_pending_messages([{"role": "user", "content": "new question"}]),
                    context_window_tokens=100,
                    events=EventSink(observe),
                ),
            )
            assert timeline == ["started", "compact-request", "succeeded", "generation-request", "answer:done"]
            assert all(notice.reason == "provider_native" for notice in notices)
            assert len({notice.compaction_id for notice in notices}) == 1
            assert response.provider_compaction_event_id == (None if inline_compaction else notices[0].compaction_id)
            assert response.content == "done"
            assert response.provider_compaction_applied is True
            assert response.provider_compaction_state is not None
            assert response.provider_compaction_scope == ("current_request" if inline_compaction else "prior_context")
            assert responses_state_items(response.provider_compaction_state) == [{
                "type": "compaction",
                "encrypted_content": "new inline state" if inline_compaction else "compacted opaque state",
            }]
            assert len(bodies) == 2
            assert bodies[0]["input"][-1] == {"type": "compaction_trigger"}
            assert not any(
                item.get("role") == "user" and "new question" in str(item.get("content"))
                for item in bodies[0]["input"]
            )
            compacted_entry = {"type": "compaction", "encrypted_content": "compacted opaque state"}
            assert compacted_entry in bodies[1]["input"]
            assert bodies[1]["input"].index(compacted_entry) < next(
                index
                for index, item in enumerate(bodies[1]["input"])
                if item.get("role") == "user" and "new question" in str(item.get("content"))
            )
            assert not any(item.get("type") == "reasoning" for item in bodies[1]["input"])
            assert any(
                item.get("role") == "user" and "new question" in str(item.get("content"))
                for item in bodies[1]["input"]
            )

    for retry in (False, True):
        with monkeypatch.context() as mp:
            _mock_codex_token(mp)
            provider = OpenAICodexProvider(default_model="openai-codex/gpt-5.6-sol")
            state = build_responses_state(
                provider=provider._responses_state_provider(),
                model="gpt-5.6-sol",
                input_items=[{"type": "message", "role": "user", "content": "old"}],
                output_items=[{"type": "reasoning", "encrypted_content": "opaque"}],
                usage=provider_base.LLMUsage.reported(input_tokens=90, output_tokens=5),
            )
            bodies: list[dict[str, Any]] = []
            notices: list[ContextCompactionEvent] = []

            async def observe_unsup(event, _n=notices) -> None:
                if isinstance(event, ContextCompactionEvent):
                    _n.append(event)

            async def fake_unsup_request(_url, _headers, body, _b=bodies, **_kwargs):
                _b.append(body)
                if body["input"][-1].get("type") == "compaction_trigger":
                    raise _CodexHTTPError(
                        "HTTP 400: Codex API request failed",
                        status_code=400,
                        compaction_unsupported=True,
                    )
                return provider_base.LLMResponse(content="done")

            mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_unsup_request)
            call = provider.chat_with_retry if retry else provider.chat
            response = await call(
                [{"role": "user", "content": "new"}],
                max_tokens=5,
                provider_context=provider_base.ProviderCallContext(
                    conversation_state=state.with_pending_messages([{"role": "user", "content": "new"}]),
                    context_window_tokens=100,
                    events=EventSink(observe_unsup),
                ),
            )
            assert response.content == "done"
            assert [notice.phase for notice in notices] == ["started", "failed"]
            assert all(notice.reason == "provider_native" for notice in notices)
            assert len({notice.compaction_id for notice in notices}) == 1
            assert len(bodies) == 2
            assert bodies[0]["input"][-1] == {"type": "compaction_trigger"}
            assert bodies[1]["input"][-1] != {"type": "compaction_trigger"}
            assert provider.supports_native_compaction() is False


@pytest.mark.asyncio
async def test_codex_compaction_retries_share_one_lifecycle(monkeypatch) -> None:
    for stream in (False, True):
        for outcome in ("succeeded", "failed", "cancelled"):
            with monkeypatch.context() as mp:
                _mock_codex_token(mp)
                provider = OpenAICodexProvider(default_model="openai-codex/gpt-5.6-sol")
                state_provider = provider._responses_state_provider()
                state = build_responses_state(
                    provider=state_provider,
                    model="gpt-5.6-sol",
                    input_items=[{"type": "message", "role": "user", "content": "old"}],
                    output_items=[{"type": "reasoning", "encrypted_content": "opaque"}],
                )
                notices: list[ContextCompactionEvent] = []
                counts = {"attempts": 0, "generations": 0}
                waiting = asyncio.Event()

                async def observe(event, _n=notices) -> None:
                    if isinstance(event, ContextCompactionEvent):
                        _n.append(event)

                async def fake_request(
                    _url, _headers, body, _c=counts, _out=outcome, _sp=state_provider, **_kwargs,
                ):
                    if body["input"][-1].get("type") != "compaction_trigger":
                        _c["generations"] += 1
                        return provider_base.LLMResponse(content="done")
                    _c["attempts"] += 1
                    if _out != "succeeded" or _c["attempts"] <= 2:
                        raise httpx.ReadTimeout("synthetic compaction timeout")
                    return provider_base.LLMResponse(
                        content=None,
                        provider_state=build_responses_state(
                            provider=_sp,
                            model="gpt-5.6-sol",
                            input_items=body["input"],
                            output_items=[{"type": "compaction", "encrypted_content": "compacted"}],
                        ),
                    )

                async def retry_wait(*_args, _w=waiting, _n=notices, _out=outcome, **_kwargs) -> None:
                    _w.set()
                    assert [notice.phase for notice in _n] == ["started"]
                    if _out == "cancelled":
                        await asyncio.Future()

                mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_request)
                mp.setattr(provider, "_sleep_with_heartbeat", retry_wait)
                context = provider_base.ProviderCallContext(
                    conversation_state=state.with_pending_messages([{"role": "user", "content": "new"}]),
                    context_window_tokens=4000,
                    compaction_input_budget=10000,
                    events=EventSink(observe),
                )
                call = provider.chat_stream_with_retry if stream else provider.chat_with_retry
                task = asyncio.create_task(call(
                    [{"role": "user", "content": "new"}], max_tokens=5, provider_context=context,
                ))
                if outcome == "cancelled":
                    await asyncio.wait_for(waiting.wait(), timeout=2)
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                else:
                    response = await task
                    assert response.finish_reason == ("stop" if outcome == "succeeded" else "error")
                    assert counts["attempts"] == (
                        3 if outcome == "succeeded" else len(provider._CHAT_RETRY_DELAYS) + 1
                    )
                    assert counts["generations"] == (1 if outcome == "succeeded" else 0)
                    if outcome == "succeeded":
                        assert response.provider_compaction_event_id == notices[0].compaction_id

                assert [notice.phase for notice in notices] == ["started", outcome]
                assert len({notice.compaction_id for notice in notices}) == 1
                assert all(notice.reason == "provider_native" for notice in notices)

                if outcome == "succeeded":
                    first_id = notices[0].compaction_id
                    notices.clear()
                    response = await call(
                        [{"role": "user", "content": "new"}], max_tokens=5, provider_context=context,
                    )
                    assert [notice.phase for notice in notices] == ["started", "succeeded"]
                    assert notices[0].compaction_id != first_id
                    assert response.provider_compaction_event_id == notices[0].compaction_id


@pytest.mark.asyncio
async def test_codex_native_compaction_terminal_survives_cancellation(monkeypatch) -> None:
    for retry in (False, True):
        for cancel_during in ("compaction", "terminal", "generation"):
            with monkeypatch.context() as mp:
                _mock_codex_token(mp)
                provider = OpenAICodexProvider(default_model="openai-codex/gpt-5.6-sol")
                state_provider = provider._responses_state_provider()
                state = build_responses_state(
                    provider=state_provider,
                    model="gpt-5.6-sol",
                    input_items=[{"type": "message", "role": "user", "content": "old"}],
                    output_items=[{"type": "reasoning", "encrypted_content": "opaque"}],
                    usage=provider_base.LLMUsage.reported(input_tokens=90, output_tokens=5),
                )
                entered = asyncio.Event()
                settle = asyncio.Event()
                notices: list[ContextCompactionEvent] = []
                requests: list[str] = []

                async def observe(event, _n=notices, _cd=cancel_during, _ent=entered, _set=settle) -> None:
                    if isinstance(event, ContextCompactionEvent):
                        _n.append(event)
                        if _cd == "terminal" and event.phase == "succeeded":
                            _ent.set()
                            await _set.wait()

                async def fake_request(
                    _url, _headers, body, _req=requests, _cd=cancel_during, _ent=entered, _sp=state_provider, **_kwargs,
                ):
                    stage = "compaction" if body["input"][-1].get("type") == "compaction_trigger" else "generation"
                    _req.append(stage)
                    if stage == _cd:
                        _ent.set()
                        await asyncio.Future()
                    return provider_base.LLMResponse(
                        content=None,
                        provider_state=build_responses_state(
                            provider=_sp,
                            model="gpt-5.6-sol",
                            input_items=body["input"],
                            output_items=[{"type": "compaction", "encrypted_content": "compacted"}],
                        ),
                    )

                mp.setattr("nanobot.providers.openai_codex_provider._request_codex", fake_request)
                call = provider.chat_with_retry if retry else provider.chat
                task = asyncio.create_task(call(
                    [{"role": "user", "content": "new"}],
                    max_tokens=5,
                    provider_context=provider_base.ProviderCallContext(
                        conversation_state=state.with_pending_messages([{"role": "user", "content": "new"}]),
                        context_window_tokens=100,
                        events=EventSink(observe),
                    ),
                ))
                await asyncio.wait_for(entered.wait(), timeout=2)
                task.cancel()
                settle.set()
                with pytest.raises(asyncio.CancelledError):
                    await task
                terminal = "cancelled" if cancel_during == "compaction" else "succeeded"
                assert [notice.phase for notice in notices] == ["started", terminal]
                assert all(notice.reason == "provider_native" for notice in notices)
                assert len({notice.compaction_id for notice in notices}) == 1
                assert requests == (["compaction", "generation"] if cancel_during == "generation" else ["compaction"])


@pytest.mark.asyncio
async def test_persistent_time_is_turn_local_and_not_a_transcript_instruction(monkeypatch):
    from datetime import datetime, timedelta, timezone

    from nanobot.providers import codex_persistent
    from nanobot.providers.model_options import ModelOptions

    _mock_codex_token(monkeypatch)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    monkeypatch.setattr(codex_persistent, "utc_now", lambda: now)
    models = _parse_openai_codex_models({"models": [{
        "slug": "test", "supported_reasoning_levels": ["high", "persistent"],
        "model_messages": {
            "persistent_instructions": "Ask via {{ async_message_tool }}.",
            "persistent_turn_budget": {
                "instructions": "Verify before finishing.", "deadline_template": "Until {{ deadline }}",
                "budget_seconds": 120, "refresh_interval_seconds": 60,
            },
        },
    }]})
    monkeypatch.setattr(
        "nanobot.providers.openai_codex_provider.get_openai_codex_model_catalog",
        lambda _: OAuthModelCatalogSnapshot(models, "remote", 0),
    )
    provider = OpenAICodexProvider(default_model="test")
    bodies = []

    async def capture(_url, _headers, body, **_kwargs):
        bodies.append(body)
        return provider_base.LLMResponse(content="done")

    monkeypatch.setattr("nanobot.providers.openai_codex_provider._request_codex", capture)
    messages = [{"role": "system", "content": "Existing instructions"}, {"role": "user", "content": "hello"}]
    clock = codex_persistent.TurnClock()

    async def send(turn, effort="persistent"):
        result = await provider.chat(messages, provider_context=provider_base.ProviderCallContext(
            model_options=ModelOptions(effort), turn_clock=turn,
        ))
        assert result.content == "done"
        return bodies[-1]

    first = await send(clock)
    assert first["instructions"].startswith("Existing instructions\n")
    assert "Until 2026-01-01 00:02:00 UTC" in first["input"][-1]["content"]
    assert "{{" not in first["instructions"]
    assert "<persistent_mode>" not in json.dumps(first["input"])
    now += timedelta(seconds=59)
    messages.append({"role": "user", "content": "additional constraint"})
    followup = await send(clock)
    assert first["instructions"] == followup["instructions"]
    assert "00:00:59 UTC" in followup["input"][-1]["content"]
    other = await send(codex_persistent.TurnClock())
    assert "00:02:59 UTC" in other["input"][-1]["content"]
    now += timedelta(seconds=1)
    renewed = await send(clock)
    assert "00:03:00 UTC" in renewed["input"][-1]["content"]
    assert first["instructions"] == renewed["instructions"]
    assert await send(clock) == renewed
    for ordinary in (await send(clock, "high"), await send(None)):
        assert ordinary["instructions"] == "Existing instructions"
        assert "current_time_reminder" not in json.dumps(ordinary)
    await provider.aclose()


def test_codex_budget_fields_are_optional_and_cannot_renew_by_accident():
    from datetime import timedelta

    from nanobot.providers.codex_persistent import PersistentMode, TurnBudget, TurnClock

    fields = {"instructions": "Verify", "deadline_template": "By {{ deadline }}", "budget_seconds": 30}
    clock = TurnClock()
    for refresh in (None, 0, -1, True, "15"):
        budget = TurnBudget.parse({**fields, "refresh_interval_seconds": refresh})
        assert budget is not None
        assert clock.deadline(budget, clock.anchor + timedelta(seconds=45)) == clock.anchor + timedelta(seconds=30)
    for seconds in (None, 0, True, -10, 2**32):
        assert TurnBudget.parse({**fields, "budget_seconds": seconds}) is None
    mode = PersistentMode.parse({"persistent_instructions": "", "persistent_turn_budget": {}})
    assert mode.instructions == "" and mode.budget is None


def test_responses_state_before_input_skips_persistent_time_reminders():
    from nanobot.providers.openai_responses.state import (
        build_responses_state,
        responses_state_before_input,
        responses_state_items,
    )

    state = build_responses_state(
        provider="openai_codex:test",
        model="gpt-6.3-astra",
        input_items=[
            {"role": "user", "content": [{"type": "input_text", "text": "first"}]},
            {"role": "developer", "content": "<current_time_reminder>2026-01-01 00:00:00 UTC</current_time_reminder>"},
            {"type": "reasoning", "encrypted_content": "enc_1"},
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "reply 1"}], "status": "completed"},
            {"role": "user", "content": [{"type": "input_text", "text": "second"}]},
            {"role": "developer", "content": "<current_time_reminder>2026-01-01 00:05:00 UTC</current_time_reminder>"},
        ],
        output_items=[
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "reply 2"}], "status": "completed"},
        ],
    )
    messages = [
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "reply 1"},
        {"role": "user", "content": "second"},
        {"role": "assistant", "content": "reply 2"},
    ]
    rewound = responses_state_before_input(state, messages, boundary=2)
    assert rewound is not None
    items = responses_state_items(rewound)
    assert items is not None and len(items) == 4
    assert items[-1]["role"] == "assistant"
