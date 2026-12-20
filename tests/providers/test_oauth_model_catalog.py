from __future__ import annotations

import base64
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from nanobot.providers.oauth_catalog_cache import (
    OAuthCatalogAuthRequiredError,
    OAuthModelCatalog,
)
from nanobot.providers.oauth_model_catalog import (
    get_oauth_model_catalog,
    invalidate_oauth_model_catalog,
)
from nanobot.providers.openai_codex_provider import DEFAULT_OPENAI_CODEX_MODELS_URL
from nanobot.providers.registry import ProviderModelSpec
from nanobot.providers.xai_grok_provider import DEFAULT_XAI_GROK_MODELS_URL
from nanobot.providers.xai_oauth import XAIToken


@pytest.fixture(autouse=True)
def _clear_oauth_catalogs() -> None:
    for provider in ("openai_codex", "xai_grok", "github_copilot"):
        invalidate_oauth_model_catalog(provider)
    yield
    for provider in ("openai_codex", "xai_grok", "github_copilot"):
        invalidate_oauth_model_catalog(provider)


def _fallback_model() -> ProviderModelSpec:
    return ProviderModelSpec(id="provider/fallback", label="Fallback")


def test_provider_remote_catalogs_and_api_routing(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from nanobot.config.schema import Config, ModelPresetConfig
    from nanobot.providers.github_copilot_provider import GitHubCopilotProvider
    from nanobot.providers.routing import resolve_automatic_model_api

    original_client = httpx.Client

    # 1. xAI Grok catalog fetch, headers, capability metadata, and cache hit
    with monkeypatch.context() as mp:
        captured_xai: dict[str, object] = {}
        payload = (
            base64.urlsafe_b64encode(
                json.dumps({"sub": "user-42", "email": "user@example.com"}).encode()
            )
            .decode()
            .rstrip("=")
        )
        token = XAIToken(
            access=f"header.{payload}.signature",
            refresh="refresh-token",
            expires=int(time.time() * 1000) + 3_600_000,
            account_id="user@example.com",
        )

        def xai_handler(request: httpx.Request) -> httpx.Response:
            captured_xai["request"] = request
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "id": "grok-4.6",
                            "name": "Grok 4.6",
                            "description": "Latest frontier model",
                            "owned_by": "xAI",
                            "context_window": 500_000,
                            "supports_backend_search": True,
                            "reasoning_efforts": [
                                {"value": "xhigh"},
                                {"value": "high"},
                                {"value": "low"},
                            ],
                        },
                        {
                            "id": "grok-next",
                            "_meta": {
                                "name": "Grok Next",
                                "context_window": 750_000,
                                "reasoning_efforts": ["high", "low"],
                            },
                        },
                    ]
                },
                request=request,
            )

        def fake_xai_client(**kwargs: object) -> httpx.Client:
            captured_xai["kwargs"] = kwargs
            return original_client(
                transport=httpx.MockTransport(xai_handler),
                timeout=kwargs["timeout"],
                follow_redirects=kwargs["follow_redirects"],
            )

        mp.setattr(
            "nanobot.providers.xai_grok_provider.get_xai_oauth_storage_path",
            lambda: tmp_path / "xai" / "auth" / "xai.json",
        )
        mp.setattr("nanobot.providers.xai_grok_provider.get_xai_oauth_login_status", lambda: token)
        mp.setattr("nanobot.providers.xai_grok_provider.get_xai_oauth_token", lambda **_kwargs: token)
        mp.setattr("nanobot.providers.xai_grok_provider.httpx.Client", fake_xai_client)

        catalog = get_oauth_model_catalog("xai_grok")
        assert catalog.source == "remote"
        assert [model.id for model in catalog.models] == ["xai-grok/grok-4.6", "xai-grok/grok-next"]
        grok = catalog.find("grok-4.6")
        assert grok is not None
        assert grok.description == "Latest frontier model"
        assert grok.context_window == 500_000
        assert grok.reasoning_efforts == ("xhigh", "high", "low")
        assert grok.supports_backend_search is True
        next_model = catalog.find("xai-grok/grok-next")
        assert next_model is not None
        assert next_model.label == "Grok Next"
        assert next_model.context_window == 750_000
        assert next_model.reasoning_efforts == ("high", "low")

        req = captured_xai["request"]
        assert isinstance(req, httpx.Request)
        assert str(req.url) == DEFAULT_XAI_GROK_MODELS_URL
        assert req.headers["Authorization"] == f"Bearer {token.access}"
        assert req.headers["X-XAI-Token-Auth"] == "xai-grok-cli"
        assert req.headers["x-userid"] == "user-42"
        assert req.headers["x-email"] == "user@example.com"
        assert captured_xai["kwargs"] == {"timeout": 10.0, "follow_redirects": False}
        assert get_oauth_model_catalog("xai_grok").source == "cache"

    # 2. OpenAI Codex catalog uses account catalog, sorts by priority, and filters hidden models
    for idx, (model_id, label) in enumerate([
        ("gpt-new", "GPT New"),
        ("gpt-6-astra", "GPT-6-Astra"),
        ("gpt-6-sol", "GPT-6-Sol"),
        ("gpt-6-luna", "GPT-6-Luna"),
    ]):
        invalidate_oauth_model_catalog("openai_codex")
        case_dir = tmp_path / f"codex_{idx}"
        with monkeypatch.context() as mp:
            captured_codex: dict[str, object] = {}

            def codex_handler(
                request: httpx.Request, _mid: str = model_id, _lbl: str = label,
            ) -> httpx.Response:
                captured_codex["request"] = request
                return httpx.Response(
                    200,
                    json={
                        "models": [
                            {
                                "slug": _mid,
                                "display_name": _lbl,
                                "description": "New model",
                                "context_window": 300_000,
                                "priority": 2,
                                "visibility": "list",
                                "supported_reasoning_levels": [{"effort": "low"}, {"effort": "high"}],
                            },
                            {"slug": "gpt-first", "display_name": "GPT First", "priority": 1},
                            {"slug": "internal-model", "display_name": "Internal", "visibility": "hide", "priority": 0},
                        ]
                    },
                    request=request,
                )

            def fake_codex_client(**kwargs: object) -> httpx.Client:
                captured_codex["kwargs"] = kwargs
                return original_client(
                    transport=httpx.MockTransport(codex_handler),
                    timeout=kwargs["timeout"],
                    follow_redirects=kwargs["follow_redirects"],
                )

            class CodexStorage:
                def load(self) -> SimpleNamespace:
                    return SimpleNamespace(access="secret", account_id="account-42")

                def get_token_path(self) -> Path:
                    return case_dir / "auth" / "openai-codex.json"

            mp.setattr("nanobot.providers.openai_codex_provider.FileTokenStorage", lambda **_kwargs: CodexStorage())
            mp.setattr(
                "nanobot.providers.openai_codex_provider.get_codex_token",
                lambda **_kwargs: SimpleNamespace(access="secret", account_id="account-42"),
            )
            mp.setattr("nanobot.providers.openai_codex_provider.httpx.Client", fake_codex_client)

            catalog = get_oauth_model_catalog("openai_codex")
            assert catalog.source == "remote"
            assert [model.id for model in catalog.models] == [
                "openai-codex/gpt-first",
                f"openai-codex/{model_id}",
            ]
            assert catalog.models[1].label == label
            assert catalog.models[1].context_window == 300_000
            assert catalog.models[1].reasoning_efforts == ("low", "high")
            req = captured_codex["request"]
            assert isinstance(req, httpx.Request)
            assert req.url.copy_with(query=None) == httpx.URL(DEFAULT_OPENAI_CODEX_MODELS_URL)
            assert req.url.params["client_version"] == "99.99.99"
            assert req.headers["Authorization"] == "Bearer secret"
            assert req.headers["chatgpt-account-id"] == "account-42"

    # 3. GitHub Copilot catalog routes advertised model APIs, filters disabled, and keys cache by proxy
    for idx, responses_model in enumerate(["gpt-5.4-mini", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna"]):
        invalidate_oauth_model_catalog("github_copilot")
        case_dir = tmp_path / f"copilot_{idx}"
        with monkeypatch.context() as mp:
            captured_copilot: list[httpx.Request] = []

            def copilot_handler(request: httpx.Request, _rm: str = responses_model) -> httpx.Response:
                captured_copilot.append(request)
                if request.url.path.endswith("/copilot_internal/v2/token"):
                    return httpx.Response(
                        200,
                        json={
                            "token": "copilot-secret",
                            "endpoints": {"api": "https://api.individual.githubcopilot.com"},
                        },
                        request=request,
                    )
                return httpx.Response(
                    200,
                    json={
                        "data": [
                            {
                                "id": "claude-sonnet",
                                "name": "Claude Sonnet",
                                "model_picker_enabled": True,
                                "policy": {"state": "enabled"},
                                "supported_endpoints": ["/chat/completions"],
                                "capabilities": {
                                    "supports": {"reasoning_effort": ["low", "high"]},
                                    "limits": {"max_context_window_tokens": 200_000},
                                },
                            },
                            {"id": _rm, "model_picker_enabled": True, "supported_endpoints": ["/responses"]},
                            {
                                "id": "unknown-responses-only",
                                "name": "Unknown Responses only",
                                "model_picker_enabled": True,
                                "supported_endpoints": ["/responses"],
                            },
                            {
                                "id": "disabled",
                                "model_picker_enabled": True,
                                "policy": {"state": "disabled"},
                                "supported_endpoints": ["/chat/completions"],
                            },
                        ]
                    },
                    request=request,
                )

            def fake_copilot_client(**kwargs: object) -> httpx.Client:
                return original_client(
                    transport=httpx.MockTransport(copilot_handler),
                    timeout=kwargs["timeout"],
                    follow_redirects=kwargs["follow_redirects"],
                )

            class CopilotStorage:
                def load(self) -> SimpleNamespace:
                    return SimpleNamespace(access="github-secret", account_id="octocat")

                def get_token_path(self) -> Path:
                    return case_dir / "auth" / "github-copilot.json"

            mp.setattr("nanobot.providers.github_copilot_provider.get_storage", lambda: CopilotStorage())
            mp.setattr("nanobot.providers.github_copilot_provider.httpx.Client", fake_copilot_client)

            catalog = get_oauth_model_catalog("github_copilot")
            assert catalog.source == "remote"
            assert [model.id for model in catalog.models] == [
                "github-copilot/claude-sonnet",
                f"github-copilot/{responses_model}",
                "github-copilot/unknown-responses-only",
            ]
            assert catalog.models[0].context_window == 200_000
            assert catalog.models[0].reasoning_efforts == ("low", "high")
            assert catalog.models[0].api.supported_apis == ("chat_completions",)
            assert catalog.models[2].api.supported_apis == ("responses",)

            provider = GitHubCopilotProvider(default_model="github-copilot/unknown-responses-only")
            assert provider._should_use_responses_api(None, None)
            assert not provider._should_use_responses_api("github-copilot/claude-sonnet", "high")
            for model, effort, expected in (
                ("github-copilot/unknown-responses-only", None, "responses"),
                ("github-copilot/claude-sonnet", "high", "chat_completions"),
            ):
                assert resolve_automatic_model_api(Config(), preset=ModelPresetConfig(
                    provider="github_copilot", model=model, reasoning_effort=effort,
                )) == ("github_copilot", expected)
            assert len(captured_copilot) == 2
            assert captured_copilot[0].headers["Authorization"] == "token github-secret"
            assert captured_copilot[1].headers["Authorization"] == "Bearer copilot-secret"
            assert str(captured_copilot[1].url) == "https://api.individual.githubcopilot.com/models"
            assert get_oauth_model_catalog("github_copilot").source == "cache"
            assert get_oauth_model_catalog(
                "github_copilot", proxy="http://proxy.example:8080",
            ).source == "remote"
            assert len(captured_copilot) == 4


def test_catalog_caching_refresh_concurrency_and_eviction() -> None:
    # 1. Explicit refresh bypasses cached models and retry delay
    calls = 0

    def fetch_refresh(_proxy):
        nonlocal calls
        calls += 1
        if calls == 2:
            request = httpx.Request("GET", "https://example.com/models")
            raise httpx.HTTPStatusError("expired", request=request, response=httpx.Response(401))
        return (ProviderModelSpec(id=f"provider/model-{calls}"),)

    catalog = OAuthModelCatalog(fallback_models=(), fetch=fetch_refresh)
    assert catalog.get(cache_key="account").models[0].id == "provider/model-1"
    assert catalog.get(cache_key="account").source == "cache"
    assert calls == 1
    failed = catalog.get(cache_key="account", refresh=True)
    assert failed.source == "stale"
    assert failed.error_kind == "auth_required"
    assert catalog.get(cache_key="account").error_kind == "auth_required"
    assert calls == 2
    refreshed = catalog.get(cache_key="account", refresh=True)
    assert refreshed.source == "remote"
    assert refreshed.error_kind is None
    assert refreshed.models[0].id == "provider/model-3"
    assert calls == 3

    # 2. Single-flights concurrent refreshes
    sf_calls = 0
    calls_lock = threading.Lock()
    barrier = threading.Barrier(8)

    def fetch_sf(_proxy: str | None) -> tuple[ProviderModelSpec, ...]:
        nonlocal sf_calls
        with calls_lock:
            sf_calls += 1
        time.sleep(0.05)
        return (ProviderModelSpec(id="provider/remote", label="Remote"),)

    sf_catalog = OAuthModelCatalog(fallback_models=(_fallback_model(),), fetch=fetch_sf)

    def get_catalog(_index: int):
        barrier.wait()
        return sf_catalog.get(cache_key="shared")

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(get_catalog, range(8)))
    assert sf_calls == 1
    assert {result.models[0].id for result in results} == {"provider/remote"}
    assert [result.source for result in results].count("remote") == 1
    assert [result.source for result in results].count("cache") == 7

    # 3. Invalidation discards an in-flight account refresh
    started = threading.Event()
    release = threading.Event()
    identity = ["old-account"]

    def fetch_inv(_proxy: str | None) -> tuple[ProviderModelSpec, ...]:
        current = identity[0]
        if current == "old-account":
            started.set()
            assert release.wait(timeout=2)
        return (ProviderModelSpec(id=f"provider/{current}", label=current),)

    inv_catalog = OAuthModelCatalog(fallback_models=(_fallback_model(),), fetch=fetch_inv)
    with ThreadPoolExecutor(max_workers=2) as pool:
        old_future = pool.submit(inv_catalog.get, cache_key="old-key")
        assert started.wait(timeout=2)
        identity[0] = "new-account"
        inv_catalog.invalidate()
        new_future = pool.submit(inv_catalog.get, cache_key="new-key")
        new_result = new_future.result(timeout=2)
        release.set()
        old_result = old_future.result(timeout=2)
    assert old_result.source == "fallback"
    assert new_result.models[0].id == "provider/new-account"
    identity[0] = "old-account"
    assert inv_catalog.get(cache_key="old-key").models[0].id == "provider/old-account"

    # 4. Bounds failure-only keys with deterministic eviction
    evict_calls = 0

    def fetch_fail(_proxy: str | None) -> tuple[ProviderModelSpec, ...]:
        nonlocal evict_calls
        evict_calls += 1
        raise httpx.ConnectError("offline")

    ticks = iter(range(10_000))
    evict_catalog = OAuthModelCatalog(
        fallback_models=(_fallback_model(),),
        fetch=fetch_fail,
        max_entries=2,
        monotonic=lambda: float(next(ticks)),
    )
    for key in ("one", "two", "three"):
        assert evict_catalog.get(cache_key=key).source == "fallback"
    assert evict_calls == 3
    assert evict_catalog.get(cache_key="one").source == "fallback"
    assert evict_calls == 4

    # 5. Returns stale then negative-caches refresh failure until stale TTL expires
    now = [0.0]
    stale_calls = 0

    def fetch_stale(_proxy: str | None) -> tuple[ProviderModelSpec, ...]:
        nonlocal stale_calls
        stale_calls += 1
        if stale_calls > 1:
            raise httpx.ConnectError("offline")
        return (ProviderModelSpec(id="provider/remote", label="Remote"),)

    stale_catalog = OAuthModelCatalog(
        fallback_models=(_fallback_model(),),
        fetch=fetch_stale,
        fresh_ttl_s=10,
        stale_ttl_s=100,
        failure_ttl_s=30,
        monotonic=lambda: now[0],
        wall_clock=lambda: 123.0,
    )
    assert stale_catalog.get(cache_key="one").source == "remote"
    now[0] = 11
    stale = stale_catalog.get(cache_key="one")
    assert stale.source == "stale"
    assert stale.models[0].id == "provider/remote"
    assert stale_catalog.get(cache_key="one").source == "stale"
    assert stale_calls == 2
    now[0] = 101
    fallback = stale_catalog.get(cache_key="one")
    assert fallback.source == "fallback"
    assert fallback.models[0].id == "provider/fallback"
    assert stale_calls == 3

    # 6. Treats empty remote list as failure and recovers after invalidation
    empty_calls = 0

    def fetch_empty(_proxy: str | None) -> tuple[ProviderModelSpec, ...]:
        nonlocal empty_calls
        empty_calls += 1
        return () if empty_calls == 1 else (ProviderModelSpec(id="provider/new", label="New"),)

    empty_catalog = OAuthModelCatalog(
        fallback_models=(_fallback_model(),), fetch=fetch_empty, failure_ttl_s=30,
    )
    assert empty_catalog.get(cache_key="one").source == "fallback"
    empty_catalog.invalidate()
    refreshed = empty_catalog.get(cache_key="one")
    assert refreshed.source == "remote"
    assert refreshed.models[0].id == "provider/new"
    assert empty_calls == 2


def test_catalog_failure_fallback_and_safe_error_classification() -> None:
    from loguru import logger

    # 1. Remote failures fall back and negative-cache
    for failure in [
        httpx.ConnectError("offline"),
        ValueError("invalid JSON"),
        httpx.HTTPStatusError(
            "unauthorized",
            request=httpx.Request("GET", DEFAULT_XAI_GROK_MODELS_URL),
            response=httpx.Response(401),
        ),
        httpx.HTTPStatusError(
            "rate limited",
            request=httpx.Request("GET", DEFAULT_XAI_GROK_MODELS_URL),
            response=httpx.Response(429),
        ),
        httpx.HTTPStatusError(
            "upstream failure",
            request=httpx.Request("GET", DEFAULT_XAI_GROK_MODELS_URL),
            response=httpx.Response(503),
        ),
    ]:
        calls = 0

        def fetch_err(_proxy: str | None, _err: Exception = failure) -> tuple[ProviderModelSpec, ...]:
            nonlocal calls
            calls += 1
            raise _err

        catalog = OAuthModelCatalog(
            fallback_models=(_fallback_model(),), fetch=fetch_err, failure_ttl_s=30,
        )
        first = catalog.get(cache_key="one")
        second = catalog.get(cache_key="one")
        assert first.source == "fallback"
        assert second.source == "fallback"
        assert first.models == (_fallback_model(),)
        assert calls == 1

    # 2. Safe error_kind retained across cached/uncached states without leaking secrets, clears on reauth
    cases = [
        (401, {"error": {"code": "token_revoked"}}, "auth_required"),
        (401, "non-json", "auth_required"),
        (400, {"error": "invalid_grant"}, "auth_required"),
        (403, {"error": {"code": "token_revoked"}}, "auth_required"),
        (403, {"error": "insufficient_scope"}, "unavailable"),
        (429, {"error": "invalid_grant"}, "unavailable"),
        (503, {}, "unavailable"),
    ]
    sentinel = "private-token-and-account-fixture"
    for with_cache in (False, True):
        for status, body, expected in cases:
            now = [0.0]
            failing = [not with_cache]
            calls = 0
            logs: list[str] = []

            def fetch_status(_proxy, _s=status, _b=body, _f=failing):
                nonlocal calls
                calls += 1
                if _f[0]:
                    request = httpx.Request("GET", f"https://example.com/{sentinel}")
                    response = httpx.Response(_s, json=_b, request=request)
                    raise httpx.HTTPStatusError(sentinel, request=request, response=response)
                return (ProviderModelSpec(id="provider/new"),)

            catalog = OAuthModelCatalog(
                fallback_models=(_fallback_model(),), fetch=fetch_status,
                fresh_ttl_s=10, stale_ttl_s=100, monotonic=lambda _n=now: _n[0],
            )
            if with_cache:
                assert catalog.get(cache_key="same-account").error_kind is None
                now[0] = 11
                failing[0] = True
            sink = logger.add(lambda message, _l=logs: _l.append(str(message)))
            try:
                first = catalog.get(cache_key="same-account")
                second = catalog.get(cache_key="same-account")
            finally:
                logger.remove(sink)
            assert first.source == ("stale" if with_cache else "fallback")
            assert first.error_kind == second.error_kind == expected
            assert calls == (2 if with_cache else 1)
            assert sentinel not in repr(first) + "".join(logs)
            failing[0] = False
            catalog.invalidate()
            recovered = catalog.get(cache_key="same-account")
            assert recovered.source == "remote"
            assert recovered.error_kind is None
            assert recovered.message is None
            assert recovered.models[0].id == "provider/new"

    # 3. Network errors classify as unavailable, not auth_required
    for net_err in (httpx.ConnectError("offline"), httpx.ReadTimeout("slow")):
        def fetch_net(_proxy, _err=net_err):
            raise _err

        catalog = OAuthModelCatalog(fallback_models=(_fallback_model(),), fetch=fetch_net)
        assert catalog.get(cache_key="one").error_kind == "unavailable"


def test_provider_oauth_reauth_error_classification(monkeypatch: pytest.MonkeyPatch) -> None:
    from nanobot.providers.openai_codex_provider import (
        _codex_error_response,
        _fetch_openai_codex_models,
    )
    from nanobot.providers.xai_grok_provider import _fetch_xai_grok_models, _xai_error_response
    from nanobot.providers.xai_oauth import XAIOAuthReauthRequiredError, _oauth_http_error

    # 1. Codex inference error classification strips secrets
    for detail in (
        'Token refresh failed: 400 {"error":"invalid_grant","access_token":"synthetic-secret"}',
        "OAuth credentials not found. Please run the login command.",
    ):
        response = _codex_error_response(RuntimeError(detail))
        assert response.error_kind == "oauth_auth_required"
        assert response.error_should_retry is False
        assert "synthetic-secret" not in str(response)

    # 2. xAI inference typed reauth classification strips secrets
    response = _xai_error_response(XAIOAuthReauthRequiredError("synthetic-secret"))
    assert response.error_kind == "oauth_auth_required"
    assert response.error_should_retry is False
    assert "synthetic-secret" not in str(response)

    # 3. Codex catalog SDK refresh envelope classification
    for message, reauth in [
        ('Token refresh failed: 400 {"error":"invalid_grant","token":"private"}', True),
        ("Token refresh failed: 401 private", True),
        ('Token refresh failed: 429 {"error":"invalid_grant"}', False),
        ("Token refresh failed: 503 private", False),
        ("network error mentions invalid_grant", False),
        ("OAuth credentials not found. Please run the login command.", True),
    ]:
        def fail_codex(**_kwargs):
            raise RuntimeError(message)

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.providers.openai_codex_provider.get_codex_token", fail_codex)
            with pytest.raises(RuntimeError) as error:
                _fetch_openai_codex_models(None)
        assert isinstance(error.value, OAuthCatalogAuthRequiredError) is reauth
        if reauth:
            assert "private" not in str(error.value)

    # 4. xAI catalog expired refresh credentials vs non-reauth statuses
    failure = _oauth_http_error(
        httpx.Response(400, json={"error": "invalid_grant", "error_description": "private"}),
        "token refresh",
    )
    assert isinstance(failure, XAIOAuthReauthRequiredError)
    assert "private" not in str(failure)

    def fail_xai(**_kwargs):
        raise failure

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.providers.xai_grok_provider.get_xai_oauth_token", fail_xai)
        with pytest.raises(OAuthCatalogAuthRequiredError):
            _fetch_xai_grok_models(None)

    for status in (403, 429, 503):
        other = _oauth_http_error(httpx.Response(status, json={}), "token refresh")
        assert not isinstance(other, XAIOAuthReauthRequiredError)
