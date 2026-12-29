from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import queue
import secrets
import threading
import time
import webbrowser
from collections.abc import Callable
from contextlib import suppress
from dataclasses import asdict, dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
from filelock import FileLock
from loguru import logger

from nanobot.config.paths import get_data_dir
from nanobot.utils.helpers import _write_text_atomic  # pyright: ignore[reportPrivateUsage]
from nanobot.utils.oauth_page import oauth_result_page as _callback_page

XAI_OAUTH_ISSUER = "https://auth.x.ai"
XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828"
XAI_CLIENT_VERSION = "1.0.13"
XAI_ALLOWED_CALLBACK_ORIGIN = "https://accounts.x.ai"
XAI_OAUTH_SCOPES = ("openid", "profile", "email", "offline_access", "grok-cli:access", "api:access",
    "conversations:read", "conversations:write", "workspaces:read", "workspaces:write")
_DISCOVERY_URL = f"{XAI_OAUTH_ISSUER}/.well-known/openid-configuration"
_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000
_DEFAULT_TOKEN_TTL_S = 60 * 60
_HTTP_TIMEOUT_S = 15.0

class XAIOAuthError(RuntimeError):
    pass

class XAIOAuthReauthRequiredError(XAIOAuthError):
    pass

@dataclass(frozen=True)
class XAIToken:
    access: str
    refresh: str | None
    expires: int
    account_id: str | None = None

    @classmethod
    def from_dict(cls, value: Any) -> XAIToken | None:
        if not isinstance(value, dict) or not isinstance((access := (d := cast(dict[str, Any], value)).get("access")), str) or not access:
            return None
        refresh = r if isinstance((r := d.get("refresh")), str) and r else None
        try:
            expires = int(d.get("expires") or 0)
        except (TypeError, ValueError):
            expires = 0
        account_id = a if isinstance((a := d.get("account_id")), str) and a else None
        return cls(access=access, refresh=refresh, expires=expires, account_id=account_id)

@dataclass(frozen=True)
class _Discovery:
    authorization_endpoint: str
    token_endpoint: str
    userinfo_endpoint: str | None

@dataclass(frozen=True)
class _CallbackResult:
    code: str | None = None
    state: str | None = None
    error: str | None = None

