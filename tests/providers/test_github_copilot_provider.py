from __future__ import annotations

import asyncio
import threading
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from nanobot.providers import github_copilot_provider as gc
from nanobot.providers.base import ProviderCallContext
from nanobot.providers.github_copilot_oauth import GitHubCopilotOAuthFlow
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.providers.registry import find_by_name


class _FastPollEvent(threading.Event):
    """Caps device-poll wait intervals while preserving immediate cancellation wakeup."""

    def wait(self, timeout: float | None = None) -> bool:
        capped = min(timeout, 0.01) if timeout is not None else None
        return super().wait(capped)


def _make_copilot_provider() -> OpenAICompatProvider:
    p = OpenAICompatProvider(api_key="fixture", spec=find_by_name("github_copilot"))
    p.default_model = "github_copilot/gpt-5.4-mini"
    p._spec = find_by_name("github_copilot")
    p._effective_base = "https://api.githubcopilot.com"
    p._responses_failures = {}
    p._responses_tripped_at = {}
    return p


# --- Concurrent token refresh ---


@pytest.mark.asyncio
async def test_concurrent_token_refresh_fetches_once(monkeypatch):
    monkeypatch.setattr(gc, "_load_github_token", lambda: SimpleNamespace(access="github-token"))

    fetch_count = 0
    entered = asyncio.Event()
    release = asyncio.Event()
    competing_started = asyncio.Event()

    class FakeResponse:
        def raise_for_status(self):
            pass

        def json(self):
            return {"token": "copilot-token", "refresh_in": 1500}

    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def get(self, url, *, headers):
            nonlocal fetch_count
            fetch_count += 1
            entered.set()
            await release.wait()
            return FakeResponse()

    monkeypatch.setattr(gc.httpx, "AsyncClient", FakeAsyncClient)
    provider = gc.GitHubCopilotProvider()

    async def competing_call():
        competing_started.set()
        return await provider._get_copilot_access_token()

    task_a = asyncio.create_task(provider._get_copilot_access_token())
    tasks = [task_a]
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        task_b = asyncio.create_task(competing_call())
        tasks.append(task_b)
        await asyncio.wait_for(competing_started.wait(), timeout=5)
        assert not task_a.done()
        assert not task_b.done()
        assert fetch_count == 1

        release.set()
        tokens = await asyncio.wait_for(asyncio.gather(*tasks), timeout=5)
        assert tokens == ["copilot-token", "copilot-token"]
        assert fetch_count == 1
    finally:
        release.set()
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await provider.aclose()


# --- Enterprise endpoint overrides ---


def test_resolve_falls_back_to_default_without_env(monkeypatch):
    monkeypatch.delenv("NANOBOT_COPILOT_BASE_URL", raising=False)
    assert gc._resolve("NANOBOT_COPILOT_BASE_URL", gc.DEFAULT_COPILOT_BASE_URL) == (
        gc.DEFAULT_COPILOT_BASE_URL
    )


def test_resolve_uses_env_override_and_strips(monkeypatch):
    monkeypatch.setenv("NANOBOT_COPILOT_TOKEN_URL", "  https://api.acme.ghe.com/copilot_internal/v2/token  ")
    assert gc._resolve("NANOBOT_COPILOT_TOKEN_URL", gc.DEFAULT_COPILOT_TOKEN_URL) == (
        "https://api.acme.ghe.com/copilot_internal/v2/token"
    )


def test_blank_env_override_falls_back_to_default(monkeypatch):
    monkeypatch.setenv("NANOBOT_COPILOT_BASE_URL", "   ")
    assert gc._resolve("NANOBOT_COPILOT_BASE_URL", gc.DEFAULT_COPILOT_BASE_URL) == (
        gc.DEFAULT_COPILOT_BASE_URL
    )


def test_provider_api_base_honors_env_override(monkeypatch):
    monkeypatch.setenv("NANOBOT_COPILOT_BASE_URL", "https://copilot-api.acme.ghe.com")
    provider = gc.GitHubCopilotProvider()
    assert provider.api_base == "https://copilot-api.acme.ghe.com"


