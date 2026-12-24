from __future__ import annotations

import socketserver
import threading
import time
from collections.abc import Callable
from types import SimpleNamespace
from urllib.parse import parse_qs, urlencode, urlsplit

import pytest
from oauth_cli_kit.models import OAuthToken

import nanobot.providers.openai_codex_oauth as codex_oauth
from nanobot.providers.openai_codex_oauth import (
    OpenAICodexOAuthError,
    OpenAICodexOAuthInputError,
    OpenAICodexOAuthLoginFlow,
)


@pytest.fixture(autouse=True)
def _fast_http_server_shutdown(monkeypatch: pytest.MonkeyPatch) -> None:
    orig_serve_forever = socketserver.BaseServer.serve_forever

    def fast_serve_forever(self, poll_interval: float = 0.5) -> None:
        return orig_serve_forever(self, poll_interval=min(poll_interval, 0.01))

    monkeypatch.setattr(socketserver.BaseServer, "serve_forever", fast_serve_forever)


def _start_flow(
    *,
    proxy: str | None = None,
    timeout_s: float = 600,
    open_browser: bool = True,
) -> OpenAICodexOAuthLoginFlow:
    flow = OpenAICodexOAuthLoginFlow(proxy=proxy, timeout_s=timeout_s, open_browser=open_browser)
    try:
        return flow.start()
    except BaseException:
        flow.cancel()
        flow.wait_closed()
        raise


def _authorization_url(state: str = "expected-state") -> str:
    return f"{codex_oauth.OPENAI_CODEX_PROVIDER.authorize_url}?{urlencode({'state': state})}"


def _wait_for_completion(flow) -> OAuthToken:
    deadline = time.monotonic() + 1
    while time.monotonic() < deadline:
        token = flow.complete()
        if token is not None:
            return token
        time.sleep(0.01)
    pytest.fail("OAuth flow did not finish")


def _fake_interactive_login(
    captured: dict[str, object],
    *,
    error: Exception | None = None,
) -> Callable[..., OAuthToken]:
    def login(
        *,
        print_fn,
        prompt_fn,
        provider,
        proxy,
        open_browser,
        storage,
    ) -> OAuthToken:
        captured.update(
            provider=provider,
            proxy=proxy,
            open_browser=open_browser,
        )
        print_fn("Open this URL:")
        print_fn(_authorization_url())
        if not open_browser:
            captured["callback_url"] = prompt_fn("Paste callback URL")
        if error is not None:
            raise error
        return OAuthToken(
            access="access-token",
            refresh="refresh-token",
            expires=2_000_000_000_000,
            account_id="acct-test",
        )

    return login


def test_authorization_url_comes_from_oauth_cli_kit() -> None:
    flow = _start_flow(
        timeout_s=2,
        open_browser=False,
    )
    try:
        params = parse_qs(urlsplit(flow.authorization_url).query)
        assert params["response_type"] == ["code"]
        assert params["client_id"] == [codex_oauth.OPENAI_CODEX_PROVIDER.client_id]
        assert params["redirect_uri"] == [codex_oauth.OPENAI_CODEX_PROVIDER.redirect_uri]
        assert params["code_challenge_method"] == ["S256"]
        assert params["code_challenge"]
        assert params["state"]
    finally:
        flow.cancel()
        flow.wait_closed()


def test_local_flow_delegates_browser_and_callback_to_public_oauth_cli_kit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}
    monkeypatch.setattr(
        codex_oauth,
        "login_oauth_interactive",
        _fake_interactive_login(captured),
    )
    flow = _start_flow(timeout_s=5)

    try:
        token = _wait_for_completion(flow)
    finally:
        flow.cancel()

    assert token.account_id == "acct-test"
    assert captured == {
        "provider": codex_oauth.OPENAI_CODEX_PROVIDER,
        "proxy": None,
        "open_browser": True,
    }


def test_remote_flow_delegates_pasted_callback_to_public_oauth_cli_kit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}
    monkeypatch.setattr(
        codex_oauth,
        "login_oauth_interactive",
        _fake_interactive_login(captured),
    )
    flow = _start_flow(
        proxy="http://127.0.0.1:7890",
        timeout_s=5,
        open_browser=False,
    )
    callback_url = (
        "http://localhost:1455/auth/callback?"
        + urlencode({"code": "authorization-code", "state": "expected-state"})
    )
    try:
        assert flow.complete() is None
        with pytest.raises(OpenAICodexOAuthInputError, match="full callback URL"):
            flow.complete("authorization-code")
        token = flow.complete(callback_url)
        if token is None:
            token = _wait_for_completion(flow)
    finally:
        flow.cancel()

    assert token is not None
    assert token.account_id == "acct-test"
    assert captured == {
        "provider": codex_oauth.OPENAI_CODEX_PROVIDER,
        "proxy": "http://127.0.0.1:7890",
        "open_browser": False,
        "callback_url": callback_url,
    }