class XAIOAuthLoginFlow:
    def __init__(self, *, authorization_url: str, redirect_uri: str, verifier: str, state: str,
        discovery: _Discovery, proxy: str | None, result_queue: queue.Queue[_CallbackResult],
        server: ThreadingHTTPServer, timeout_s: float) -> None:
        self.authorization_url, self.redirect_uri = authorization_url, redirect_uri
        self._verifier, self._state, self._discovery, self._proxy = verifier, state, discovery, proxy
        self._result_queue, self._server = result_queue, server
        self._expires_at = time.monotonic() + timeout_s
        self._lock, self._stop_event = threading.Lock(), threading.Event()
        self._token: XAIToken | None = None
        self._error: Exception | None = None
        self._closed = False
        def serve() -> None:
            server.timeout = 0.2
            try:
                while not self._stop_event.is_set():
                    server.handle_request()
            finally:
                server.server_close()
        self._server_thread = threading.Thread(target=serve, name="nanobot-xai-grok-oauth-callback", daemon=True)
        self._timeout_timer = threading.Timer(timeout_s, self._expire)
        self._timeout_timer.daemon = True

    def start(self) -> XAIOAuthLoginFlow:
        with self._lock:
            self._raise_if_finished()
            self._server_thread.start()
            self._timeout_timer.start()
        return self

    @property
    def has_pending_work(self) -> bool: return self._server_thread.is_alive() or self._timeout_timer.is_alive()

    def wait_closed(self) -> None:
        for thread in (self._timeout_timer, self._server_thread):
            if thread.ident is not None:
                thread.join()

    @property
    def expired(self) -> bool: return time.monotonic() >= self._expires_at

    @property
    def remaining_seconds(self) -> int: return max(0, int(self._expires_at - time.monotonic()))

    def complete(self, authorization_code: str | None = None) -> XAIToken | None:
        with self._lock:
            if self._token is not None:
                return self._token
            self._raise_if_finished()
        callback: _CallbackResult | None = _CallbackResult(code=authorization_code.strip()) if authorization_code is not None else None
        if callback is None:
            with suppress(queue.Empty):
                callback = self._result_queue.get_nowait()
        if callback is None:
            with self._lock:
                if self._token is not None:
                    return self._token
                self._raise_if_finished()
                if self.expired:
                    self._expire_locked()
                    self._raise_if_finished()
            return None
        return self._finish(callback)

    def wait(self, timeout_s: float) -> XAIToken:
        with self._lock:
            if self._token is not None:
                return self._token
            self._raise_if_finished()
        try:
            callback = self._result_queue.get(timeout=timeout_s)
        except queue.Empty as exc:
            with self._lock:
                if self._error is not None:
                    raise self._error
            raise XAIOAuthError("Timed out waiting for xAI sign-in. Run `nanobot provider login xai-grok` to try again.") from exc
        return self._finish(callback)

    def cancel(self) -> None:
        with self._lock:
            if self._token is None and self._error is None:
                self._error = XAIOAuthError("xAI sign-in was cancelled.")
            self._close_locked()

    def _finish(self, callback: _CallbackResult) -> XAIToken:
        with self._lock:
            if self._token is not None:
                return self._token
            self._raise_if_finished()
            self._close_locked()
            try:
                if callback.error:
                    raise XAIOAuthError(f"xAI sign-in was not completed: {callback.error}")
                if not callback.code:
                    raise XAIOAuthError("xAI sign-in returned no authorization code.")
                if callback.state and not hmac.compare_digest(callback.state, self._state):
                    raise XAIOAuthError("xAI sign-in failed because the OAuth state did not match.")
                payload = _exchange_code(self._discovery.token_endpoint, code=callback.code, verifier=self._verifier,
                    redirect_uri=self.redirect_uri, proxy=self._proxy)
                token = _token_from_response(payload, account_id=_fetch_account(self._discovery.userinfo_endpoint, payload["access_token"], self._proxy))
                with _token_lock():
                    _write_token(token)
            except Exception as exc:
                self._error = exc
                raise
            self._token = token
            return token

    def _expire(self) -> None:
        with self._lock:
            if self._token is None and self._error is None:
                self._expire_locked()

    def _expire_locked(self) -> None:
        self._error = XAIOAuthError("xAI sign-in expired. Start a new sign-in flow.")
        self._close_locked()

    def _raise_if_finished(self) -> None:
        if self._token is None and self._error is not None:
            raise self._error

    def _close_locked(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._timeout_timer.cancel()
        self._stop_event.set()
        if self._server_thread.ident is None:
            self._server.server_close()

def get_xai_oauth_storage_path() -> Path:
    # Sharing Grok Build's credentials would let either client invalidate the other's refresh token.
    return get_data_dir() / "auth" / "xai.json"

def get_xai_oauth_login_status() -> XAIToken | None: return _load_token()

def logout_xai_oauth() -> bool:
    path = get_xai_oauth_storage_path()
    with _token_lock():
        try:
            path.unlink()
        except FileNotFoundError:
            return False
    return True

def login_xai_oauth(*, print_fn: Callable[[str], None] = print, prompt_fn: Callable[[str], str] | None = None,
    proxy: str | None = None, callback_timeout_s: float = 600, browser_opener: Callable[[str], bool] = webbrowser.open) -> XAIToken:
    flow = start_xai_oauth_login(proxy=proxy, timeout_s=callback_timeout_s)
    try:
        print_fn("Opening xAI sign-in in your browser...")
        print_fn(f"If it does not open automatically, visit:\n{flow.authorization_url}")
        opened = False
        with suppress(Exception):
            opened = bool(browser_opener(flow.authorization_url))
        if not opened and prompt_fn is not None:
            token = flow.complete(prompt_fn("Paste the final callback URL (or authorization code)"))
            if token is None:  # pragma: no cover - pasted input always resolves a callback
                raise XAIOAuthError("xAI sign-in returned no authorization code.")
            return token
        return flow.wait(callback_timeout_s)
    finally:
        flow.cancel()
        flow.wait_closed()

def start_xai_oauth_login(*, proxy: str | None = None, timeout_s: float = 600) -> XAIOAuthLoginFlow:
    return create_xai_oauth_login(proxy=proxy, timeout_s=timeout_s).start()

def create_xai_oauth_login(*, proxy: str | None = None, timeout_s: float = 600) -> XAIOAuthLoginFlow:
    discovery = _discover(proxy)
    verifier, challenge = _generate_pkce()
    state, nonce = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    result_queue: queue.Queue[_CallbackResult] = queue.Queue(maxsize=1)
    server = _make_callback_server(state, result_queue)
    redirect_uri = f"http://127.0.0.1:{server.server_port}/callback"
    return XAIOAuthLoginFlow(authorization_url=_build_authorize_url(discovery.authorization_endpoint,
        redirect_uri=redirect_uri, challenge=challenge, state=state, nonce=nonce), redirect_uri=redirect_uri,
        verifier=verifier, state=state, discovery=discovery, proxy=proxy, result_queue=result_queue,
        server=server, timeout_s=timeout_s)

def get_xai_oauth_token(*, proxy: str | None = None, min_ttl_ms: int = _TOKEN_REFRESH_MARGIN_MS, force_refresh: bool = False) -> XAIToken:
    not_signed_in = "xAI is not signed in. Run `nanobot provider login xai-grok` first."
    no_refresh = "The xAI login has expired and cannot be refreshed. Run `nanobot provider login xai-grok` again."
    if (token := _load_token()) is None:
        raise XAIOAuthReauthRequiredError(not_signed_in)
    if not force_refresh and _token_is_fresh(token, min_ttl_ms):
        return token
    if not token.refresh:
        if not force_refresh and token.expires > _now_ms():
            return token
        raise XAIOAuthReauthRequiredError(no_refresh)
    with _token_lock():
        if (latest := _load_token()) is None:
            raise XAIOAuthReauthRequiredError(not_signed_in)
        if not force_refresh and _token_is_fresh(latest, min_ttl_ms):
            return latest
        if not latest.refresh:
            raise XAIOAuthReauthRequiredError(no_refresh)
        refreshed = _refresh_token(latest, proxy)
        _write_token(refreshed)
        return refreshed

def _discover(proxy: str | None) -> _Discovery:
    try:
        with _http_client(proxy) as client:
            response = client.get(_DISCOVERY_URL)
    except httpx.HTTPError as exc:
        raise XAIOAuthError(f"Could not reach xAI sign-in: {type(exc).__name__}.") from exc
    if response.status_code != HTTPStatus.OK:
        raise _oauth_http_error(response, "discovery")
    try:
        payload = response.json()
    except ValueError as exc:
        raise XAIOAuthError("xAI sign-in discovery returned invalid JSON.") from exc
    if payload.get("issuer", "").rstrip("/") != XAI_OAUTH_ISSUER:
        raise XAIOAuthError("xAI sign-in discovery returned an unexpected issuer.")
    return _Discovery(_validate_xai_endpoint(payload.get("authorization_endpoint"), "authorization"),
        _validate_xai_endpoint(payload.get("token_endpoint"), "token"),
        _validate_xai_endpoint(u, "userinfo") if (u := payload.get("userinfo_endpoint")) else None)

def _validate_xai_endpoint(value: Any, label: str) -> str:
    if not isinstance(value, str):
        raise XAIOAuthError(f"xAI sign-in discovery omitted the {label} endpoint.")
    parsed = urlsplit(value)
    try:
        port = parsed.port
    except ValueError as exc:
        raise XAIOAuthError(f"xAI sign-in discovery returned an unsafe {label} endpoint.") from exc
    if parsed.scheme != "https" or parsed.hostname != "auth.x.ai" or parsed.username is not None or parsed.password is not None or port not in (None, 443):
        raise XAIOAuthError(f"xAI sign-in discovery returned an unsafe {label} endpoint.")
    return value

def _base64url(value: bytes) -> str: return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")

def _generate_pkce() -> tuple[str, str]:
    verifier = _base64url(secrets.token_bytes(32))
    return verifier, _base64url(hashlib.sha256(verifier.encode("ascii")).digest())

def _build_authorize_url(endpoint: str, *, redirect_uri: str, challenge: str, state: str, nonce: str) -> str:
    return f"{endpoint}?{urlencode({'response_type': 'code', 'client_id': XAI_CLIENT_ID, 'redirect_uri': redirect_uri, 'scope': ' '.join(XAI_OAUTH_SCOPES), 'code_challenge': challenge, 'code_challenge_method': 'S256', 'state': state, 'nonce': nonce, 'referrer': 'nanobot'})}"

def _make_callback_server(expected_state: str, result_queue: queue.Queue[_CallbackResult]) -> ThreadingHTTPServer:
    class CallbackHandler(BaseHTTPRequestHandler):
        def setup(self) -> None:
            super().setup()
            self.connection.settimeout(5)
        def do_OPTIONS(self) -> None:  # noqa: N802
            if self.path.split("?", 1)[0] != "/callback":
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            self.send_response(HTTPStatus.NO_CONTENT)
            self._send_cors_headers()
            for k, v in (("Access-Control-Allow-Methods", "GET, OPTIONS"), ("Access-Control-Allow-Headers", "Content-Type"), ("Access-Control-Allow-Private-Network", "true")):
                self.send_header(k, v)
            self.end_headers()
        def do_GET(self) -> None:  # noqa: N802
            parsed = urlsplit(self.path)
            if parsed.path != "/callback":
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            params = parse_qs(parsed.query)
            code, received_state = _first(params, "code"), _first(params, "state")
            error = _first(params, "error_description") or _first(params, "error")
            if code and received_state and hmac.compare_digest(received_state, expected_state):
                result, title, message = _CallbackResult(code=code, state=received_state), "Signed in to xAI", "You can close this tab and return to nanobot."
            elif code:
                result, title, message = _CallbackResult(error="OAuth state mismatch"), "Sign-in failed", "The sign-in response could not be verified. Return to nanobot and retry."
            else:
                result, title, message = _CallbackResult(error=error or "access denied"), "Access denied", "Return to nanobot and try signing in again."
            with suppress(queue.Full):
                result_queue.put_nowait(result)
            encoded = _callback_page(title, message).encode("utf-8")
            self.send_response(HTTPStatus.OK)
            self._send_cors_headers()
            for k, v in (("Content-Type", "text/html; charset=utf-8"), ("Content-Length", str(len(encoded))), ("Cache-Control", "no-store")):
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(encoded)
        def _send_cors_headers(self) -> None:
            if (origin := self.headers.get("Origin")) == XAI_ALLOWED_CALLBACK_ORIGIN:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        def log_message(self, format: str, *_args: Any) -> None: return
    server = ThreadingHTTPServer(("127.0.0.1", 0), CallbackHandler)
    server.daemon_threads = False
    return server

def _first(params: dict[str, list[str]], key: str) -> str | None:
    return values[0] if (values := params.get(key)) else None

def _post_token_form(url: str, data: dict[str, str], *, proxy: str | None, err_prefix: str, action: str) -> dict[str, Any]:
    try:
        with _http_client(proxy) as client:
            response = client.post(url, data=data, headers={"x-grok-client-version": XAI_CLIENT_VERSION})
    except httpx.HTTPError as exc:
        raise XAIOAuthError(f"{err_prefix}: {type(exc).__name__}.") from exc
    if not response.is_success:
        raise _oauth_http_error(response, action)
    try:
        payload = response.json()
    except ValueError as exc:
        raise XAIOAuthError("xAI sign-in returned an invalid token response.") from exc
    if not isinstance(payload, dict) or not isinstance((token_payload := cast(dict[str, Any], payload)).get("access_token"), str):
        raise XAIOAuthError("xAI sign-in returned no access token.")
    return token_payload

def _exchange_code(token_endpoint: str, *, code: str, verifier: str, redirect_uri: str, proxy: str | None) -> dict[str, Any]:
    return _post_token_form(token_endpoint, {"grant_type": "authorization_code", "code": code,
        "redirect_uri": redirect_uri, "client_id": XAI_CLIENT_ID, "code_verifier": verifier},
        proxy=proxy, err_prefix="Could not exchange the xAI sign-in code", action="token exchange")

def _refresh_token(token: XAIToken, proxy: str | None) -> XAIToken:
    payload = _post_token_form(f"{XAI_OAUTH_ISSUER}/oauth2/token",
        {"grant_type": "refresh_token", "refresh_token": token.refresh or "", "client_id": XAI_CLIENT_ID},
        proxy=proxy, err_prefix="Could not refresh the xAI login", action="token refresh")
    return _token_from_response(payload, account_id=token.account_id, previous_refresh=token.refresh)

def _token_from_response(payload: dict[str, Any], *, account_id: str | None, previous_refresh: str | None = None) -> XAIToken:
    try:
        expires_in = max(1, int(payload.get("expires_in") or _DEFAULT_TOKEN_TTL_S))
    except (TypeError, ValueError):
        expires_in = _DEFAULT_TOKEN_TTL_S
    refresh = r if isinstance((r := payload.get("refresh_token")), str) and r else previous_refresh
    return XAIToken(access=payload["access_token"], refresh=refresh, expires=_now_ms() + expires_in * 1000, account_id=account_id)

def _fetch_account(endpoint: str | None, access_token: str, proxy: str | None) -> str | None:
    if not endpoint:
        return None
    try:
        with _http_client(proxy) as client:
            response = client.get(endpoint, headers={"Authorization": f"Bearer {access_token}"})
        if not response.is_success or not isinstance((payload := response.json()), dict):
            return None
    except (httpx.HTTPError, ValueError):
        return None
    acct = cast(dict[str, Any], payload)
    return next((v for k in ("email", "preferred_username", "name", "sub") if isinstance((v := acct.get(k)), str) and v), None)

def _oauth_http_error(response: httpx.Response, action: str) -> XAIOAuthError:
    code = description = None
    with suppress(ValueError):
        if isinstance((payload := response.json()), dict):
            err = cast(dict[str, Any], payload)
            code = rc[:80] if isinstance((rc := err.get("error")), str) else None
            description = rd[:200] if isinstance((rd := err.get("error_description") or err.get("message")), str) else None
    detail = ": ".join(v for v in (code, description) if v)
    if action == "token refresh" and (response.status_code == 401 or (response.status_code in {400, 403} and code in {"invalid_grant", "invalid_token"})):
        return XAIOAuthReauthRequiredError("The xAI login has expired. Please sign in again.")
    return XAIOAuthError(f"xAI OAuth {action} failed with HTTP {response.status_code}{f' ({detail})' if detail else ''}.")

def _http_client(proxy: str | None) -> httpx.Client:
    kwargs: dict[str, Any] = {"timeout": _HTTP_TIMEOUT_S, **({"proxy": proxy, "trust_env": False} if proxy else {})}
    return httpx.Client(**kwargs)

def _token_lock() -> FileLock:
    path = get_xai_oauth_storage_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    return FileLock(str(path.with_suffix(".lock")), timeout=15)

def _load_token() -> XAIToken | None:
    try:
        return XAIToken.from_dict(json.loads(get_xai_oauth_storage_path().read_text(encoding="utf-8")))
    except FileNotFoundError:
        return None
    except (OSError, ValueError, TypeError) as exc:
        logger.warning("Could not read xAI OAuth credentials: {}", type(exc).__name__)
        return None

def _write_token(token: XAIToken) -> None:
    path = get_xai_oauth_storage_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with suppress(OSError):
        os.chmod(path.parent, 0o700)
    _write_text_atomic(path, json.dumps(asdict(token), indent=2, ensure_ascii=False))
    with suppress(OSError):
        os.chmod(path, 0o600)

def _token_is_fresh(token: XAIToken, min_ttl_ms: int) -> bool:
    return bool(token.access and token.expires > _now_ms() + max(0, min_ttl_ms))

def _now_ms() -> int: return int(time.time() * 1000)