def test_login_uses_enterprise_endpoint_overrides(monkeypatch):
    monkeypatch.setenv("NANOBOT_GITHUB_COPILOT_CLIENT_ID", "enterprise-client-id")
    monkeypatch.setenv("NANOBOT_GITHUB_DEVICE_CODE_URL", "https://ghe.example/login/device/code")
    monkeypatch.setenv(
        "NANOBOT_GITHUB_ACCESS_TOKEN_URL",
        "https://ghe.example/login/oauth/access_token",
    )
    monkeypatch.setenv("NANOBOT_GITHUB_USER_URL", "https://api.ghe.example/user")
    monkeypatch.setattr(gc.webbrowser, "open", lambda _url: None)

    calls = []
    saved = []

    class FakeResponse:
        def __init__(self, payload):
            self._payload = payload

        def raise_for_status(self):
            pass

        def json(self):
            return self._payload

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def post(self, url, *, headers, data):
            calls.append(("post", url, data))
            if url.endswith("/device/code"):
                return FakeResponse(
                    {
                        "device_code": "device-code",
                        "user_code": "user-code",
                        "verification_uri": "https://ghe.example/device",
                        "interval": 1,
                        "expires_in": 60,
                    }
                )
            return FakeResponse({"access_token": "github-token", "expires_in": 3600})

        def get(self, url, *, headers):
            calls.append(("get", url, headers))
            return FakeResponse({"login": "enterprise-user"})

    monkeypatch.setattr(gc.httpx, "Client", FakeClient)
    monkeypatch.setattr(gc, "get_storage", lambda: SimpleNamespace(save=saved.append))

    token = gc.login_github_copilot(print_fn=lambda _message: None)

    assert token.access == "github-token"
    assert saved[0].account_id == "enterprise-user"
    assert calls[0] == (
        "post",
        "https://ghe.example/login/device/code",
        {"client_id": "enterprise-client-id", "scope": gc.GITHUB_COPILOT_SCOPE},
    )
    assert calls[1][0:2] == ("post", "https://ghe.example/login/oauth/access_token")
    assert calls[1][2]["client_id"] == "enterprise-client-id"
    assert calls[2][0:2] == ("get", "https://api.ghe.example/user")


@pytest.mark.asyncio
async def test_copilot_token_exchange_uses_enterprise_endpoint_override(monkeypatch):
    monkeypatch.setenv(
        "NANOBOT_COPILOT_TOKEN_URL",
        "https://api.ghe.example/copilot_internal/v2/token",
    )
    monkeypatch.setattr(gc, "_load_github_token", lambda: SimpleNamespace(access="github-token"))

    calls = []

    class FakeResponse:
        def raise_for_status(self):
            pass

        def json(self):
            return {"token": "copilot-token", "refresh_in": 120}

    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def get(self, url, *, headers):
            calls.append((url, headers))
            return FakeResponse()

    monkeypatch.setattr(gc.httpx, "AsyncClient", FakeAsyncClient)

    provider = gc.GitHubCopilotProvider()

    assert await provider._get_copilot_access_token() == "copilot-token"
    assert calls[0][0] == "https://api.ghe.example/copilot_internal/v2/token"


# --- Device OAuth flow ---