def test_remote_flow_rejects_callback_from_another_login(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}
    monkeypatch.setattr(
        codex_oauth,
        "login_oauth_interactive",
        _fake_interactive_login(captured),
    )
    flow = _start_flow(
        timeout_s=5,
        open_browser=False,
    )
    callback_url = (
        "http://localhost:1455/auth/callback?"
        + urlencode({"code": "authorization-code", "state": "wrong-state"})
    )
    try:
        with pytest.raises(OpenAICodexOAuthInputError, match="does not belong"):
            flow.complete(callback_url)
        assert "callback_url" not in captured
    finally:
        flow.cancel()


def test_remote_flow_reports_authorization_denial_without_exchanging_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}
    monkeypatch.setattr(
        codex_oauth,
        "login_oauth_interactive",
        _fake_interactive_login(captured),
    )
    flow = _start_flow(
        timeout_s=5,
        open_browser=False,
    )
    callback_url = (
        "http://localhost:1455/auth/callback?"
        + urlencode({"error": "access_denied", "state": "expected-state"})
    )
    try:
        with pytest.raises(OpenAICodexOAuthError, match="authorization server"):
            flow.complete(callback_url)
    finally:
        flow.cancel()

    assert "callback_url" not in captured


def test_dependency_error_is_bounded_and_does_not_expose_callback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}
    monkeypatch.setattr(
        codex_oauth,
        "login_oauth_interactive",
        _fake_interactive_login(
            captured,
            error=RuntimeError("Token exchange failed: 400 secret-code upstream-body"),
        ),
    )
    flow = _start_flow(
        timeout_s=5,
        open_browser=False,
    )
    callback_url = (
        "http://localhost:1455/auth/callback?"
        + urlencode({"code": "secret-code", "state": "expected-state"})
    )
    try:
        with pytest.raises(OpenAICodexOAuthError) as exc:
            token = flow.complete(callback_url)
            if token is None:
                _wait_for_completion(flow)
    finally:
        flow.cancel()

    assert str(exc.value) == "OpenAI Codex OAuth token exchange failed with HTTP 400."
    assert "secret-code" not in str(exc.value)


def test_remote_flow_expires_while_waiting_for_callback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = 0.0
    monkeypatch.setattr(codex_oauth, "time", SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr(
        codex_oauth,
        "login_oauth_interactive",
        _fake_interactive_login({}),
    )
    flow = _start_flow(
        timeout_s=60,
        open_browser=False,
    )
    try:
        assert flow.complete() is None
        now = 61.0
        with pytest.raises(OpenAICodexOAuthError, match="expired"):
            flow.complete()
    finally:
        flow.cancel()
        flow.wait_closed()


@pytest.mark.parametrize("finish", ["cancel", "expiry", "success"])
def test_worker_exit_and_credential_commit_are_distinct(monkeypatch, tmp_path, finish):
    entered, release = threading.Event(), threading.Event()
    target = tmp_path / "oauth.json"
    monkeypatch.setenv("OAUTH_CLI_KIT_TOKEN_PATH", str(target))

    def login(*, print_fn, storage, **_kwargs):
        print_fn(_authorization_url())
        entered.set()
        assert release.wait(3)
        token = OAuthToken(access="fixture-access", refresh="fixture-refresh", expires=123)
        storage.save(token)
        return token

    monkeypatch.setattr(codex_oauth, "login_oauth_interactive", login)
    flow = _start_flow(timeout_s=5, open_browser=False)
    try:
        assert entered.wait(1)
        assert flow.has_pending_work
        if finish == "cancel":
            flow.cancel()
        elif finish == "expiry":
            now = time.monotonic() + 10
            monkeypatch.setattr(codex_oauth, "time", SimpleNamespace(monotonic=lambda: now))
        assert flow.has_pending_work
        assert not target.exists()
    finally:
        release.set()
        flow.wait_closed()
    assert not flow.has_pending_work
    assert target.exists() is (finish == "success")
    if finish != "success":
        with pytest.raises(OpenAICodexOAuthError):
            flow.complete()
