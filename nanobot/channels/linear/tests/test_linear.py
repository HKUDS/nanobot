from __future__ import annotations

import asyncio
import hashlib
import hmac
import http.client
import json
import socket
import sqlite3
import threading
import time
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Literal
from unittest.mock import AsyncMock, Mock
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import (
    ContextCompactionEvent,
    ProgressEvent,
    outbound_message_for_event,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels.linear import client as linear_client
from nanobot.channels.linear import connect as linear_connect
from nanobot.channels.linear import runtime as linear_runtime
from nanobot.channels.linear.client import LinearApiError, LinearClient, LinearMember
from nanobot.channels.linear.config import LinearConfig, validate_public_base_url
from nanobot.channels.linear.oauth import OAUTH_FLOWS, authorization_url
from nanobot.channels.linear.runtime import LinearChannel
from nanobot.channels.linear.server import LinearServerLease, acquire_http_server
from nanobot.channels.linear.state import LinearInstallation, LinearStateStore
from nanobot.channels.manager import ChannelManager


def _config(port: int = 3979) -> LinearConfig:
    return LinearConfig(
        client_id="client-id",
        client_secret="client-secret",
        webhook_signing_secret="webhook-secret",
        public_base_url="https://nanobot.example.com",
        host="127.0.0.1",
        port=port,
        allow_from=["*"],
    )


def _installation() -> LinearInstallation:
    return LinearInstallation(
        organization_id="org-1",
        oauth_client_id="client-id",
        organization_name="Example",
        app_user_id="app-user-1",
        access_token="access",
        refresh_token="refresh",
        expires_at=time.time() + 3600,
        scope=("read", "write", "app:mentionable", "app:assignable"),
    )


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _post_webhook(
    port: int,
    payload: dict[str, Any],
    *,
    signature: str | None = None,
    delivery: str = "delivery-1",
) -> tuple[int, bytes]:
    raw = json.dumps(payload, separators=(",", ":")).encode()
    actual_signature = signature or hmac.new(b"webhook-secret", raw, hashlib.sha256).hexdigest()
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    connection.request(
        "POST",
        "/linear/webhook",
        raw,
        {
            "Content-Type": "application/json",
            "Linear-Signature": actual_signature,
            "Linear-Delivery": delivery,
        },
    )
    response = connection.getresponse()
    body = response.read()
    connection.close()
    return response.status, body


def _agent_webhook(*, action: str = "created", signal: str = "") -> dict[str, Any]:
    activity: dict[str, Any] | None = None
    if action == "prompted":
        activity = {
            "id": "activity-1",
            "agentSessionId": "session-1",
            "content": {"type": "prompt", "body": "continue the work"},
            "signal": signal or None,
            "userId": "user-1",
        }
    return {
        "type": "AgentSessionEvent",
        "action": action,
        "oauthClientId": "client-id",
        "organizationId": "org-1",
        "webhookTimestamp": int(time.time() * 1000),
        "promptContext": "please investigate this issue",
        "agentActivity": activity,
        "agentSession": {
            "id": "session-1",
            "organizationId": "org-1",
            "creatorId": "user-1",
            "issueId": "issue-1",
            "commentId": "comment-1",
        },
    }


def test_config_oauth_url_and_state_store(tmp_path: Path) -> None:
    assert validate_public_base_url("https://nanobot.example.com") == "https://nanobot.example.com"
    assert LinearConfig(public_base_url="  https://nanobot.example.com/  ").public_base_url == (
        "https://nanobot.example.com"
    )
    for value in (
        "http://nanobot.example.com",
        "https://localhost:3979",
        "https://127.0.0.1",
        "https://nanobot.example.com/linear",
        "https://nanobot.example.com:invalid",
        "https://nanobot.example.com:",
    ):
        with pytest.raises(ValueError):
            validate_public_base_url(value)

    with pytest.raises(ValueError, match="must be different"):
        LinearConfig(
            webhook_path="/linear/events/",
            oauth_callback_path="/linear/events",
        )

    flow = OAUTH_FLOWS.create()
    try:
        parsed = urlparse(authorization_url(_config(), flow))
        query = parsed.query
        assert parsed.scheme == "https"
        assert "actor=app" in query
        assert "code_challenge_method=S256" in query
        assert "app%3Amentionable" in query
        assert "app%3Aassignable" in query
        assert f"state={flow.state}" in query
    finally:
        OAUTH_FLOWS.remove(flow)

    store = LinearStateStore(tmp_path / "linear.sqlite3")
    installation = _installation()
    store.save_installation(installation)
    second_installation = replace(
        installation,
        organization_id="org-2",
        organization_name="Second workspace",
        app_user_id="app-user-2",
        access_token="second-access",
        refresh_token="second-refresh",
    )
    store.save_installation(second_installation)

    assert store.installation("org-1") == installation
    assert store.installation("org-2") == second_installation
    assert store.list_installations("client-id") == [installation, second_installation]
    assert store.enqueue_webhook("delivery-1", _agent_webhook()) is True
    assert store.enqueue_webhook("delivery-1", _agent_webhook()) is False

    events = store.claim_webhooks()
    assert len(events) == 1
    assert events[0].delivery_id == "delivery-1"
    store.complete_webhook("delivery-1")
    assert store.claim_webhooks() == []
    assert store.enqueue_webhook("delivery-1", _agent_webhook()) is False


def test_http_server_webhooks_and_oauth_callbacks(tmp_path: Path) -> None:
    port = _free_port()
    config = _config(port)
    store = LinearStateStore(tmp_path / "webhooks.sqlite3")
    lease = acquire_http_server(config, store)
    try:
        status, _ = _post_webhook(port, _agent_webhook(), signature="invalid")
        assert status == 401

        status, _ = _post_webhook(port, _agent_webhook())
        assert status == 200
        status, _ = _post_webhook(port, _agent_webhook())
        assert status == 200
        assert len(store.claim_webhooks()) == 1

        comment = _agent_webhook()
        comment["type"] = "Comment"
        comment.pop("oauthClientId")
        status, body = _post_webhook(port, comment, delivery="comment-1")
        assert status == 200
        assert b"ignored" in body

        stale = _agent_webhook()
        stale["webhookTimestamp"] = int((time.time() - 120) * 1000)
        assert _post_webhook(port, stale, delivery="stale-1")[0] == 401

        other_app = _agent_webhook()
        other_app["oauthClientId"] = "other-client"
        assert _post_webhook(port, other_app, delivery="other-app")[0] == 403
    finally:
        lease.close()

    port = _free_port()
    lease = acquire_http_server(_config(port), LinearStateStore(tmp_path / "oauth.sqlite3"))
    flow_ok = OAUTH_FLOWS.create()
    flow_cancel = OAUTH_FLOWS.create()
    try:
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        connection.request(
            "GET",
            f"/linear/oauth/callback?state={flow_ok.state}&code=authorization-code",
        )
        response = connection.getresponse()
        body = response.read()
        connection.close()
        assert response.status == 200
        assert b"Authorization received" in body
        assert b"Linear connected" not in body
        assert flow_ok.code == "authorization-code"

        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        connection.request(
            "GET",
            f"/linear/oauth/callback?state={flow_cancel.state}&error=access_denied",
        )
        response = connection.getresponse()
        body = response.read()
        connection.close()
        assert response.status == 200
        assert b"Authorization not completed" in body
        assert b"Linear connected" not in body
        assert b"Existing workspace connections are unchanged" in body
        assert b"leave Linear disconnected" not in body
        assert flow_cancel.error == "access_denied"
    finally:
        OAUTH_FLOWS.remove(flow_ok)
        OAUTH_FLOWS.remove(flow_cancel)
        lease.close()


@pytest.mark.asyncio
async def test_connect_store_authorization_polling_and_expiry(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for i, (concurrent, close_fails_once) in enumerate([
        (False, False),
        (True, False),
        (False, True),
    ]):
        case_dir = tmp_path / f"poll_{i}"
        case_dir.mkdir()
        state = LinearStateStore(case_dir / "linear.sqlite3")
        lease = Mock(spec=LinearServerLease)
        if close_fails_once:
            lease.close.side_effect = [RuntimeError("listener close failed"), None]

        async def exchange_code(
            _code: str,
            _verifier: str,
            *,
            target_state: LinearStateStore = state,
        ) -> LinearInstallation:
            await asyncio.sleep(0)
            installation = _installation()
            target_state.save_installation(installation)
            return installation

        client = Mock(spec=LinearClient)
        client.exchange_code = AsyncMock(side_effect=exchange_code)
        client.close = AsyncMock()
        with monkeypatch.context() as mp:
            mp.setattr(linear_connect, "_load_linear_config", _config)
            mp.setattr(linear_connect, "LinearStateStore", lambda s=state: s)
            mp.setattr(linear_connect, "LinearClient", lambda *_args, c=client: c)
            mp.setattr(linear_connect, "acquire_http_server", lambda *_args, lse=lease: lse)
            store = linear_connect.LinearConnectStore()
            started_at = time.monotonic()
            started = await store.handle("start", {})
            assert store.has_pending_work is True
            session_id = started["session_id"]
            query = {"session_id": [session_id]}
            oauth_state = parse_qs(urlparse(started["authorization_url"]).query)["state"][0]
            try:
                assert OAUTH_FLOWS.complete(oauth_state, code="authorization-code", error=None)
                if close_fails_once:
                    with pytest.raises(RuntimeError, match="listener close failed"):
                        await store.handle("poll", query)
                    assert store.has_pending_work is True
                if concurrent:
                    first, repeated = await asyncio.gather(
                        store.handle("poll", query),
                        store.handle("poll", query),
                    )
                else:
                    first = await store.handle("poll", query)
                    repeated = await store.handle("poll", query)
                assert first["status"] == "succeeded", f"case={(concurrent, close_fails_once)}"
                assert store.has_pending_work is False
                assert repeated == first
                assert (await store.handle("poll", query)) == first
                assert state.has_installations("client-id")
                client.exchange_code.assert_awaited_once()
                assert lease.close.call_count == (2 if close_fails_once else 1)
                assert (await store.handle("poll", {"session_id": ["unknown"]}))["status"] == "expired"

                mp.setattr(
                    linear_connect,
                    "time",
                    SimpleNamespace(
                        monotonic=lambda sa=started_at: sa + linear_connect.FLOW_TTL_SECONDS + 10
                    ),
                )
                assert (await store.handle("poll", query))["status"] == "expired"
                assert state.has_installations("client-id")
            finally:
                await store.cancel(session_id)

    abandoned_dir = tmp_path / "abandoned"
    abandoned_dir.mkdir()
    state = LinearStateStore(abandoned_dir / "linear.sqlite3")
    lease = Mock(spec=LinearServerLease)
    with monkeypatch.context() as mp:
        mp.setattr(linear_connect, "_load_linear_config", _config)
        mp.setattr(linear_connect, "LinearStateStore", lambda: state)
        mp.setattr(linear_connect, "acquire_http_server", lambda *_args: lease)
        mp.setattr("nanobot.channels.linear.oauth.FLOW_TTL_SECONDS", 0.02)
        store = linear_connect.LinearConnectStore()
        started = await store.start()
        task = store._sessions[started["session_id"]].expiry_task
        assert task is not None
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=1)
            assert store.has_pending_work is False
            assert not store._sessions
            lease.close.assert_called_once()
        finally:
            await store.close()


@pytest.mark.asyncio
async def test_connect_shutdown_joins_real_webhook_writer(tmp_path, monkeypatch) -> None:
    port = _free_port()
    state = LinearStateStore(tmp_path / "linear.sqlite3")
    loop = asyncio.get_running_loop()
    write_entered, writer_join_entered = asyncio.Event(), asyncio.Event()
    allow_write = threading.Event()
    writer_thread: threading.Thread | None = None
    enqueue = state.enqueue_webhook
    monkeypatch.setattr(linear_connect, "_load_linear_config", lambda: _config(port))
    monkeypatch.setattr(linear_connect, "LinearStateStore", lambda: state)

    def enqueue_after_release(delivery, payload):
        nonlocal writer_thread
        writer_thread = threading.current_thread()
        loop.call_soon_threadsafe(write_entered.set)
        allow_write.wait()
        return enqueue(delivery, payload)

    monkeypatch.setattr(state, "enqueue_webhook", enqueue_after_release)
    store = linear_connect.LinearConnectStore()
    await store.start()
    raw = json.dumps(_agent_webhook(), separators=(",", ":")).encode()
    signature = hmac.new(b"webhook-secret", raw, hashlib.sha256).hexdigest()
    async with httpx.AsyncClient(timeout=None, trust_env=False) as client:
        request = asyncio.create_task(client.post(
            f"http://127.0.0.1:{port}/linear/webhook",
            content=raw,
            headers={
                "Content-Type": "application/json",
                "Linear-Signature": signature,
                "Linear-Delivery": "delivery-1",
            },
        ))
        closing = None
        try:
            async with asyncio.timeout(10):
                await write_entered.wait()
                assert writer_thread is not None
                writer_join = writer_thread.join

                def join_and_signal(timeout=None):
                    loop.call_soon_threadsafe(writer_join_entered.set)
                    writer_join(timeout)

                monkeypatch.setattr(writer_thread, "join", join_and_signal)
                closing = asyncio.create_task(store.close())
                await writer_join_entered.wait()
                assert not closing.done()
                assert store.has_pending_work is True
        finally:
            allow_write.set()
            try:
                response = await asyncio.wait_for(request, timeout=10)
            finally:
                if closing is not None:
                    await closing
                else:
                    await store.close()
    assert response.status_code == 200
    assert store.has_pending_work is False
    assert not store._sessions
    assert [event.delivery_id for event in state.claim_webhooks()] == ["delivery-1"]


@pytest.mark.asyncio
async def test_connect_store_inspect_and_disconnect_workspaces(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ok_dir = tmp_path / "disconnect_ok"
    ok_dir.mkdir()
    state = LinearStateStore(ok_dir / "linear.sqlite3")
    installation = _installation()
    state.save_installation(installation)
    client = SimpleNamespace(revoke_installation=AsyncMock(), close=AsyncMock())
    with monkeypatch.context() as mp:
        mp.setattr(linear_connect, "_load_linear_config", _config)
        mp.setattr(linear_connect, "LinearStateStore", lambda: state)
        mp.setattr(linear_connect, "LinearClient", lambda *_args: client)
        store = linear_connect.LinearConnectStore()

        inspected = await store.handle("start", {"operation": ["inspect"]})
        assert inspected["status"] == "inspected"
        assert inspected["installations"] == [{
            "organization_id": "org-1",
            "organization_name": "Example",
            "scopes": ["read", "write", "app:mentionable", "app:assignable"],
            "authorization_status": "authorized",
            "missing_scopes": [],
        }]

        disconnected = await store.handle(
            "start",
            {"operation": ["disconnect"], "organization_id": ["org-1"]},
        )
        assert disconnected["status"] == "disconnected"
        assert disconnected["installations"] == []
        assert state.installation("org-1") is None
        client.revoke_installation.assert_awaited_once_with(installation)

        state.save_installation(replace(_installation(), scope=("read", "write", "app:mentionable")))
        outdated = await store.handle("start", {"operation": ["inspect"]})
        assert outdated["installations"][0]["authorization_status"] == "missing_scopes"
        assert outdated["installations"][0]["missing_scopes"] == ["app:assignable"]

    fail_dir = tmp_path / "disconnect_fail"
    fail_dir.mkdir()
    state = LinearStateStore(fail_dir / "linear.sqlite3")
    installation = _installation()
    state.save_installation(installation)
    state.set_member_access(
        installation.oauth_client_id,
        installation.organization_id,
        "user-1",
        allowed=True,
    )
    failing_client = SimpleNamespace(
        revoke_installation=AsyncMock(side_effect=LinearApiError("network unavailable")),
        close=AsyncMock(),
    )
    with monkeypatch.context() as mp:
        mp.setattr(linear_connect, "_load_linear_config", _config)
        mp.setattr(linear_connect, "LinearStateStore", lambda: state)
        mp.setattr(linear_connect, "LinearClient", lambda *_args: failing_client)
        with pytest.raises(linear_connect.ChannelConnectError, match="Unable to revoke"):
            await linear_connect.LinearConnectStore().handle(
                "start",
                {"operation": ["disconnect"], "organization_id": ["org-1"]},
            )
    assert state.installation("org-1") == installation
    assert state.member_access(installation.oauth_client_id, "org-1", "user-1") is True
    failing_client.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_client_oauth_exchange_graphql_errors_and_token_refresh(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def exchange_ok_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/oauth/token":
            return httpx.Response(
                200,
                json={
                    "access_token": "access",
                    "refresh_token": "refresh",
                    "expires_in": 86400,
                    "scope": "read write app:mentionable app:assignable",
                },
            )
        return httpx.Response(
            200,
            json={
                "data": {
                    "viewer": {
                        "id": "app-user-1",
                        "organization": {"id": "org-1", "name": "Example"},
                    }
                }
            },
        )

    state = LinearStateStore(tmp_path / "exchange_ok.sqlite3")
    http = httpx.AsyncClient(transport=httpx.MockTransport(exchange_ok_handler))
    try:
        installation = await LinearClient(_config(), state, http).exchange_code("code", "verifier")
    finally:
        await http.aclose()
    assert installation.app_user_id == "app-user-1"
    assert installation.organization_id == "org-1"
    assert state.installation("org-1") == installation

    def exchange_missing_scope(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/oauth/token":
            return httpx.Response(
                200,
                json={
                    "access_token": "access",
                    "refresh_token": "refresh",
                    "expires_in": 86400,
                    "scope": "read write",
                },
            )
        return httpx.Response(
            200,
            json={
                "data": {
                    "viewer": {
                        "id": "app-user-1",
                        "organization": {"id": "org-1", "name": "Example"},
                    }
                }
            },
        )

    state = LinearStateStore(tmp_path / "exchange_missing.sqlite3")
    http = httpx.AsyncClient(transport=httpx.MockTransport(exchange_missing_scope))
    try:
        with pytest.raises(LinearApiError, match="app:mentionable"):
            await LinearClient(_config(), state, http).exchange_code("code", "verifier")
    finally:
        await http.aclose()
    assert state.has_installations() is False

    state = LinearStateStore(tmp_path / "server_error.sqlite3")
    state.save_installation(_installation())
    http = httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _r: httpx.Response(503, text="temporarily unavailable"))
    )
    try:
        with pytest.raises(LinearApiError) as error:
            await LinearClient(_config(), state, http).graphql("org-1", "query Test { viewer { id } }", {})
    finally:
        await http.aclose()
    assert error.value.retryable is True

    now = 1_800_000_000.0
    reset_at = int((now + 60) * 1000)

    def rate_limit_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400,
            headers={"X-RateLimit-Requests-Reset": str(reset_at)},
            json={
                "errors": [{
                    "message": "Request limit exceeded",
                    "extensions": {"code": "RATELIMITED"},
                }]
            },
        )

    state = LinearStateStore(tmp_path / "rate_limit.sqlite3")
    state.save_installation(replace(_installation(), expires_at=now + 3600))
    http = httpx.AsyncClient(transport=httpx.MockTransport(rate_limit_handler))
    with monkeypatch.context() as mp:
        mp.setattr(linear_client, "time", SimpleNamespace(time=lambda: now + 12.5))
        try:
            with pytest.raises(LinearApiError, match="Request limit exceeded") as error:
                await LinearClient(_config(), state, http).graphql(
                    "org-1", "query Test { viewer { id } }", {}
                )
        finally:
            await http.aclose()
    assert error.value.retryable is True
    assert error.value.retry_after is not None
    assert error.value.retry_after == 47.5

    seen_refresh_form: dict[str, list[str]] = {}

    def refresh_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/oauth/token":
            seen_refresh_form.update(parse_qs(request.content.decode()))
            return httpx.Response(
                200,
                json={
                    "access_token": "rotated-access",
                    "refresh_token": "rotated-refresh",
                    "expires_in": 86400,
                    "scope": "read write app:mentionable app:assignable",
                },
            )
        assert request.headers["Authorization"] == "Bearer rotated-access"
        return httpx.Response(200, json={"data": {"viewer": {"id": "app-user-1"}}})

    state = LinearStateStore(tmp_path / "refresh.sqlite3")
    state.save_installation(replace(_installation(), expires_at=time.time() - 1))
    http = httpx.AsyncClient(transport=httpx.MockTransport(refresh_handler))
    try:
        data = await LinearClient(_config(), state, http).graphql(
            "org-1", "query Test { viewer { id } }", {}
        )
    finally:
        await http.aclose()
    assert data["viewer"] == {"id": "app-user-1"}
    assert seen_refresh_form["grant_type"] == ["refresh_token"]
    assert seen_refresh_form["refresh_token"] == ["refresh"]
    refreshed = state.installation("org-1")
    assert refreshed is not None
    assert refreshed.access_token == "rotated-access"
    assert refreshed.refresh_token == "rotated-refresh"


@pytest.mark.asyncio
async def test_client_attachments_and_token_revocation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attachment = tmp_path / "report.txt"
    attachment.write_text("report body", encoding="utf-8")
    seen_put = False

    def upload_handler(request: httpx.Request) -> httpx.Response:
        nonlocal seen_put
        if request.url.host == "api.linear.app":
            return httpx.Response(200, json={"data": {"fileUpload": {
                "success": True,
                "uploadFile": {
                    "uploadUrl": "https://uploads.linear.app/signed/report.txt",
                    "assetUrl": "https://uploads.linear.app/assets/report.txt",
                    "headers": [{"key": "x-upload-token", "value": "signed"}],
                },
            }}})
        seen_put = True
        assert request.content == b"report body"
        assert request.headers["x-upload-token"] == "signed"
        assert request.headers["content-type"].startswith("text/plain")
        assert request.headers["cache-control"] == "public, max-age=31536000"
        return httpx.Response(200)

    state = LinearStateStore(tmp_path / "upload.sqlite3")
    state.save_installation(_installation())
    http = httpx.AsyncClient(transport=httpx.MockTransport(upload_handler))
    with monkeypatch.context() as mp:
        mp.setattr(linear_client, "validate_url_target", lambda _url: (True, ""))
        try:
            asset_url = await LinearClient(_config(), state, http).upload_file("org-1", attachment)
        finally:
            await http.aclose()
    assert seen_put is True
    assert asset_url == "https://uploads.linear.app/assets/report.txt"

    def download_handler(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "uploads.linear.app"
        assert request.headers["Authorization"] == "Bearer access"
        return httpx.Response(200, headers={"Content-Type": "image/png"}, content=b"png")

    state = LinearStateStore(tmp_path / "download.sqlite3")
    state.save_installation(_installation())
    http = httpx.AsyncClient(transport=httpx.MockTransport(download_handler))
    try:
        body, content_type = await LinearClient(_config(), state, http).download_file(
            "org-1", "https://uploads.linear.app/private/image"
        )
    finally:
        await http.aclose()
    assert body == b"png"
    assert content_type == "image/png"

    requests: list[dict[str, list[str]]] = []

    def revoke_handler(request: httpx.Request) -> httpx.Response:
        assert request.url == "https://api.linear.app/oauth/revoke"
        requests.append(parse_qs(request.content.decode()))
        return httpx.Response(200 if len(requests) == 1 else 400)

    state = LinearStateStore(tmp_path / "revoke.sqlite3")
    http = httpx.AsyncClient(transport=httpx.MockTransport(revoke_handler))
    try:
        await LinearClient(_config(), state, http).revoke_installation(_installation())
    finally:
        await http.aclose()
    assert requests == [
        {"token": ["access"], "token_type_hint": ["access_token"]},
        {"token": ["refresh"], "token_type_hint": ["refresh_token"]},
    ]


class _FakeLinearClient:
    def __init__(self) -> None:
        self.activities: list[dict[str, Any]] = []
        self.downloads: list[str] = []

    async def list_members(
        self, _organization_id: str, *, user_id: str | None = None,
    ) -> list[LinearMember]:
        return [{"id": user_id or "user-1", "name": "Member", "teams": ["Team"]}]

    async def create_activity(
        self,
        organization_id: str,
        agent_session_id: str,
        content: dict[str, Any],
        *,
        activity_id: str,
        ephemeral: bool = False,
        signal: str | None = None,
        signal_metadata: dict[str, Any] | None = None,
    ) -> None:
        self.activities.append(
            {
                "organization_id": organization_id,
                "agent_session_id": agent_session_id,
                "content": content,
                "activity_id": activity_id,
                "ephemeral": ephemeral,
                "signal": signal,
                "signal_metadata": signal_metadata,
            }
        )

    async def upload_file(self, _organization_id: str, file_path: Path) -> str:
        return f"https://uploads.linear.app/{file_path.name}"

    async def download_file(
        self,
        _organization_id: str,
        url: str,
        *,
        max_bytes: int = linear_client.MAX_DOWNLOAD_BYTES,
    ) -> tuple[bytes, str]:
        self.downloads.append(url)
        if len(b"image") > max_bytes:
            raise LinearApiError("Linear attachment exceeds the download budget")
        return b"image", "image/png"


def _runtime(tmp_path: Path) -> tuple[LinearChannel, _FakeLinearClient]:
    channel = LinearChannel(_config(), MessageBus())
    state = LinearStateStore(tmp_path / "linear.sqlite3")
    state.save_installation(_installation())
    fake = _FakeLinearClient()
    channel._state = state  # pyright: ignore[reportPrivateUsage]
    channel._client = fake  # type: ignore[assignment]  # pyright: ignore[reportPrivateUsage]
    return channel, fake


@pytest.mark.asyncio
async def test_inbound_agent_sessions_issue_context_and_signals(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    created_dir = tmp_path / "created"
    created_dir.mkdir()
    channel, client = _runtime(created_dir)
    await channel._process_webhook("delivery-1", _agent_webhook())  # pyright: ignore[reportPrivateUsage]
    inbound = await channel.bus.consume_inbound()
    assert inbound.content == "please investigate this issue"
    assert inbound.sender_id == "user-1"
    assert inbound.chat_id == "session-1"
    assert inbound.session_key == "linear:org-1:session-1"
    assert inbound.metadata["linear"]["issue_id"] == "issue-1"
    assert client.activities[0]["content"] == {"type": "thought", "body": "Starting…"}

    paired_dir = tmp_path / "paired"
    paired_dir.mkdir()
    channel, _ = _runtime(paired_dir)
    with monkeypatch.context() as mp:
        mp.setattr(channel, "is_allowed", lambda _sender: False)
        await channel._process_webhook("unpaired", _agent_webhook())  # pyright: ignore[reportPrivateUsage]
        assert channel.bus.inbound.empty()

        mp.setattr(channel, "is_allowed", lambda _sender: True)
        payload = _agent_webhook(action="prompted")
        payload.pop("promptContext")
        payload["agentSession"].pop("issueId")
        payload["agentSession"]["issue"] = {
            "id": "issue-1",
            "identifier": "CHE-6",
            "title": "Update documentation",
            "description": "Document webhook delivery setup.",
            "url": "https://linear.app/example/issue/CHE-6",
        }
        payload["agentActivity"]["body"] = "What is the current task?"
        await channel._process_webhook("paired-followup", payload)  # pyright: ignore[reportPrivateUsage]
    inbound = await channel.bus.consume_inbound()
    assert "CHE-6" in inbound.content
    assert "Update documentation" in inbound.content
    assert "Document webhook delivery setup." in inbound.content
    assert inbound.content.endswith("What is the current task?")
    assert inbound.metadata["linear"]["issue_id"] == "issue-1"

    for action in ("created", "prompted"):
        action_dir = tmp_path / f"issue_id_only_{action}"
        action_dir.mkdir()
        channel, _ = _runtime(action_dir)
        payload = _agent_webhook(action=action)
        payload.pop("promptContext")
        await channel._process_webhook("issue-id-only", payload)  # pyright: ignore[reportPrivateUsage]
        inbound = await channel.bus.consume_inbound()
        assert '"id": "issue-1"' in inbound.content, f"action={action}"

    repeat_dir = tmp_path / "repeat"
    repeat_dir.mkdir()
    channel, _ = _runtime(repeat_dir)
    payload = _agent_webhook(action="prompted")
    payload["agentSession"]["issue"] = {"id": "issue-1", "title": "Original title"}
    payload["agentActivity"]["body"] = "Continue"
    for delivery, expected_context in (("first", True), ("second", False)):
        await channel._process_webhook(delivery, payload)  # pyright: ignore[reportPrivateUsage]
        content = (await channel.bus.consume_inbound()).content
        assert ("Current Linear issue:" in content) is expected_context
        assert content.endswith("Continue")

    payload["agentSession"]["issue"]["title"] = "Updated title"
    await channel._process_webhook("changed", payload)  # pyright: ignore[reportPrivateUsage]
    assert "Updated title" in (await channel.bus.consume_inbound()).content

    payload["agentSession"]["id"] = "another-session"
    await channel._process_webhook("another", payload)  # pyright: ignore[reportPrivateUsage]
    assert "Updated title" in (await channel.bus.consume_inbound()).content

    slash_dir = tmp_path / "slash"
    slash_dir.mkdir()
    channel, _ = _runtime(slash_dir)
    payload = _agent_webhook(action="prompted")
    payload["agentActivity"]["body"] = "/help"
    await channel._process_webhook("command", payload)  # pyright: ignore[reportPrivateUsage]
    assert (await channel.bus.consume_inbound()).content == "/help"
    payload["agentActivity"]["body"] = "Continue"
    await channel._process_webhook("after-command", payload)  # pyright: ignore[reportPrivateUsage]
    assert "Current Linear issue:" in (await channel.bus.consume_inbound()).content

    stop_dir = tmp_path / "stop"
    stop_dir.mkdir()
    channel, client = _runtime(stop_dir)
    await channel._process_webhook(  # pyright: ignore[reportPrivateUsage]
        "delivery-2",
        _agent_webhook(action="prompted", signal="stop"),
    )
    inbound = await channel.bus.consume_inbound()
    assert inbound.content == "/stop"
    assert inbound.metadata["linear"]["signal"] == "stop"
    assert client.activities == []

    echo_dir = tmp_path / "echo"
    echo_dir.mkdir()
    channel, _ = _runtime(echo_dir)
    payload = _agent_webhook(action="prompted")
    payload["agentActivity"]["userId"] = "app-user-1"
    await channel._process_webhook("delivery-3", payload)  # pyright: ignore[reportPrivateUsage]
    assert channel.bus.inbound.empty()


@pytest.mark.asyncio
async def test_inbound_attachments_download_ordering_pairing_and_limits(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dl_dir = tmp_path / "download"
    dl_dir.mkdir()
    channel, client = _runtime(dl_dir)
    media_dir = dl_dir / "media"
    media_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(linear_runtime, "get_media_dir", lambda _channel: media_dir)
        payload = _agent_webhook()
        payload["promptContext"] = (
            "Review ![checkout.png](https://uploads.linear.app/private/image-1)"
        )
        await channel._process_webhook("delivery-media", payload)  # pyright: ignore[reportPrivateUsage]
    inbound = await channel.bus.consume_inbound()
    assert client.downloads == ["https://uploads.linear.app/private/image-1"]
    assert len(inbound.media) == 1
    assert Path(inbound.media[0]).name == "delivery-media_1_checkout.png"
    assert Path(inbound.media[0]).read_bytes() == b"image"

    same_dir = tmp_path / "same_names"
    same_dir.mkdir()
    channel, client = _runtime(same_dir)
    with monkeypatch.context() as mp:
        mp.setattr(linear_runtime, "get_media_dir", lambda _channel: same_dir)
        mp.setattr(client, "download_file", AsyncMock(side_effect=[
            (b"first image", "image/png"),
            (b"second image", "image/png"),
        ]))
        payload = _agent_webhook()
        payload["promptContext"] = (
            "Compare ![image.png](https://uploads.linear.app/private/one) "
            "with ![image.png](https://uploads.linear.app/private/two)"
        )
        await channel._process_webhook("same-names", payload)  # pyright: ignore[reportPrivateUsage]
    inbound = await channel.bus.consume_inbound()
    assert len(set(inbound.media)) == 2
    assert [Path(path).read_bytes() for path in inbound.media] == [b"first image", b"second image"]

    order_dir = tmp_path / "order"
    order_dir.mkdir()
    channel, client = _runtime(order_dir)
    download_started = asyncio.Event()
    release_download = asyncio.Event()

    async def slow_download(*_args: object, **_kwargs: object) -> tuple[bytes, str]:
        download_started.set()
        await release_download.wait()
        return b"image", "image/png"

    with monkeypatch.context() as mp:
        mp.setattr(linear_runtime, "get_media_dir", lambda _channel: order_dir)
        mp.setattr(client, "download_file", slow_download)
        payload = _agent_webhook()
        payload["promptContext"] = "Review https://uploads.linear.app/private/image"
        task = asyncio.create_task(
            channel._process_webhook("slow-download", payload)  # pyright: ignore[reportPrivateUsage]
        )
        try:
            await asyncio.wait_for(download_started.wait(), timeout=5)
            assert client.activities[0]["content"] == {"type": "thought", "body": "Starting…"}
            assert channel.bus.inbound.empty()
        finally:
            release_download.set()
            await asyncio.wait_for(task, timeout=5)
    assert len((await channel.bus.consume_inbound()).media) == 1

    unpaired_dir = tmp_path / "unpaired"
    unpaired_dir.mkdir()
    channel, client = _runtime(unpaired_dir)
    channel.config.allow_from = []
    media_dir = unpaired_dir / "media"
    media_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(channel, "is_allowed", lambda _sender_id: False)
        mp.setattr(linear_runtime, "get_media_dir", lambda _channel: media_dir)
        payload = _agent_webhook()
        payload["promptContext"] = "Review https://uploads.linear.app/private/image-1"
        await channel._process_webhook("delivery-unpaired", payload)  # pyright: ignore[reportPrivateUsage]
    assert client.downloads == []
    assert list(media_dir.iterdir()) == []
    assert client.activities[0]["content"]["type"] == "response"
    assert "pairing" in client.activities[0]["content"]["body"].lower()

    budget_dir = tmp_path / "budget"
    budget_dir.mkdir()
    channel, client = _runtime(budget_dir)
    media_dir = budget_dir / "media"
    media_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(linear_runtime, "get_media_dir", lambda _channel: media_dir)
        mp.setattr(linear_runtime, "MAX_DOWNLOAD_BYTES", 7)
        payload = _agent_webhook()
        payload["promptContext"] = (
            "Review https://uploads.linear.app/private/one "
            "and https://uploads.linear.app/private/two"
        )
        await channel._process_webhook("delivery-budget", payload)  # pyright: ignore[reportPrivateUsage]
    inbound = await channel.bus.consume_inbound()
    assert len(inbound.media) == 1
    assert client.downloads == [
        "https://uploads.linear.app/private/one",
        "https://uploads.linear.app/private/two",
    ]
    assert "[Attachment unavailable: two]" in inbound.content

    count_dir = tmp_path / "count"
    count_dir.mkdir()
    channel, client = _runtime(count_dir)
    media_dir = count_dir / "media"
    media_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(linear_runtime, "get_media_dir", lambda _channel: media_dir)
        mp.setattr(linear_runtime, "MAX_PROMPT_ATTACHMENTS", 1)
        payload = _agent_webhook()
        payload["promptContext"] = (
            "Review https://uploads.linear.app/private/one "
            "and https://uploads.linear.app/private/two"
        )
        await channel._process_webhook("delivery-count", payload)  # pyright: ignore[reportPrivateUsage]
    inbound = await channel.bus.consume_inbound()
    assert client.downloads == ["https://uploads.linear.app/private/one"]
    assert "[Only the first 1 attachments were accepted.]" in inbound.content


@pytest.mark.asyncio
async def test_outbound_activities_media_elicitation_redaction_and_reasoning(
    tmp_path: Path,
) -> None:
    metadata = {
        "linear": {"organization_id": "org-1", "agent_session_id": "session-1"}
    }

    shapes_dir = tmp_path / "shapes"
    shapes_dir.mkdir()
    channel, client = _runtime(shapes_dir)
    response = OutboundMessage(
        channel="linear",
        chat_id="session-1",
        content="Done",
        metadata=metadata,
    )
    await channel.send(response)
    activity_id = client.activities[-1]["activity_id"]
    await channel.send(response)

    tool = OutboundMessage(
        channel="linear",
        chat_id="session-1",
        content="",
        metadata=metadata,
        event=ProgressEvent(
            tool_events=[{
                "phase": "end",
                "call_id": "call-1",
                "name": "linear_get_issue",
                "arguments": {"id": "issue-1"},
                "result": {"title": "Bug"},
            }]
        ),
    )
    await ChannelManager._send_once(channel, channel.prepare_tool_events(tool))
    assert client.activities[0]["content"] == {"type": "response", "body": "Done"}
    assert client.activities[1]["activity_id"] == activity_id
    assert client.activities[2]["content"]["type"] == "action"
    assert client.activities[2]["content"]["action"] == "Linear Get Issue"

    buttons_dir = tmp_path / "buttons"
    buttons_dir.mkdir()
    channel, client = _runtime(buttons_dir)
    attachment = buttons_dir / "choice.png"
    attachment.write_bytes(b"png")
    await channel.send(OutboundMessage(
        channel="linear",
        chat_id="session-1",
        content="Choose a priority",
        media=[str(attachment)],
        buttons=[["High", "Low"]],
        metadata=metadata,
    ))
    assert client.activities[0]["content"] == {
        "type": "elicitation",
        "body": (
            "Choose a priority\n\n"
            "![choice.png](https://uploads.linear.app/choice.png)"
        ),
    }
    assert client.activities[0]["signal"] == "select"
    assert client.activities[0]["signal_metadata"] == {
        "options": [
            {"label": "High", "value": "High"},
            {"label": "Low", "value": "Low"},
        ]
    }

    media_out_dir = tmp_path / "media_out"
    media_out_dir.mkdir()
    channel, client = _runtime(media_out_dir)
    attachment = media_out_dir / "diagram.png"
    attachment.write_bytes(b"png")
    await channel.send(OutboundMessage(
        channel="linear",
        chat_id="session-1",
        content="Here is the diagram.",
        media=[str(attachment)],
        metadata=metadata,
    ))
    assert client.activities[0]["content"] == {
        "type": "response",
        "body": (
            "Here is the diagram.\n\n"
            "![diagram.png](https://uploads.linear.app/diagram.png)"
        ),
    }

    redact_dir = tmp_path / "redact"
    redact_dir.mkdir()
    channel, client = _runtime(redact_dir)
    send = AsyncMock(wraps=channel.send)
    channel.send = send
    for event in (
        ProgressEvent(tool_hint=True, tool_events=[{
            "phase": "start",
            "call_id": "call-secret",
            "name": "call_api",
            "arguments": {"api_key": "secret-value", "query": "safe"},
        }]),
        ProgressEvent(tool_events=[{
            "phase": "error",
            "call_id": "call-secret",
            "name": "call_api",
            "error": "Authorization: Bearer plaintext-secret",
        }]),
        ProgressEvent(tool_events=[{
            "phase": "end",
            "call_id": "call-secret",
            "name": "call_api",
            "arguments": {"api_key": "secret-value"},
            "result": {"token": "result-secret", "status": "ok"},
        }]),
    ):
        msg = OutboundMessage(
            channel="linear",
            chat_id="session-1",
            content="",
            metadata=metadata,
            event=event,
        )
        await ChannelManager._send_once(channel, channel.prepare_tool_events(msg))
    assert send.await_count == 3
    assert all(call.args[0].content == "" for call in send.await_args_list)
    assert client.activities[0]["ephemeral"] is True
    assert client.activities[0]["content"]["action"] == "Call API"
    assert "secret-value" not in client.activities[0]["content"]["parameter"]
    assert client.activities[1]["ephemeral"] is False
    assert "plaintext-secret" not in client.activities[1]["content"]["result"]
    assert "result-secret" not in client.activities[2]["content"]["result"]

    for value in (
        "token=plain-secret",
        "client_secret=plain-secret",
        "cookie=session-secret",
        "credential: plain-secret",
        "OPENAI_API_KEY=plain-secret",
    ):
        result = linear_runtime._compact_result(value)  # pyright: ignore[reportPrivateUsage]
        assert "plain-secret" not in result, f"value={value}"
        assert "session-secret" not in result, f"value={value}"
        assert "[redacted]" in result, f"value={value}"

    reasoning_dir = tmp_path / "reasoning"
    reasoning_dir.mkdir()
    channel, client = _runtime(reasoning_dir)
    channel.config.show_reasoning = False
    await channel.send_reasoning_delta("session-1", "private thought", metadata)
    await channel.send_reasoning_end("session-1", metadata)
    assert client.activities == []


@pytest.mark.asyncio
async def test_compaction_context_restoration_and_activity_lifecycle(tmp_path: Path) -> None:
    phases: tuple[Literal["succeeded", "failed", "cancelled"], ...] = (
        "succeeded",
        "failed",
        "cancelled",
    )
    shared_state = LinearStateStore(tmp_path / "shared_linear.sqlite3")
    shared_state.save_installation(_installation())

    def _shared_runtime() -> tuple[LinearChannel, _FakeLinearClient]:
        channel = LinearChannel(_config(), MessageBus())
        fake = _FakeLinearClient()
        channel._state = shared_state  # pyright: ignore[reportPrivateUsage]
        channel._client = fake  # type: ignore[assignment]  # pyright: ignore[reportPrivateUsage]
        return channel, fake

    for phase in phases:
        for idle in (True, False):
            for notify in (False, True):
                channel, _ = _shared_runtime()
                payload = _agent_webhook()
                await channel._process_webhook("created", payload)  # pyright: ignore[reportPrivateUsage]
                inbound = await channel.bus.consume_inbound()
                followup = _agent_webhook(action="prompted")
                followup["agentActivity"]["body"] = "Continue"
                await channel._process_webhook("before", followup)  # pyright: ignore[reportPrivateUsage]
                assert (await channel.bus.consume_inbound()).content == "Continue"

                await channel.send(outbound_message_for_event(
                    channel="linear",
                    chat_id=inbound.chat_id,
                    metadata={} if idle else inbound.metadata,
                    event=ContextCompactionEvent(
                        compaction_id="compact", phase=phase, notify=notify,
                    ),
                ))
                for delivery, include_context in (("after", phase == "succeeded"), ("again", False)):
                    await channel._process_webhook(delivery, followup)  # pyright: ignore[reportPrivateUsage]
                    content = (await channel.bus.consume_inbound()).content
                    assert ("Current Linear issue:" in content) is include_context, (
                        f"phase={phase}, idle={idle}, notify={notify}, delivery={delivery}"
                    )
                    assert content.endswith("Continue")

    for phase in phases:
        for include_start in (True, False):
            channel, client = _shared_runtime()
            metadata: dict[str, Any] = {
                "linear": {"organization_id": "org-1", "agent_session_id": "session-1"},
            }
            if include_start:
                await channel.send(outbound_message_for_event(
                    channel="linear",
                    chat_id="session-1",
                    metadata=metadata,
                    event=ContextCompactionEvent(
                        compaction_id="compaction-1", phase="started", notify=True,
                    ),
                ))
                assert client.activities[0]["content"] == {
                    "type": "thought", "body": "Compressing context\u2026",
                }
                assert client.activities[0]["ephemeral"] is True

            outcome = outbound_message_for_event(
                channel="linear",
                chat_id="session-1",
                metadata=metadata,
                event=ContextCompactionEvent(
                    compaction_id="compaction-1", phase=phase, notify=True,
                ),
            )
            await channel.send(outcome)
            assert client.activities[-1]["content"] == {"type": "thought", "body": outcome.content}
            assert client.activities[-1]["ephemeral"] is False

            await channel.send(OutboundMessage(
                channel="linear", chat_id="session-1", content="Done", metadata=outcome.metadata,
            ))
            assert client.activities[-1]["content"] == {"type": "response", "body": "Done"}
            assert len({a["activity_id"] for a in client.activities}) == len(client.activities)

    idle_dir = tmp_path / "idle_completed"
    idle_dir.mkdir()
    channel, client = _runtime(idle_dir)
    await channel._process_webhook("delivery-1", _agent_webhook())  # pyright: ignore[reportPrivateUsage]
    inbound = await channel.bus.consume_inbound()
    factory = TurnDeliveryFactory(channel.bus)
    session_metadata: dict[str, Any] = {}
    factory.create(inbound, inbound.session_key).remember_session_route(session_metadata)
    await channel.send(OutboundMessage(
        channel="linear", chat_id=inbound.chat_id, content="Done", metadata=inbound.metadata,
    ))
    activity_count = len(client.activities)

    idle_events = factory.session_events(
        inbound.session_key, session_metadata, generation="generation",
    )
    for idle_phase in ("started", "succeeded"):
        await idle_events.emit(ContextCompactionEvent(compaction_id="idle-1", phase=idle_phase))
        await channel.send(await channel.bus.consume_outbound())

    assert len(client.activities) == activity_count
    assert client.activities[-1]["content"] == {"type": "response", "body": "Done"}


def test_oauth_revocation_lifecycle_and_boundaries(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    remove_dir = tmp_path / "remove"
    remove_dir.mkdir()
    channel, _ = _runtime(remove_dir)
    channel._process_lifecycle_event(  # pyright: ignore[reportPrivateUsage]
        {
            "type": "OAuthApp",
            "action": "revoked",
            "organizationId": "org-1",
            "createdAt": datetime.now(timezone.utc).isoformat(),
        }
    )
    assert channel._state.installation("org-1") is None  # pyright: ignore[reportPrivateUsage]

    delayed_dir = tmp_path / "delayed"
    delayed_dir.mkdir()
    channel, _ = _runtime(delayed_dir)
    state = channel._state  # pyright: ignore[reportPrivateUsage]
    state.delete_installation("org-1")
    revoked_at = datetime.now(timezone.utc).isoformat()
    state.enqueue_webhook("old-revocation", {
        "type": "OAuthApp", "action": "revoked", "organizationId": "org-1",
        "oauthClientId": "client-id", "createdAt": revoked_at,
        "webhookTimestamp": int(time.time() * 1000),
    })
    state.save_installation(replace(_installation(), access_token="new-access"))
    state.set_member_access("client-id", "org-1", "user-1", allowed=False)
    event = state.claim_webhooks()[0]
    channel._process_lifecycle_event(event.payload)  # pyright: ignore[reportPrivateUsage]
    current = state.installation("org-1")
    assert current is not None
    assert current.access_token == "new-access"
    assert state.member_access("client-id", "org-1", "user-1") is False

    for reauthorize in (False, True):
        case_dir = tmp_path / f"boundary_{reauthorize}"
        case_dir.mkdir()
        store = LinearStateStore(case_dir / "state.sqlite3")
        with monkeypatch.context() as mp:
            mp.setattr(time, "time", lambda: 1000.0)
            store.save_installation(_installation())
            store.set_member_access("client-id", "org-1", "user-1", allowed=False)
            mp.setattr(time, "time", lambda: 3000.0)
            store.save_installation(
                replace(_installation(), access_token="renewed"), reauthorize=reauthorize,
            )
            removed = store.delete_installation("org-1", oauth_client_id="client-id", revoked_at=2000)
        assert removed is not reauthorize, f"reauthorize={reauthorize}"
        assert (store.installation("org-1") is not None) is reauthorize
        assert store.member_access("client-id", "org-1", "user-1") is (False if reauthorize else None)

    other_dir = tmp_path / "other_app"
    other_dir.mkdir()
    store = LinearStateStore(other_dir / "state.sqlite3")
    store.save_installation(_installation())
    assert not store.delete_installation(
        "org-1", oauth_client_id="other-app", revoked_at=time.time() + 10,
    )
    assert store.installation("org-1") is not None

    for i, created_at in enumerate((None, "invalid", "2026-09-26T11:00:00")):
        case_dir = tmp_path / f"malformed_{i}"
        case_dir.mkdir()
        channel, _ = _runtime(case_dir)
        with pytest.raises(linear_runtime.LinearPayloadError, match="createdAt"):
            channel._process_lifecycle_event({  # pyright: ignore[reportPrivateUsage]
                "action": "revoked", "organizationId": "org-1", "createdAt": created_at,
            })
        assert channel._state.installation("org-1") is not None, (  # pyright: ignore[reportPrivateUsage]
            f"created_at={created_at!r}"
        )


@pytest.fixture
def connections(monkeypatch):
    connect = sqlite3.connect
    opened = []

    def track(*args, **kwargs):
        connection = connect(*args, **kwargs)
        opened.append(connection)
        return connection

    monkeypatch.setattr(sqlite3, "connect", track)
    yield opened
    for connection in opened:
        connection.close()


def _assert_closed(connections):
    assert connections
    for connection in connections:
        with pytest.raises(sqlite3.ProgrammingError, match="closed database"):
            connection.execute("SELECT 1")


def test_store_closes_connections_and_commits_public_operations(tmp_path, connections):
    store = LinearStateStore(tmp_path / "state.sqlite3")
    _assert_closed(connections)
    installation = LinearInstallation("org", "client", "app", "access", "refresh", 1000)
    store.save_installation(installation)
    assert store.has_installations("client")
    saved = store.installation("org")
    assert saved == installation
    assert store.list_installations("client") == [installation]
    assert store.refresh_installation(saved, replace(saved, access_token="rotated"))
    store.set_member_access("client", "org", "user", allowed=True)
    assert store.member_access("client", "org", "user") is True
    assert store.enqueue_webhook("delivery", {"type": "test"})
    assert not store.enqueue_webhook("delivery", {"type": "test"})
    assert len(store.claim_webhooks()) == 1
    store.recover_processing_webhooks()
    assert len(store.claim_webhooks()) == 1
    store.retry_webhook("delivery", "retry", attempts=0)
    store.complete_webhook("delivery")
    assert store.claim_webhooks() == []
    assert store.delete_installation("org")
    assert not store.delete_installation("org")
    assert not store.has_installations()
    _assert_closed(connections)


def test_store_rolls_back_and_closes_after_partial_write(tmp_path, connections):
    store = LinearStateStore(tmp_path / "state.sqlite3")
    assert store.enqueue_webhook("delivery", {"type": "original"})
    with store._connect() as connection:
        connection.execute("DELETE FROM webhook_receipts WHERE delivery_id = 'delivery'")

    with pytest.raises(sqlite3.IntegrityError):
        store.enqueue_webhook("delivery", {"type": "duplicate"})
    _assert_closed(connections)

    store.complete_webhook("delivery")
    assert store.enqueue_webhook("delivery", {"type": "retry"})
    assert store.claim_webhooks()[0].payload == {"type": "retry"}
    _assert_closed(connections)


def test_store_closes_connection_when_setup_fails(tmp_path, connections):
    path = tmp_path / "state.sqlite3"
    path.write_bytes(b"not a SQLite database")
    with pytest.raises(sqlite3.DatabaseError):
        LinearStateStore(path)
    _assert_closed(connections)


@pytest.mark.parametrize("logo", [None, "https://public.linear.app/workspace/logo", 42, {"url": "bad"}])
async def test_workspace_profile_normalizes_optional_logo(
    tmp_path: Path, logo: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    state = LinearStateStore(tmp_path / "state.sqlite3")
    state.save_installation(_installation())
    client = LinearClient(_config(), state)
    query = AsyncMock(return_value={"organization": {"id": "org-1", "logoUrl": logo}})
    monkeypatch.setattr(client, "_graphql_with_token", query)
    try:
        assert await client.workspace_profile("org-1") == {
            "organization_id": "org-1", "logo_url": logo if isinstance(logo, str) else None,
        }
        assert query.call_args.args[0] == "access"
        assert "logoUrl" in query.call_args.args[1]
    finally:
        await client.close()


async def test_workspace_profile_rejects_different_workspace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    state = LinearStateStore(tmp_path / "state.sqlite3")
    state.save_installation(_installation())
    client = LinearClient(_config(), state)
    monkeypatch.setattr(client, "_graphql_with_token", AsyncMock(return_value={"organization": {"id": "other"}}))
    try:
        with pytest.raises(LinearApiError, match="unexpected workspace"):
            await client.workspace_profile("org-1")
    finally:
        await client.close()


async def test_cosmetic_profile_does_not_rotate_expired_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    state = LinearStateStore(tmp_path / "state.sqlite3")
    expired = replace(_installation(), expires_at=0)
    state.save_installation(expired)
    client = LinearClient(_config(), state)
    token_request = AsyncMock()
    monkeypatch.setattr(client, "_token_request", token_request)
    try:
        with pytest.raises(LinearApiError, match="No current"):
            await client.workspace_profile("org-1")
        token_request.assert_not_awaited()
        assert state.installation("org-1") == expired
    finally:
        await client.close()


@pytest.mark.parametrize("scenario", ["connected", "other_app", "disconnected", "api_error"])
async def test_profile_operation_is_scoped_and_never_changes_access(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, scenario: str,
) -> None:
    state = LinearStateStore(tmp_path / "state.sqlite3")
    installation = replace(_installation(), oauth_client_id="other" if scenario == "other_app" else "client-id")
    if scenario != "disconnected":
        state.save_installation(installation)
    fake = AsyncMock()
    fake.workspace_profile.return_value = {"organization_id": "org-1", "logo_url": None}
    if scenario == "api_error":
        fake.workspace_profile.side_effect = LinearApiError("Unavailable")
    monkeypatch.setattr(linear_connect, "_load_linear_config", _config)
    monkeypatch.setattr(linear_connect, "LinearStateStore", lambda: state)
    monkeypatch.setattr(linear_connect, "LinearClient", lambda *_args: fake)
    store = linear_connect.LinearConnectStore()
    params = {"operation": ["workspace_profile"], "organization_id": ["org-1"]}
    if scenario == "connected":
        assert await store.handle("start", params) == {
            "session_id": "", "status": "workspace_profile", "organization_id": "org-1", "logo_url": None,
        }
    else:
        with pytest.raises(linear_connect.ChannelConnectError):
            await store.handle("start", params)
    if scenario in {"connected", "api_error"}:
        fake.close.assert_awaited_once()
    else:
        fake.workspace_profile.assert_not_awaited()
    assert state.installation("org-1") == (None if scenario == "disconnected" else installation)
    assert state.member_access("client-id", "org-1", "user-1") is None


async def test_profile_requires_explicit_workspace() -> None:
    with pytest.raises(linear_connect.ChannelConnectError, match="missing Linear workspace"):
        await linear_connect.LinearConnectStore().handle("start", {"operation": ["workspace_profile"]})


@pytest.mark.parametrize("allowed", [False, True])
@pytest.mark.parametrize("replacement", [
    "removed", "reauthorized", "same_tokens", "reconnected", "other_app", "refreshed",
])
async def test_delayed_member_choice_is_scoped_to_its_authorization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, replacement: str, allowed: bool,
) -> None:
    state = LinearStateStore(tmp_path / "linear.sqlite3")
    monkeypatch.setattr(time, "time", lambda: 1000.0)
    state.save_installation(_installation())
    original = state.installation("org-1")
    assert original is not None
    entered, release = asyncio.Event(), asyncio.Event()

    async def handler(request: httpx.Request) -> httpx.Response:
        if "NanobotMemberTeams" in json.loads(request.content)["query"]:
            return httpx.Response(200, json={"data": {"teams": {
                "nodes": [{"id": "team-1", "name": "Team"}],
                "pageInfo": {"hasNextPage": False, "endCursor": None},
            }}})
        entered.set()
        await release.wait()
        return httpx.Response(200, json={"data": {"team": {"members": {
            "nodes": [{"id": "user-1", "name": "Member", "active": True, "app": False}],
            "pageInfo": {"hasNextPage": False, "endCursor": None},
        }}}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        monkeypatch.setattr(linear_connect, "_load_linear_config", _config)
        monkeypatch.setattr(linear_connect, "LinearStateStore", lambda: LinearStateStore(state.path))
        monkeypatch.setattr(linear_connect, "LinearClient", lambda config, store: LinearClient(config, store, http))
        pending = asyncio.create_task(linear_connect.LinearConnectStore().handle("start", {
            "operation": ["member_access"], "organization_id": ["org-1"],
            "user_id": ["user-1"], "allowed": [str(allowed).lower()],
        }))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            monkeypatch.setattr(time, "time", lambda: 2000.0)
            if replacement in {"removed", "reconnected"}:
                assert state.delete_installation("org-1")
            if replacement == "refreshed":
                assert state.refresh_installation(original, replace(
                    original, access_token="rotated", refresh_token="rotated-refresh",
                ))
            elif replacement != "removed":
                state.save_installation(replace(
                    original,
                    oauth_client_id="other-client" if replacement == "other_app" else "client-id",
                    access_token=original.access_token if replacement == "same_tokens" else "new-grant",
                    refresh_token=original.refresh_token if replacement == "same_tokens" else "new-refresh",
                ), reauthorize=True)
            expected = state.installation("org-1")
            if expected is not None:
                assert (expected.authorized_at == original.authorized_at) is (replacement == "refreshed")
                state.set_member_access(expected.oauth_client_id, "org-1", "user-1", allowed=not allowed)
            release.set()
            if replacement == "refreshed":
                assert (await pending)["status"] == "member_access_saved"
                assert state.member_access("client-id", "org-1", "user-1") is allowed
            else:
                with pytest.raises(linear_connect.ChannelConnectError) as error:
                    await pending
                assert error.value.status == 409
                if expected is not None:
                    assert state.member_access(expected.oauth_client_id, "org-1", "user-1") is (not allowed)
                else:
                    assert state.member_access("client-id", "org-1", "user-1") is None
            assert state.installation("org-1") == expected
        finally:
            release.set()
            await asyncio.gather(pending, return_exceptions=True)


@pytest.mark.parametrize("replacement", ["removed", "reauthorized", "same_tokens", "other_app"])
async def test_member_read_cannot_restore_or_overwrite_a_changed_installation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, replacement: str,
) -> None:
    state = LinearStateStore(tmp_path / "linear.sqlite3")
    original = replace(_installation(), expires_at=0)
    state.save_installation(original)
    state.set_member_access("client-id", "org-1", "user-1", allowed=False)
    state.save_installation(replace(_installation(), organization_id="org-2"))
    entered, release = asyncio.Event(), asyncio.Event()
    requests: list[str] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request.url.path)
        if request.url.path == "/oauth/token":
            entered.set()
            await release.wait()
            return httpx.Response(200, json={
                "access_token": "late-access", "refresh_token": "late-refresh",
                "expires_in": 86400,
                "scope": "read write app:mentionable app:assignable",
            })
        if request.url.path == "/oauth/revoke":
            return httpx.Response(200)
        return httpx.Response(200, json={"data": {"teams": {
            "nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": None},
        }}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        monkeypatch.setattr(linear_connect, "_load_linear_config", _config)
        monkeypatch.setattr(linear_connect, "LinearStateStore", lambda: LinearStateStore(state.path))
        monkeypatch.setattr(linear_connect, "LinearClient", lambda config, store: LinearClient(config, store, http))
        api = linear_connect.LinearConnectStore()
        pending = asyncio.create_task(api.handle("start", {
            "operation": ["members"], "organization_id": ["org-1"],
        }))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            result = await api.handle("start", {
                "operation": ["disconnect"], "organization_id": ["org-1"],
            })
            assert [item["organization_id"] for item in result["installations"]] == ["org-2"]
            revoked_at = datetime.now(timezone.utc).isoformat()
            if replacement != "removed":
                state.save_installation(replace(
                    original,
                    access_token=original.access_token if replacement == "same_tokens" else "new-grant",
                    refresh_token=original.refresh_token if replacement == "same_tokens" else "new-refresh",
                    oauth_client_id="other-client" if replacement == "other_app" else "client-id",
                ), reauthorize=True)
                state.set_member_access(
                    "other-client" if replacement == "other_app" else "client-id",
                    "org-1", "user-1", allowed=False,
                )
            expected = state.installation("org-1")
            release.set()
            with pytest.raises(linear_connect.ChannelConnectError, match="authorization changed"):
                await pending
            assert "/graphql" not in requests
            assert LinearStateStore(state.path).installation("org-1") == expected
            assert state.installation("org-2") is not None
            if expected is None:
                assert state.member_access("client-id", "org-1", "user-1") is None
            else:
                assert state.member_access(expected.oauth_client_id, "org-1", "user-1") is False
            channel, _ = _runtime(tmp_path / "runtime")
            channel._state = state  # pyright: ignore[reportPrivateUsage]
            channel._process_lifecycle_event({  # pyright: ignore[reportPrivateUsage]
                "action": "revoked", "organizationId": "org-1", "createdAt": revoked_at,
            })
            assert state.installation("org-1") == expected
        finally:
            release.set()
            await asyncio.gather(pending, return_exceptions=True)


async def test_late_refresh_cannot_overwrite_another_clients_rotation(tmp_path: Path) -> None:
    state = LinearStateStore(tmp_path / "linear.sqlite3")
    state.save_installation(replace(_installation(), expires_at=0))
    state.set_member_access("client-id", "org-1", "user-1", allowed=False)
    entered, release = asyncio.Event(), asyncio.Event()
    count = 0
    tokens_used: list[str] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal count
        if request.url.path == "/oauth/token":
            count += 1
            number = count
            if number == 1:
                entered.set()
                await release.wait()
            return httpx.Response(200, json={
                "access_token": f"access-{number}", "refresh_token": f"refresh-{number}",
                "expires_in": 86400,
                "scope": "read write app:mentionable app:assignable",
            })
        tokens_used.append(request.headers["Authorization"])
        return httpx.Response(200, json={"data": {"viewer": {"id": "app-user-1"}}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        first = LinearClient(_config(), LinearStateStore(state.path), http)
        second = LinearClient(_config(), LinearStateStore(state.path), http)
        pending = asyncio.create_task(first.graphql("org-1", "query Test { viewer { id } }", {}))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            await second.graphql("org-1", "query Test { viewer { id } }", {})
            winner = state.installation("org-1")
            release.set()
            with pytest.raises(LinearApiError, match="authorization changed") as error:
                await pending
            assert error.value.retryable
            assert state.installation("org-1") == winner
            assert state.member_access("client-id", "org-1", "user-1") is False
            await first.graphql("org-1", "query Test { viewer { id } }", {})
            assert count == 2
            assert tokens_used == ["Bearer access-2", "Bearer access-2"]
        finally:
            release.set()
            await asyncio.gather(pending, return_exceptions=True)


async def test_normal_refresh_preserves_authorization_and_member_choices(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    state = LinearStateStore(tmp_path / "linear.sqlite3")
    monkeypatch.setattr(time, "time", lambda: 1000.0)
    state.save_installation(replace(_installation(), expires_at=0))
    state.set_member_access("client-id", "org-1", "user-1", allowed=False)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/oauth/token":
            return httpx.Response(200, json={
                "access_token": "rotated", "refresh_token": "rotated-refresh",
                "expires_in": 86400,
                "scope": "read write app:mentionable app:assignable",
            })
        assert request.headers["Authorization"] == "Bearer rotated"
        return httpx.Response(200, json={"data": {"viewer": {"id": "app-user-1"}}})

    monkeypatch.setattr(time, "time", lambda: 2000.0)
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        await LinearClient(_config(), state, http).graphql("org-1", "query Test { viewer { id } }", {})
    reopened = LinearStateStore(state.path)
    rotated = reopened.installation("org-1")
    assert rotated is not None and rotated.access_token == "rotated"
    assert rotated.authorized_at == 1000.0
    assert reopened.member_access("client-id", "org-1", "user-1") is False
    assert reopened.delete_installation("org-1", revoked_at=1500.0)


async def test_forced_refresh_does_not_use_a_different_apps_credentials(tmp_path: Path) -> None:
    state = LinearStateStore(tmp_path / "linear.sqlite3")
    state.save_installation(_installation())
    requests = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal requests
        requests += 1
        state.save_installation(replace(_installation(), oauth_client_id="other-app"))
        return httpx.Response(401)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        with pytest.raises(LinearApiError, match="authorization changed"):
            await LinearClient(_config(), state, http).graphql("org-1", "query Test { viewer { id } }", {})
    assert requests == 1


@pytest.mark.parametrize("replacement", ["reauthorized", "same_tokens", "other_app"])
async def test_delayed_disconnect_keeps_a_new_authorization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, replacement: str,
) -> None:
    state = LinearStateStore(tmp_path / "linear.sqlite3")
    original = _installation()
    state.save_installation(original)
    entered, release = asyncio.Event(), asyncio.Event()

    async def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/oauth/revoke"
        entered.set()
        await release.wait()
        return httpx.Response(200)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        monkeypatch.setattr(linear_connect, "_load_linear_config", _config)
        monkeypatch.setattr(linear_connect, "LinearStateStore", lambda: LinearStateStore(state.path))
        monkeypatch.setattr(linear_connect, "LinearClient", lambda config, store: LinearClient(config, store, http))
        pending = asyncio.create_task(linear_connect.LinearConnectStore().handle("start", {
            "operation": ["disconnect"], "organization_id": ["org-1"],
        }))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            client_id = "other-client" if replacement == "other_app" else "client-id"
            state.save_installation(replace(
                original, oauth_client_id=client_id,
                access_token=original.access_token if replacement == "same_tokens" else "new-grant",
                refresh_token=original.refresh_token if replacement == "same_tokens" else "new-refresh",
            ), reauthorize=True)
            state.set_member_access(client_id, "org-1", "user-1", allowed=False)
            expected = state.installation("org-1")
            release.set()
            with pytest.raises(linear_connect.ChannelConnectError, match="authorization changed") as error:
                await pending
            assert error.value.status == 409
            assert state.installation("org-1") == expected
            assert state.member_access(client_id, "org-1", "user-1") is False
        finally:
            release.set()
            await asyncio.gather(pending, return_exceptions=True)