def test_device_prompt_precedes_approval_and_success_persists_token(monkeypatch):
    saved = []
    approved = False

    def respond(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/device/code"):
            return httpx.Response(200, json={
                "device_code": "device-secret", "user_code": "ABCD-EFGH",
                "verification_uri": "https://github.com/login/device",
                "interval": 1, "expires_in": 60,
            })
        if request.url.path.endswith("/access_token"):
            return httpx.Response(200, json={"access_token": "account-secret"} if approved
                                  else {"error": "authorization_pending"})
        return httpx.Response(200, json={"login": "test-account"})

    client = httpx.Client(transport=httpx.MockTransport(respond))
    monkeypatch.setattr(gc.httpx, "Client", lambda **_kwargs: client)
    monkeypatch.setattr(gc, "get_storage", lambda: SimpleNamespace(save=saved.append))
    monkeypatch.setattr(gc.webbrowser, "open", lambda *_args: (_ for _ in ()).throw(
        AssertionError("The gateway must not open the user's browser")
    ))
    flow = GitHubCopilotOAuthFlow()
    flow._cancelled = _FastPollEvent()
    try:
        flow.start()
        assert flow.user_code == "ABCD-EFGH"
        assert flow.authorization_url == "https://github.com/login/device"
        assert flow.complete() is None
        assert saved == []
        approved = True
        deadline = time.monotonic() + 3
        token = flow.complete()
        while token is None and time.monotonic() < deadline:
            time.sleep(0.005)
            token = flow.complete()
        assert token is not None
        assert token.account_id == "test-account"
        assert saved == [token]
    finally:
        flow.cancel()


def test_cancelling_device_flow_interrupts_polling_without_saving(monkeypatch):
    saved = []

    def respond(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/device/code"):
            return httpx.Response(200, json={
                "device_code": "device-secret", "user_code": "ABCD-EFGH",
                "verification_uri": "https://github.com/login/device",
                "interval": 30, "expires_in": 60,
            })
        return httpx.Response(200, json={"error": "authorization_pending"})

    client = httpx.Client(transport=httpx.MockTransport(respond))
    monkeypatch.setattr(gc.httpx, "Client", lambda **_kwargs: client)
    monkeypatch.setattr(gc, "get_storage", lambda: SimpleNamespace(save=saved.append))
    flow = GitHubCopilotOAuthFlow()
    flow.start()
    flow.cancel()
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        try:
            flow.complete()
        except RuntimeError as exc:
            assert "cancelled" in str(exc)
            break
        time.sleep(0.01)
    else:
        raise AssertionError("Device polling did not stop after cancellation")
    assert saved == []
    assert flow.expired


def test_approval_after_cancellation_cannot_overwrite_saved_credentials(monkeypatch):
    from nanobot.providers import github_copilot_oauth as oauth

    approved = threading.Event()
    finished = threading.Event()
    saved = []

    def login(*, on_authorization, persist, **_kwargs):
        assert persist is False
        on_authorization("https://github.com/login/device", "ABCD-EFGH", 60)
        approved.wait(2)
        finished.set()
        return SimpleNamespace(access="new-account-secret")

    monkeypatch.setattr(oauth, "login_github_copilot", login)
    monkeypatch.setattr(gc, "get_storage", lambda: SimpleNamespace(save=saved.append))
    flow = GitHubCopilotOAuthFlow()
    try:
        flow.start()
        flow.cancel()
        approved.set()
        assert finished.wait(1)
        with pytest.raises(RuntimeError, match="cancelled"):
            flow.complete()
        assert saved == []
    finally:
        approved.set()
        flow.cancel()


def test_device_flow_does_not_expose_upstream_failure_details(monkeypatch):
    from nanobot.providers import github_copilot_oauth as oauth

    def login(**_kwargs):
        raise RuntimeError("upstream echoed synthetic-secret")

    monkeypatch.setattr(oauth, "login_github_copilot", login)
    flow = GitHubCopilotOAuthFlow()
    with pytest.raises(RuntimeError, match="GitHub sign-in failed") as failure:
        flow.start()
    assert "synthetic-secret" not in str(failure.value)
    with pytest.raises(RuntimeError, match="GitHub sign-in failed"):
        flow.complete()


# --- Responses routing ---


def test_should_use_responses_api_allows_github_copilot_non_openai_base():
    provider = _make_copilot_provider()
    assert provider._should_use_responses_api("github_copilot/gpt-5.4-mini", None) is True
    assert provider._should_use_responses_api("github_copilot/gpt-6-astra", None) is True
    assert provider._should_use_responses_api("github_copilot/o3", None) is True


def test_build_responses_body_strips_github_copilot_prefix():
    provider = _make_copilot_provider()
    body = provider._build_responses_body(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="github_copilot/gpt-5.4-mini",
        max_tokens=16,
        temperature=0.1,
        reasoning_effort=None,
        tool_choice=None,
        provider_context=ProviderCallContext(context_window_tokens=128_000),
    )
    assert body["model"] == "gpt-5.4-mini"
    assert body["include"] == ["reasoning.encrypted_content"]
    assert "context_management" not in body


@pytest.mark.asyncio
async def test_github_copilot_does_not_fall_back_from_responses_error():
    mock_client = MagicMock()
    mock_client.api_key = "no-key"

    class _CompatError(Exception):
        status_code = 400
        body = "Unsupported parameter responses api"

    mock_client.responses.create = AsyncMock(side_effect=_CompatError("boom"))
    mock_client.chat.completions.create = AsyncMock()

    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI", return_value=mock_client):
        provider = gc.GitHubCopilotProvider(default_model="github_copilot/gpt-5.4-mini")
        await provider._ensure_client()
    provider._get_copilot_access_token = AsyncMock(return_value="copilot-access-token")

    response = await provider.chat(
        messages=[{"role": "user", "content": "hi"}],
        model="github_copilot/gpt-5.4-mini",
        max_tokens=16,
        temperature=0.1,
    )

    assert response.finish_reason == "error"
    mock_client.responses.create.assert_awaited_once()
    mock_client.chat.completions.create.assert_not_awaited()
