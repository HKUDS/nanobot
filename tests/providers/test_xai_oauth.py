from __future__ import annotations

import asyncio
import json
import queue
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import pytest

import nanobot.providers.xai_oauth as xai_oauth
from nanobot.providers.xai_oauth import (
    XAI_CLIENT_ID,
    XAI_OAUTH_SCOPES,
    XAIOAuthError,
    XAIToken,
    _build_authorize_url,
    _CallbackResult,
    _Discovery,
    _generate_pkce,
    _make_callback_server,
    _validate_xai_endpoint,
    complete_xai_oauth_login,
    get_xai_oauth_login_status,
    get_xai_oauth_storage_path,
    get_xai_oauth_token,
    login_xai_oauth,
    logout_xai_oauth,
    start_xai_oauth_login,
)


def _use_temp_credentials(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    monkeypatch.setattr(xai_oauth, "get_data_dir", lambda: tmp_path)


def test_oauth_url_endpoint_validation_and_callback_server() -> None:
    # PKCE and frozen authorize URL scope contract
    verifier, challenge = _generate_pkce()
    url = _build_authorize_url(
        "https://auth.x.ai/oauth2/authorize",
        redirect_uri="http://127.0.0.1:54321/callback",
        challenge=challenge,
        state="state-value",
        nonce="nonce-value",
    )
    params = parse_qs(urlsplit(url).query)
    assert len(verifier) >= 43
    assert params == {
        "response_type": ["code"],
        "client_id": [XAI_CLIENT_ID],
        "redirect_uri": ["http://127.0.0.1:54321/callback"],
        "scope": [" ".join(XAI_OAUTH_SCOPES)],
        "code_challenge": [challenge],
        "code_challenge_method": ["S256"],
        "state": ["state-value"],
        "nonce": ["nonce-value"],
        "referrer": ["nanobot"],
    }

    # Discovery endpoint validation rejects unsafe schemes, hosts, ports, and userinfo
    unsafe_endpoints = [
        "http://auth.x.ai/oauth2/token",
        "https://evil.example/oauth2/token",
        "https://auth.x.ai:444/oauth2/token",
        "https://user@auth.x.ai/oauth2/token",
        "https://auth.x.ai:invalid/oauth2/token",
    ]
    for endpoint in unsafe_endpoints:
        with pytest.raises(XAIOAuthError, match="unsafe token endpoint"):
            _validate_xai_endpoint(endpoint, "token")

    # Loopback callback server validates state, allows accounts origin, and hides code
    results: queue.Queue[_CallbackResult] = queue.Queue(maxsize=1)
    server = _make_callback_server("expected-state", results)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        response = httpx.get(
            f"http://127.0.0.1:{server.server_port}/callback",
            params={"code": "one-time-code", "state": "expected-state"},
            headers={"Origin": "https://accounts.x.ai"},
        )
        result = results.get(timeout=1)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "https://accounts.x.ai"
    assert response.headers["access-control-allow-private-network"] == "true"
    assert result == _CallbackResult(code="one-time-code", state="expected-state")
    assert "one-time-code" not in response.text


def test_oauth_login_loopback_and_remote_code_flows(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    # Case 1: local browser loopback login persists credentials in auth/xai.json
    loopback_dir = tmp_path / "loopback"
    loopback_dir.mkdir()
    with monkeypatch.context() as mp:
        _use_temp_credentials(mp, loopback_dir)
        discovery = _Discovery(
            authorization_endpoint="https://auth.x.ai/oauth2/authorize",
            token_endpoint="https://auth.x.ai/oauth2/token",
            userinfo_endpoint="https://auth.x.ai/oauth2/userinfo",
        )
        mp.setattr(xai_oauth, "_discover", lambda _proxy: discovery)
        exchanged: dict[str, str] = {}

        def fake_exchange(endpoint: str, **kwargs):
            exchanged.update(endpoint=endpoint, **kwargs)
            return {
                "access_token": "access-secret",
                "refresh_token": "refresh-secret",
                "expires_in": 3600,
            }

        mp.setattr(xai_oauth, "_exchange_code", fake_exchange)
        mp.setattr(
            xai_oauth,
            "_fetch_account",
            lambda endpoint, access, proxy: "user@example.com",
        )
        opened_urls: list[str] = []

        def complete_in_browser(authorize_url: str) -> bool:
            opened_urls.append(authorize_url)
            params = parse_qs(urlsplit(authorize_url).query)
            callback_url = params["redirect_uri"][0]
            callback_query = urlencode({"code": "auth-code", "state": params["state"][0]})
            response = httpx.get(f"{callback_url}?{callback_query}")
            assert response.status_code == 200
            return True

        token = login_xai_oauth(
            print_fn=lambda _message: None,
            browser_opener=complete_in_browser,
            callback_timeout_s=1,
        )

        assert token.account_id == "user@example.com"
        assert exchanged["code"] == "auth-code"
        assert exchanged["redirect_uri"].startswith("http://127.0.0.1:")
        assert exchanged["verifier"]
        assert opened_urls
        assert get_xai_oauth_storage_path() == loopback_dir / "auth" / "xai.json"
        saved = json.loads(get_xai_oauth_storage_path().read_text(encoding="utf-8"))
        assert saved["access"] == "access-secret"
        assert saved["refresh"] == "refresh-secret"
        assert get_xai_oauth_login_status() == token

    # Case 2: pending login accepts authorization code from a remote browser
    remote_dir = tmp_path / "remote"
    remote_dir.mkdir()
    with monkeypatch.context() as mp:
        _use_temp_credentials(mp, remote_dir)
        discovery = _Discovery(
            authorization_endpoint="https://auth.x.ai/oauth2/authorize",
            token_endpoint="https://auth.x.ai/oauth2/token",
            userinfo_endpoint=None,
        )
        mp.setattr(xai_oauth, "_discover", lambda _proxy: discovery)
        exchanged = {}

        def fake_remote_exchange(endpoint: str, **kwargs):
            exchanged.update(endpoint=endpoint, **kwargs)
            return {"access_token": "remote-access", "expires_in": 3600}

        mp.setattr(xai_oauth, "_exchange_code", fake_remote_exchange)

        flow = start_xai_oauth_login(timeout_s=5)
        try:
            params = parse_qs(urlsplit(flow.authorization_url).query)
            callback_url = params["redirect_uri"][0]
            token = complete_xai_oauth_login(flow, "remote-code")
        finally:
            flow.cancel()

        assert token is not None
        assert token.access == "remote-access"
        assert exchanged["code"] == "remote-code"
        assert exchanged["redirect_uri"] == callback_url
        assert get_xai_oauth_login_status() == token


@pytest.mark.asyncio
async def test_cancel_joins_accepted_callback_request_and_expiry_timer(monkeypatch):
    entered, release, server_closing = threading.Event(), threading.Event(), threading.Event()
    monkeypatch.setattr(xai_oauth, "_discover", lambda _: _Discovery(
        authorization_endpoint="https://auth.x.ai/oauth2/authorize",
        token_endpoint="https://auth.x.ai/oauth2/token", userinfo_endpoint=None,
    ))
    callback_page = xai_oauth._callback_page

    def render_callback(*args):
        entered.set()
        assert release.wait(3)
        return callback_page(*args)

    monkeypatch.setattr(xai_oauth, "_callback_page", render_callback)
    flow = start_xai_oauth_login(timeout_s=5)
    server_close = flow._server.server_close

    def observed_close():
        server_closing.set()
        server_close()

    monkeypatch.setattr(flow._server, "server_close", observed_close)
    params = parse_qs(urlsplit(flow.authorization_url).query)
    request = asyncio.create_task(asyncio.to_thread(httpx.get, flow.redirect_uri, params={
        "code": "fixture-code", "state": params["state"][0],
    }, trust_env=False))
    try:
        assert await asyncio.to_thread(entered.wait, 1)
        flow.cancel()
        closing = asyncio.create_task(asyncio.to_thread(flow.wait_closed))
        assert await asyncio.to_thread(server_closing.wait, 1)
        assert flow.has_pending_work
        assert not closing.done()
    finally:
        release.set()
        flow.cancel()
        await asyncio.to_thread(flow.wait_closed)
        response = await request
    await closing
    assert response.status_code == 200
    assert not flow.has_pending_work


def test_oauth_token_refresh_missing_credentials_and_logout_races(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    # Case 1: missing credentials yields actionable login command
    missing_dir = tmp_path / "missing"
    missing_dir.mkdir()
    with monkeypatch.context() as mp:
        _use_temp_credentials(mp, missing_dir)
        with pytest.raises(XAIOAuthError, match="nanobot provider login xai-grok"):
            get_xai_oauth_token()

    # Case 2: expired token refreshes once via proxy and persists rotated refresh token
    refresh_dir = tmp_path / "refresh"
    refresh_dir.mkdir()
    with monkeypatch.context() as mp:
        _use_temp_credentials(mp, refresh_dir)
        expired = XAIToken(
            access="old-access",
            refresh="old-refresh",
            expires=int(time.time() * 1000) - 1,
            account_id="account",
        )
        xai_oauth._write_token(expired)
        calls: list[tuple[XAIToken, str | None]] = []

        def fake_refresh(token: XAIToken, proxy: str | None) -> XAIToken:
            calls.append((token, proxy))
            return XAIToken(
                access="new-access",
                refresh="new-refresh",
                expires=int(time.time() * 1000) + 3_600_000,
                account_id=token.account_id,
            )

        mp.setattr(xai_oauth, "_refresh_token", fake_refresh)
        refreshed = get_xai_oauth_token(proxy="http://127.0.0.1:7890")

        assert refreshed.access == "new-access"
        assert refreshed.refresh == "new-refresh"
        assert calls == [(expired, "http://127.0.0.1:7890")]
        assert get_xai_oauth_login_status() == refreshed

    # Case 3: logout waits for inflight refresh and removes the rotated token
    inflight_dir = tmp_path / "inflight_logout"
    inflight_dir.mkdir()
    with monkeypatch.context() as mp:
        _use_temp_credentials(mp, inflight_dir)
        expired = XAIToken(
            access="old-access",
            refresh="old-refresh",
            expires=int(time.time() * 1000) - 1,
        )
        xai_oauth._write_token(expired)
        refresh_started = threading.Event()
        finish_refresh = threading.Event()
        logout_started = threading.Event()
        logout_finished = threading.Event()
        refresh_errors: list[Exception] = []
        logout_results: list[bool] = []

        def fake_blocking_refresh(token: XAIToken, _proxy: str | None) -> XAIToken:
            refresh_started.set()
            assert finish_refresh.wait(timeout=2)
            return XAIToken(
                access="new-access",
                refresh=token.refresh,
                expires=int(time.time() * 1000) + 3_600_000,
            )

        def refresh_worker() -> None:
            try:
                get_xai_oauth_token()
            except Exception as exc:  # pragma: no cover - asserted below
                refresh_errors.append(exc)

        def logout_worker() -> None:
            logout_started.set()
            logout_results.append(logout_xai_oauth())
            logout_finished.set()

        mp.setattr(xai_oauth, "_refresh_token", fake_blocking_refresh)
        refresh_thread = threading.Thread(target=refresh_worker)
        refresh_thread.start()
        assert refresh_started.wait(timeout=2)

        logout_thread = threading.Thread(target=logout_worker)
        logout_thread.start()
        assert logout_started.wait(timeout=2)
        assert not logout_finished.wait(timeout=0.05)
        finish_refresh.set()
        refresh_thread.join(timeout=2)
        logout_thread.join(timeout=2)

        assert not refresh_thread.is_alive()
        assert not logout_thread.is_alive()
        assert refresh_errors == []
        assert logout_results == [True]
        assert not get_xai_oauth_storage_path().exists()

    # Case 4: refresh does not restore credentials removed after its initial read
    raced_dir = tmp_path / "raced_refresh"
    raced_dir.mkdir()
    with monkeypatch.context() as mp:
        _use_temp_credentials(mp, raced_dir)
        expired = XAIToken(
            access="old-access",
            refresh="old-refresh",
            expires=int(time.time() * 1000) - 1,
        )
        xai_oauth._write_token(expired)
        real_load_token = xai_oauth._load_token
        initial_read_finished = threading.Event()
        continue_refresh = threading.Event()
        raced_errors: list[Exception] = []
        first_load = True

        def gated_load_token() -> XAIToken | None:
            nonlocal first_load
            token = real_load_token()
            if first_load:
                first_load = False
                initial_read_finished.set()
                assert continue_refresh.wait(timeout=2)
            return token

        def raced_refresh_worker() -> None:
            try:
                get_xai_oauth_token()
            except Exception as exc:
                raced_errors.append(exc)

        mp.setattr(xai_oauth, "_load_token", gated_load_token)
        raced_thread = threading.Thread(target=raced_refresh_worker)
        raced_thread.start()
        assert initial_read_finished.wait(timeout=2)

        assert logout_xai_oauth() is True
        continue_refresh.set()
        raced_thread.join(timeout=2)

        assert not raced_thread.is_alive()
        assert len(raced_errors) == 1
        assert isinstance(raced_errors[0], XAIOAuthError)
        assert "not signed in" in str(raced_errors[0])
        assert not get_xai_oauth_storage_path().exists()
