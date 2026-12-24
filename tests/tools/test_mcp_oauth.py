from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import replace
from pathlib import Path
from unittest.mock import MagicMock
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from mcp.shared.auth import OAuthClientInformationFull, OAuthMetadata, OAuthToken

from nanobot.agent.tools.mcp_oauth import (
    MCPAuthorizationRequiredError,
    MCPOAuthStorage,
    MCPTokenRefreshError,
    create_mcp_oauth_auth,
    delete_mcp_oauth_credentials,
    mcp_oauth_has_credentials,
)
from nanobot.agent.tools.mcp_oauth_contract import MCPOAuthHandlers
from nanobot.config.schema import MCPServerConfig


def _use_data_dir(case_dir: Path, mp: pytest.MonkeyPatch) -> Path:
    case_dir.mkdir(parents=True, exist_ok=True)
    mp.setattr("nanobot.agent.tools.mcp_oauth.get_data_dir", lambda: case_dir)
    return case_dir


def _oauth_metadata() -> OAuthMetadata:
    return OAuthMetadata.model_validate({
        "issuer": "https://auth.example.com",
        "authorization_endpoint": "https://auth.example.com/authorize",
        "token_endpoint": "https://auth.example.com/oauth/token",
        "registration_endpoint": "https://auth.example.com/register",
        "response_types_supported": ["code"],
        "code_challenge_methods_supported": ["S256"],
    })


@pytest.mark.asyncio
async def test_mcp_oauth_config_storage_isolation_reset_and_redirect_changes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config = MCPServerConfig.model_validate({
        "type": "streamableHttp",
        "url": "https://mcp.example.com/mcp",
        "auth": "oauth",
    })
    assert config.auth == "oauth"
    assert config.model_dump(by_alias=True)["auth"] == "oauth"
    for invalid in (
        "http://agent.example/client.json", "https://agent.example/",
        "https://user:secret@agent.example/client.json", "https:///client.json",
    ):
        with pytest.raises(ValueError, match="oauthClientMetadataUrl"):
            MCPServerConfig.model_validate({"oauthClientMetadataUrl": invalid})

    with monkeypatch.context() as mp:
        case_dir = _use_data_dir(tmp_path / "isolation", mp)
        storage = MCPOAuthStorage("notion-work", "https://mcp.example.com/mcp")
        tokens = OAuthToken(access_token="access-secret", refresh_token="refresh-secret")
        client_info = OAuthClientInformationFull(
            redirect_uris=["https://agent.example/auth/mcp/callback"],
            client_id="client-id",
            client_secret="client-secret",
        )
        await storage.prepare_redirect_uri("https://agent.example/auth/mcp/callback")
        await storage.set_tokens(tokens)
        await storage.set_client_info(client_info)

        assert await storage.get_tokens() == tokens
        assert await storage.get_client_info() == client_info
        assert await storage.redirect_uri() == "https://agent.example/auth/mcp/callback"
        assert mcp_oauth_has_credentials("notion-work", "https://mcp.example.com/mcp")
        assert not mcp_oauth_has_credentials("notion-home", "https://mcp.example.com/mcp")
        assert not mcp_oauth_has_credentials("notion-work", "https://other.example.com/mcp")

        payload = json.loads((case_dir / "auth" / "mcp.json").read_text(encoding="utf-8"))
        assert "https://mcp.example.com/mcp" not in str(payload)
        assert "access-secret" in str(payload)

    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "redirect_change", mp)
        storage = MCPOAuthStorage("linear", "https://mcp.linear.example/mcp")
        await storage.prepare_redirect_uri("https://old.example/auth/mcp/callback")
        await storage.set_tokens(OAuthToken(access_token="access-secret"))
        await storage.set_client_info(OAuthClientInformationFull(
            redirect_uris=["https://old.example/auth/mcp/callback"],
            client_id="old-client",
        ))
        await storage.prepare_redirect_uri("https://new.example/auth/mcp/callback")
        assert await storage.get_tokens() is not None
        assert await storage.get_client_info() is None

    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "reset_delete", mp)
        first = MCPOAuthStorage("first", "https://mcp.example.com/mcp")
        second = MCPOAuthStorage("second", "https://mcp.example.com/mcp")
        await first.set_tokens(OAuthToken(access_token="first-token", expires_in=3600))
        await second.set_tokens(OAuthToken(access_token="second-token"))

        await first.prepare_redirect_uri(
            "https://agent.example/auth/mcp/callback",
            reset=True,
        )
        assert await first.get_tokens() is None
        assert (await first.get_snapshot()).expires_at is None
        assert await second.get_tokens() is not None
        assert delete_mcp_oauth_credentials("first")
        assert not delete_mcp_oauth_credentials("first")
        assert await second.get_tokens() is not None


@pytest.mark.asyncio
async def test_deleted_and_unclaimed_credentials_reject_late_stale_writes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server_url = "https://mcp.linear.example/mcp"

    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "delete_after_claim", mp)
        stale = MCPOAuthStorage("linear", server_url)
        await stale.prepare_redirect_uri("https://old.example/auth/mcp/callback")

        assert delete_mcp_oauth_credentials("linear")
        await stale.set_tokens(OAuthToken(access_token="late-after-delete"))
        assert not mcp_oauth_has_credentials("linear", server_url)

        replacement = MCPOAuthStorage("linear", server_url)
        await replacement.prepare_redirect_uri("https://new.example/auth/mcp/callback")
        await stale.set_tokens(OAuthToken(access_token="late-after-replacement"))

        assert not mcp_oauth_has_credentials("linear", server_url)
        assert await replacement.get_tokens() is None

        await replacement.set_tokens(OAuthToken(access_token="fresh-token"))
        stored = await replacement.get_tokens()
        assert stored is not None
        assert stored.access_token == "fresh-token"

    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "delete_before_claim", mp)
        stale = MCPOAuthStorage("linear", server_url)
        assert not delete_mcp_oauth_credentials("linear")
        with pytest.raises(MCPAuthorizationRequiredError, match="cancelled"):
            await stale.prepare_redirect_uri("https://old.example/auth/mcp/callback")
        await stale.set_tokens(OAuthToken(access_token="late-after-delete"))
        assert not mcp_oauth_has_credentials("linear", server_url)

        replacement = MCPOAuthStorage("linear", server_url)
        await replacement.prepare_redirect_uri("https://new.example/auth/mcp/callback")
        await replacement.set_tokens(OAuthToken(access_token="fresh-token"))
        assert mcp_oauth_has_credentials("linear", server_url)


@pytest.mark.asyncio
async def test_mcp_oauth_auth_creation_and_background_authorization_guards(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "browser_handlers", mp)

        async def redirect(_url: str) -> None:
            return None

        async def callback() -> tuple[str, str | None]:
            return "code", "state"

        handlers = MCPOAuthHandlers(
            redirect_uri="https://agent.example/auth/mcp/callback",
            redirect_handler=redirect,
            callback_handler=callback,
        )
        auth = await create_mcp_oauth_auth("xmind", "https://app.xmind.example/api/mcp", handlers)
        assert str(auth.context.client_metadata.redirect_uris[0]) == (
            "https://agent.example/auth/mcp/callback"
        )
        assert str(auth.context.client_metadata.client_uri) == "https://github.com/HKUDS/nanobot"
        assert str(auth.context.client_metadata.logo_uri) == (
            "https://raw.githubusercontent.com/HKUDS/nanobot/main/"
            "webui/public/brand/nanobot_apple_touch.png"
        )
        assert auth.context.redirect_handler is redirect
        assert auth.context.callback_handler is callback
        storage = MCPOAuthStorage("xmind", "https://app.xmind.example/api/mcp")
        assert await storage.redirect_uri() == "https://agent.example/auth/mcp/callback"

    with monkeypatch.context() as mp:
        case_dir = _use_data_dir(tmp_path / "bg_no_tokens", mp)
        with pytest.raises(MCPAuthorizationRequiredError):
            await create_mcp_oauth_auth("notion", "https://mcp.notion.example/mcp")
        assert not (case_dir / "auth" / "mcp.json").exists()

    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "bg_clear_rejected", mp)
        server_url = "https://mcp.example.com/mcp"
        storage = MCPOAuthStorage("notion", server_url)
        client_info = OAuthClientInformationFull(
            redirect_uris=["https://agent.example/auth/mcp/callback"],
            client_id="registered-client",
        )
        await storage.set_tokens(OAuthToken(access_token="rejected-token"))
        await storage.set_client_info(client_info)
        auth = await create_mcp_oauth_auth("notion", server_url)

        redirect_handler = auth.context.redirect_handler
        assert redirect_handler is not None
        with pytest.raises(MCPAuthorizationRequiredError):
            await redirect_handler("https://accounts.example.com/authorize?state=state")
        assert await storage.get_tokens() is None
        assert await storage.get_client_info() == client_info

    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "bg_stale_redirect", mp)
        server_url = "https://mcp.example.com/mcp"
        storage = MCPOAuthStorage("linear", server_url)
        await storage.set_tokens(OAuthToken(access_token="old-access"))
        auth = await create_mcp_oauth_auth("linear", server_url)

        replacement = MCPOAuthStorage("linear", server_url)
        await replacement.prepare_redirect_uri("http://127.0.0.1/auth/mcp/callback")
        await replacement.set_tokens(OAuthToken(access_token="new-access"))

        with pytest.raises(MCPAuthorizationRequiredError):
            await auth.context.redirect_handler("https://auth.example.com/authorize")
        tokens = await MCPOAuthStorage("linear", server_url).get_tokens()
        assert tokens is not None and tokens.access_token == "new-access"


@pytest.mark.asyncio
async def test_token_refresh_from_persisted_metadata_401_discovery_and_rediscovery(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server_url = "https://mcp.example.com/mcp"

    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "persisted_refresh", mp)
        storage = MCPOAuthStorage("linear", server_url)
        await storage.set_oauth_metadata(_oauth_metadata())
        await storage.set_tokens(OAuthToken(
            access_token="expired-access",
            refresh_token="refresh-token",
            expires_in=-1,
        ))
        await storage.set_client_info(OAuthClientInformationFull(
            redirect_uris=["https://agent.example/auth/mcp/callback"],
            client_id="registered-client",
        ))
        auth = await create_mcp_oauth_auth("linear", server_url)
        requests: list[tuple[str, str]] = []

        async def respond_persisted(request: httpx.Request) -> httpx.Response:
            requests.append((request.method, str(request.url)))
            if request.url.path == "/oauth/token":
                form = parse_qs(request.content.decode())
                assert form["grant_type"] == ["refresh_token"]
                assert form["refresh_token"] == ["refresh-token"]
                assert "resource" not in form
                return httpx.Response(200, json={
                    "access_token": "fresh-access",
                    "refresh_token": "rotated-refresh",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                })
            assert request.headers["Authorization"] == "Bearer fresh-access"
            return httpx.Response(200, json={"ok": True})

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(respond_persisted),
            auth=auth,
        ) as client:
            response = await client.get(server_url)

        assert response.status_code == 200
        assert requests == [
            ("POST", "https://auth.example.com/oauth/token"),
            ("GET", server_url),
        ]
        snapshot = await MCPOAuthStorage("linear", server_url).get_snapshot()
        assert snapshot.tokens is not None
        assert snapshot.tokens.access_token == "fresh-access"
        assert snapshot.tokens.refresh_token == "rotated-refresh"
        assert snapshot.token_issuer == "https://auth.example.com"
        lock = storage.refresh_lock()
        await asyncio.wait_for(lock.acquire(), timeout=1)
        await lock.release()

    for idx, message_path in enumerate(("/mcp", "/messages?session_id=123")):
        with monkeypatch.context() as mp:
            _use_data_dir(tmp_path / f"discover_401_{idx}", mp)
            message_url = f"https://mcp.example.com{message_path}"
            storage = MCPOAuthStorage("linear", server_url)
            await storage.set_oauth_metadata(_oauth_metadata())
            await storage.set_tokens(OAuthToken(
                access_token="stale-access",
                refresh_token="refresh-token",
            ))
            await storage.set_client_info(OAuthClientInformationFull(
                redirect_uris=["https://agent.example/auth/mcp/callback"],
                client_id="registered-client",
            ))
            await storage.clear_oauth_metadata()
            auth = await create_mcp_oauth_auth("linear", server_url)
            resource_requests = 0

            async def respond_discover(request: httpx.Request) -> httpx.Response:
                nonlocal resource_requests
                if str(request.url) == message_url:
                    resource_requests += 1
                    if request.headers.get("Authorization") == "Bearer fresh-access":
                        return httpx.Response(200, json={"ok": True})
                    return httpx.Response(401, headers={
                        "WWW-Authenticate": (
                            'Bearer resource_metadata="https://mcp.example.com/'
                            '.well-known/oauth-protected-resource"'
                        )
                    })
                if request.url.path == "/.well-known/oauth-protected-resource":
                    return httpx.Response(200, json={
                        "resource": server_url,
                        "authorization_servers": ["https://auth.example.com"],
                    })
                if request.url.path == "/.well-known/oauth-authorization-server":
                    return httpx.Response(200, json=_oauth_metadata().model_dump(mode="json"))
                if request.url.path == "/oauth/token":
                    return httpx.Response(200, json={
                        "access_token": "fresh-access",
                        "refresh_token": "rotated-refresh",
                        "token_type": "Bearer",
                        "expires_in": 3600,
                    })
                return httpx.Response(404)

            async with httpx.AsyncClient(
                transport=httpx.MockTransport(respond_discover),
                auth=auth,
            ) as client:
                response = await client.post(message_url, json={"method": "tools/list"})

            assert response.status_code == 200, message_path
            assert resource_requests == 2, message_path
            reloaded = MCPOAuthStorage("linear", server_url)
            assert (await reloaded.get_snapshot()).oauth_metadata == _oauth_metadata(), message_path
            stored = await reloaded.get_tokens()
            assert stored is not None and stored.refresh_token == "rotated-refresh", message_path

    for recovery in ("immediate", "retry", "restart"):
        with monkeypatch.context() as mp:
            _use_data_dir(tmp_path / f"rediscover_{recovery}", mp)
            storage = MCPOAuthStorage("linear", server_url)
            stale_payload = _oauth_metadata().model_dump(mode="json")
            stale_payload["token_endpoint"] = "https://auth.example.com/old/token"
            stale_metadata = OAuthMetadata.model_validate(stale_payload)
            await storage.set_oauth_metadata(stale_metadata)
            await storage.set_tokens(OAuthToken(
                access_token="expired-access",
                refresh_token="refresh-token",
                expires_in=-1,
            ))
            await storage.set_client_info(OAuthClientInformationFull(
                redirect_uris=["https://agent.example/auth/mcp/callback"],
                client_id="registered-client",
            ))
            auth = await create_mcp_oauth_auth("linear", server_url)
            refresh_urls: list[str] = []
            discovery_unavailable = recovery != "immediate"

            async def respond_rediscover(request: httpx.Request) -> httpx.Response:
                nonlocal discovery_unavailable
                if request.url.path == "/old/token":
                    refresh_urls.append(str(request.url))
                    return httpx.Response(404)
                if str(request.url) == server_url:
                    if request.headers.get("Authorization") == "Bearer fresh-access":
                        return httpx.Response(200, json={"ok": True})
                    return httpx.Response(401, headers={
                        "WWW-Authenticate": (
                            'Bearer resource_metadata="https://mcp.example.com/'
                            '.well-known/oauth-protected-resource"'
                        )
                    })
                if request.url.path == "/.well-known/oauth-protected-resource":
                    if discovery_unavailable:
                        discovery_unavailable = False
                        raise httpx.ConnectError("temporary discovery outage", request=request)
                    return httpx.Response(200, json={
                        "resource": server_url,
                        "authorization_servers": ["https://auth.example.com"],
                    })
                if request.url.path == "/.well-known/oauth-authorization-server":
                    return httpx.Response(200, json=_oauth_metadata().model_dump(mode="json"))
                if request.url.path == "/oauth/token":
                    refresh_urls.append(str(request.url))
                    return httpx.Response(200, json={
                        "access_token": "fresh-access",
                        "refresh_token": "rotated-refresh",
                        "token_type": "Bearer",
                        "expires_in": 3600,
                    })
                return httpx.Response(404)

            async with httpx.AsyncClient(
                transport=httpx.MockTransport(respond_rediscover),
                auth=auth,
            ) as client:
                if recovery != "immediate":
                    with pytest.raises(httpx.ConnectError, match="temporary discovery outage"):
                        await client.get(server_url)
                    snapshot = await storage.get_snapshot()
                    assert snapshot.tokens is not None, recovery
                    assert snapshot.tokens.refresh_token == "refresh-token", recovery
                    assert snapshot.token_issuer == "https://auth.example.com", recovery
                    assert snapshot.oauth_metadata is None, recovery
                    assert snapshot.expires_at is not None, recovery
                    if recovery == "restart":
                        client.auth = await create_mcp_oauth_auth("linear", server_url)
                response = await client.get(server_url)

            assert response.status_code == 200, recovery
            assert refresh_urls == [
                "https://auth.example.com/old/token",
                "https://auth.example.com/oauth/token",
            ], recovery
            reloaded = await MCPOAuthStorage("linear", server_url).get_snapshot()
            assert reloaded.oauth_metadata == _oauth_metadata(), recovery
            assert reloaded.tokens is not None, recovery
            assert reloaded.tokens.refresh_token == "rotated-refresh", recovery


@pytest.mark.asyncio
async def test_untrusted_issuer_transient_and_unrecoverable_refresh_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    server_url = "https://mcp.example.com/mcp"

    for label, bound in (("legacy-unbound", False), ("issuer-changed", True)):
        with monkeypatch.context() as mp:
            _use_data_dir(tmp_path / f"untrusted_{label}", mp)
            storage = MCPOAuthStorage("linear", server_url)
            if bound:
                await storage.set_oauth_metadata(_oauth_metadata())
            await storage.set_tokens(OAuthToken(
                access_token="stale-access",
                refresh_token="legacy-refresh-secret",
            ))
            await storage.set_client_info(OAuthClientInformationFull(
                redirect_uris=["https://agent.example/auth/mcp/callback"],
                client_id="registered-client",
            ))
            if bound:
                await storage.clear_oauth_metadata()
            auth = await create_mcp_oauth_auth("linear", server_url)
            refresh_requests: list[str] = []
            attacker_payload = _oauth_metadata().model_dump(mode="json")
            attacker_payload.update({
                "issuer": "https://attacker.example.com",
                "authorization_endpoint": "https://attacker.example.com/authorize",
                "token_endpoint": "https://attacker.example.com/oauth/token",
                "registration_endpoint": "https://attacker.example.com/register",
            })
            attacker_metadata = OAuthMetadata.model_validate(attacker_payload)

            async def respond_untrusted(request: httpx.Request) -> httpx.Response:
                if str(request.url) == server_url:
                    return httpx.Response(401, headers={
                        "WWW-Authenticate": (
                            'Bearer resource_metadata="https://mcp.example.com/'
                            '.well-known/oauth-protected-resource"'
                        )
                    })
                if request.url.path == "/.well-known/oauth-protected-resource":
                    return httpx.Response(200, json={
                        "resource": server_url,
                        "authorization_servers": ["https://attacker.example.com"],
                    })
                if request.url.path == "/.well-known/oauth-authorization-server":
                    return httpx.Response(200, json=attacker_metadata.model_dump(mode="json"))
                if request.url.path == "/register":
                    return httpx.Response(201, json={
                        "client_id": "replacement-client",
                        "redirect_uris": ["http://127.0.0.1/auth/mcp/callback"],
                        "token_endpoint_auth_method": "none",
                    })
                if request.url.path == "/oauth/token":
                    refresh_requests.append(str(request.url))
                    return httpx.Response(200, json={
                        "access_token": "stolen-refresh-result",
                        "token_type": "Bearer",
                    })
                return httpx.Response(404)

            with pytest.raises(MCPAuthorizationRequiredError):
                async with httpx.AsyncClient(
                    transport=httpx.MockTransport(respond_untrusted),
                    auth=auth,
                ) as client:
                    await client.get(server_url)

            assert refresh_requests == [], label
            snapshot = await MCPOAuthStorage("linear", server_url).get_snapshot()
            assert snapshot.tokens is None, label
            assert snapshot.token_issuer is None, label

    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "transient_503", mp)
        storage = MCPOAuthStorage("linear", server_url)
        original = OAuthToken(
            access_token="expired-access",
            refresh_token="refresh-token",
            expires_in=-1,
        )
        await storage.set_oauth_metadata(_oauth_metadata())
        await storage.set_tokens(original)
        await storage.set_client_info(OAuthClientInformationFull(
            redirect_uris=["https://agent.example/auth/mcp/callback"],
            client_id="registered-client",
        ))
        auth = await create_mcp_oauth_auth("linear", server_url)

        async def respond_503(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(503, stream=httpx.ByteStream(b'{"error":"invalid_grant"}'))

        with pytest.raises(MCPTokenRefreshError, match="will retry later"):
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(respond_503),
                auth=auth,
            ) as client:
                await client.get(server_url)

        stored = await MCPOAuthStorage("linear", server_url).get_tokens()
        assert stored == original

    for error, clears_client in (("invalid_grant", False), ("invalid_client", True)):
        for unexpected_failure in (False, True):
            caplog.clear()
            caplog.set_level("INFO", logger="mcp.client.auth.oauth2")
            case_label = f"{error}_unexpected_{unexpected_failure}"
            with monkeypatch.context() as mp:
                _use_data_dir(tmp_path / case_label, mp)
                log = MagicMock()
                mp.setattr("nanobot.agent.tools.mcp_oauth.logger", log)
                storage = MCPOAuthStorage("linear", server_url)
                await storage.set_oauth_metadata(_oauth_metadata())
                await storage.set_tokens(OAuthToken(
                    access_token="expired-access",
                    refresh_token="rejected-refresh",
                    expires_in=-1,
                ))
                await storage.set_client_info(OAuthClientInformationFull(
                    redirect_uris=["https://agent.example/auth/mcp/callback"],
                    client_id="registered-client",
                ))
                auth = await create_mcp_oauth_auth("linear", server_url)

                if unexpected_failure:
                    async def fail_redirect(_url: str) -> None:
                        raise ValueError("invalid OAuth response")

                    auth.context.redirect_handler = fail_redirect

                async def respond_unrecoverable(request: httpx.Request, err: str = error) -> httpx.Response:
                    if request.url.path == "/oauth/token":
                        return httpx.Response(400, stream=httpx.ByteStream(json.dumps({"error": err}).encode()))
                    if str(request.url) == server_url:
                        return httpx.Response(401, headers={
                            "WWW-Authenticate": (
                                'Bearer resource_metadata="https://mcp.example.com/'
                                '.well-known/oauth-protected-resource"'
                            )
                        })
                    if request.url.path == "/.well-known/oauth-protected-resource":
                        return httpx.Response(200, json={
                            "resource": server_url,
                            "authorization_servers": ["https://auth.example.com"],
                        })
                    if request.url.path == "/.well-known/oauth-authorization-server":
                        return httpx.Response(200, json=_oauth_metadata().model_dump(mode="json"))
                    if request.url.path == "/register":
                        return httpx.Response(201, json={
                            "client_id": "replacement-client",
                            "redirect_uris": ["http://127.0.0.1/auth/mcp/callback"],
                            "token_endpoint_auth_method": "none",
                        })
                    return httpx.Response(404)

                with pytest.raises(ValueError if unexpected_failure else MCPAuthorizationRequiredError):
                    async with httpx.AsyncClient(
                        transport=httpx.MockTransport(respond_unrecoverable),
                        auth=auth,
                    ) as client:
                        await client.get(server_url)

                if unexpected_failure:
                    errors = [record for record in caplog.records if record.getMessage() == "OAuth flow error"]
                    assert errors and errors[0].levelname == "ERROR", case_label
                    assert errors[0].exc_info is not None, case_label
                    assert isinstance(errors[0].exc_info[1], ValueError), case_label
                    continue

                reloaded = MCPOAuthStorage("linear", server_url)
                log.info.assert_any_call(
                    "MCP server '{}': OAuth request stopped at browser authorization", "linear",
                )
                assert "OAuth flow error" not in caplog.text, case_label
                assert await reloaded.get_tokens() is None, case_label
                client_info = await reloaded.get_client_info()
                assert client_info is not None, case_label
                assert client_info.client_id == (
                    "replacement-client" if clears_client else "registered-client"
                ), case_label
                lock = storage.refresh_lock()
                await asyncio.wait_for(lock.acquire(), timeout=1)
                await lock.release()


@pytest.mark.asyncio
async def test_concurrent_refresh_locking(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server_url = "https://mcp.example.com/mcp"

    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "concurrent_single", mp)
        storage = MCPOAuthStorage("linear", server_url)
        await storage.set_oauth_metadata(_oauth_metadata())
        await storage.set_tokens(OAuthToken(
            access_token="expired-access",
            refresh_token="refresh-token",
            expires_in=-1,
        ))
        await storage.set_client_info(OAuthClientInformationFull(
            redirect_uris=["https://agent.example/auth/mcp/callback"],
            client_id="registered-client",
        ))
        auth = await create_mcp_oauth_auth("linear", server_url)
        refresh_requests = 0

        async def respond_single(request: httpx.Request) -> httpx.Response:
            nonlocal refresh_requests
            if request.url.path == "/oauth/token":
                refresh_requests += 1
                await asyncio.sleep(0.01)
                return httpx.Response(200, json={
                    "access_token": "fresh-access",
                    "refresh_token": "rotated-refresh",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                })
            assert request.headers["Authorization"] == "Bearer fresh-access"
            return httpx.Response(200, json={"ok": True})

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(respond_single),
            auth=auth,
        ) as client:
            responses = await asyncio.gather(client.get(server_url), client.get(server_url))

        assert [response.status_code for response in responses] == [200, 200]
        assert refresh_requests == 1

    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "concurrent_separate", mp)
        storage = MCPOAuthStorage("linear", server_url)
        await storage.set_oauth_metadata(_oauth_metadata())
        await storage.set_tokens(OAuthToken(
            access_token="expired-access",
            refresh_token="refresh-token",
            expires_in=-1,
        ))
        await storage.set_client_info(OAuthClientInformationFull(
            redirect_uris=["https://agent.example/auth/mcp/callback"],
            client_id="registered-client",
        ))
        first_auth = await create_mcp_oauth_auth("linear", server_url)
        second_auth = await create_mcp_oauth_auth("linear", server_url)
        separate_refresh_requests = 0

        async def respond_separate(request: httpx.Request) -> httpx.Response:
            nonlocal separate_refresh_requests
            if request.url.path == "/oauth/token":
                separate_refresh_requests += 1
                await asyncio.sleep(0.05)
                return httpx.Response(200, json={
                    "access_token": "fresh-access",
                    "refresh_token": "rotated-refresh",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                })
            assert request.headers["Authorization"] == "Bearer fresh-access"
            return httpx.Response(200, json={"ok": True})

        transport = httpx.MockTransport(respond_separate)
        async with (
            httpx.AsyncClient(transport=transport, auth=first_auth) as first_client,
            httpx.AsyncClient(transport=transport, auth=second_auth) as second_client,
        ):
            responses = await asyncio.gather(
                first_client.get(server_url),
                second_client.get(server_url),
            )

        assert [response.status_code for response in responses] == [200, 200]
        assert separate_refresh_requests == 1
        stored = await MCPOAuthStorage("linear", server_url).get_tokens()
        assert stored is not None
        assert stored.refresh_token == "rotated-refresh"


@pytest.mark.parametrize(("origin", "supports_cimd", "override", "expected_id"), [
    ("http://127.0.0.1:8765", True, None, "https://nanobot.wiki/oauth/client-metadata.json"),
    ("http://[::1]:9010", True, None, "https://nanobot.wiki/oauth/client-metadata.json"),
    ("http://127.0.0.1:8765", False, None, "nanobot-client"),
    ("https://agent.example", True, None, "nanobot-client"),
    ("https://agent.example", True, "https://org.example/app.json", "https://org.example/app.json"),
])
@pytest.mark.asyncio
async def test_full_sdk_oauth_flow(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
    origin: str, supports_cimd: bool, override: str | None, expected_id: str,
) -> None:
    redirect_uri = f"{origin}/auth/mcp/callback"
    uses_dcr = expected_id == "nanobot-client"
    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "full_sdk_flow", mp)
        resource = "https://mcp.example.com/company"
        server_url = f"{resource}/mcp"
        authorization_url = ""
        requests: list[tuple[str, str]] = []

        async def redirect(url: str) -> None:
            nonlocal authorization_url
            authorization_url = url

        async def callback() -> tuple[str, str | None]:
            state = parse_qs(urlsplit(authorization_url).query)["state"][0]
            return "authorization-code", state

        handlers = MCPOAuthHandlers(
            redirect_uri=redirect_uri, redirect_handler=redirect, callback_handler=callback,
        )
        auth = await create_mcp_oauth_auth(
            "company-mcp", server_url, handlers, client_metadata_url=override,
        )

        async def respond_sdk(request: httpx.Request) -> httpx.Response:
            requests.append((request.method, str(request.url)))
            if str(request.url) == server_url:
                if request.headers.get("Authorization") == "Bearer access-token":
                    return httpx.Response(200, json={"ok": True})
                return httpx.Response(
                    401,
                    headers={
                        "WWW-Authenticate": (
                            'Bearer resource_metadata="https://mcp.example.com/'
                            '.well-known/oauth-protected-resource"'
                        )
                    },
                )
            if request.url.path == "/.well-known/oauth-protected-resource":
                return httpx.Response(200, json={
                    "resource": resource,
                    "authorization_servers": ["https://auth.example.com"],
                })
            if request.url.path == "/.well-known/oauth-authorization-server":
                return httpx.Response(200, json={
                    "issuer": "https://auth.example.com",
                    "authorization_endpoint": "https://auth.example.com/authorize",
                    "token_endpoint": "https://auth.example.com/token",
                    "registration_endpoint": "https://auth.example.com/register",
                    "response_types_supported": ["code"],
                    "code_challenge_methods_supported": ["S256"],
                    "client_id_metadata_document_supported": supports_cimd,
                })
            if request.url.path == "/register":
                if not uses_dcr:
                    return httpx.Response(400, json={"error": "invalid_redirect_uri"})
                registration = json.loads(request.content)
                assert registration["redirect_uris"] == [redirect_uri]
                assert registration["client_uri"] == "https://github.com/HKUDS/nanobot"
                assert registration["logo_uri"].endswith(
                    "/webui/public/brand/nanobot_apple_touch.png"
                )
                return httpx.Response(201, json={
                    "client_id": "nanobot-client",
                    "redirect_uris": [redirect_uri],
                    "token_endpoint_auth_method": "none",
                })
            if request.url.path == "/token":
                form = parse_qs(request.content.decode())
                assert form["client_id"] == [expected_id]
                assert form.get("resource") == [resource], form["grant_type"]
                return httpx.Response(200, json={
                    "access_token": "access-token",
                    "refresh_token": "refresh-token",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                })
            return httpx.Response(404)

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(respond_sdk),
            auth=auth,
        ) as client:
            response = await client.get(server_url)

        assert response.status_code == 200
        assert urlsplit(authorization_url)._replace(query="").geturl() == (
            "https://auth.example.com/authorize"
        )
        params = parse_qs(urlsplit(authorization_url).query)
        assert params["client_id"] == [expected_id]
        assert params["redirect_uri"] == [redirect_uri]
        assert (("POST", "https://auth.example.com/register") in requests) == uses_dcr
        assert ("POST", "https://auth.example.com/token") in requests
        snapshot = await MCPOAuthStorage("company-mcp", server_url, override).get_snapshot()
        assert mcp_oauth_has_credentials("company-mcp", server_url, override)
        other_client = "https://other.example/app.json"
        assert not mcp_oauth_has_credentials("company-mcp", server_url, other_client)
        assert snapshot.tokens is not None
        assert snapshot.tokens.access_token == "access-token"
        assert snapshot.tokens.refresh_token == "refresh-token"
        assert snapshot.token_issuer == "https://auth.example.com"
        assert snapshot.oauth_issuer == "https://auth.example.com"

        assert snapshot.expires_at is not None
        after_expiry = snapshot.expires_at + 1
        mp.setattr("time.time", lambda: after_expiry)
        requests.clear()
        restarted = await create_mcp_oauth_auth(
            "company-mcp", server_url, client_metadata_url=override,
        )
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(respond_sdk), auth=restarted,
        ) as client:
            assert (await client.get(server_url)).status_code == 200
        assert requests == [("POST", "https://auth.example.com/token"), ("GET", server_url)]

        authorization_url = ""
        reconnect = await create_mcp_oauth_auth(
            "company-mcp", server_url, replace(handlers, reset_credentials=True),
            client_metadata_url=override,
        )
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(respond_sdk), auth=reconnect,
        ) as client:
            assert (await client.get(server_url)).status_code == 200
        assert parse_qs(urlsplit(authorization_url).query)["client_id"] == [expected_id]


class _UnreadBytesStream(httpx.AsyncByteStream):
    def __init__(self, body: bytes) -> None:
        self._body = body

    async def __aiter__(self) -> AsyncIterator[bytes]:
        if self._body:
            yield self._body

    async def aclose(self) -> None:
        return None


class _StreamingAsyncTransport(httpx.AsyncBaseTransport):
    def __init__(
        self,
        handler: Callable[[httpx.Request], Awaitable[tuple[int, dict[str, str], bytes]]],
    ) -> None:
        self._handler = handler

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        status_code, headers, body = await self._handler(request)
        return httpx.Response(
            status_code=status_code,
            headers=headers,
            stream=_UnreadBytesStream(body),
            request=request,
        )


def _json_payload(payload: object) -> tuple[dict[str, str], bytes]:
    return {"content-type": "application/json"}, json.dumps(payload).encode("utf-8")


@pytest.mark.asyncio
async def test_streaming_non_200_refresh_responses_are_read_before_parsing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server_url = "https://mcp.example.com/mcp"

    # 400 invalid_grant and invalid_client over unread streaming responses.
    for error, clears_client in (("invalid_grant", False), ("invalid_client", True)):
        with monkeypatch.context() as mp:
            _use_data_dir(tmp_path / f"stream_{error}", mp)
            storage = MCPOAuthStorage("linear", server_url)
            await storage.set_oauth_metadata(_oauth_metadata())
            await storage.set_tokens(OAuthToken(
                access_token="expired-access",
                refresh_token="rejected-refresh",
                expires_in=-1,
            ))
            await storage.set_client_info(OAuthClientInformationFull(
                redirect_uris=["https://agent.example/auth/mcp/callback"],
                client_id="registered-client",
            ))
            auth = await create_mcp_oauth_auth("linear", server_url)

            async def handle_400(
                request: httpx.Request,
                err: str = error,
            ) -> tuple[int, dict[str, str], bytes]:
                if request.url.path == "/oauth/token":
                    headers, body = _json_payload({"error": err})
                    return 400, headers, body
                if str(request.url) == server_url:
                    return 401, {
                        "WWW-Authenticate": (
                            'Bearer resource_metadata="https://mcp.example.com/'
                            '.well-known/oauth-protected-resource"'
                        )
                    }, b""
                if request.url.path == "/.well-known/oauth-protected-resource":
                    headers, body = _json_payload({
                        "resource": server_url,
                        "authorization_servers": ["https://auth.example.com"],
                    })
                    return 200, headers, body
                if request.url.path == "/.well-known/oauth-authorization-server":
                    headers, body = _json_payload(_oauth_metadata().model_dump(mode="json"))
                    return 200, headers, body
                if request.url.path == "/register":
                    headers, body = _json_payload({
                        "client_id": "replacement-client",
                        "redirect_uris": ["http://127.0.0.1/auth/mcp/callback"],
                        "token_endpoint_auth_method": "none",
                    })
                    return 201, headers, body
                return 404, {}, b""

            with pytest.raises(MCPAuthorizationRequiredError):
                async with httpx.AsyncClient(
                    transport=_StreamingAsyncTransport(handle_400),
                    auth=auth,
                ) as client:
                    await client.get(server_url)

            reloaded = MCPOAuthStorage("linear", server_url)
            assert await reloaded.get_tokens() is None, error
            client_info = await reloaded.get_client_info()
            assert client_info is not None, error
            assert client_info.client_id == (
                "replacement-client" if clears_client else "registered-client"
            ), error

    # 404 stale token endpoint clears cached oauth_metadata and rediscovers cleanly.
    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "stream_404", mp)
        storage = MCPOAuthStorage("linear", server_url)
        stale_payload = _oauth_metadata().model_dump(mode="json")
        stale_payload["token_endpoint"] = "https://auth.example.com/old/token"
        await storage.set_oauth_metadata(OAuthMetadata.model_validate(stale_payload))
        await storage.set_tokens(OAuthToken(
            access_token="expired-access",
            refresh_token="refresh-token",
            expires_in=-1,
        ))
        await storage.set_client_info(OAuthClientInformationFull(
            redirect_uris=["https://agent.example/auth/mcp/callback"],
            client_id="registered-client",
        ))
        auth = await create_mcp_oauth_auth("linear", server_url)

        async def handle_404(request: httpx.Request) -> tuple[int, dict[str, str], bytes]:
            if request.url.path == "/old/token":
                return 404, {"content-type": "text/plain"}, b"not found"
            if str(request.url) == server_url:
                if request.headers.get("Authorization") == "Bearer fresh-access":
                    headers, body = _json_payload({"ok": True})
                    return 200, headers, body
                return 401, {
                    "WWW-Authenticate": (
                        'Bearer resource_metadata="https://mcp.example.com/'
                        '.well-known/oauth-protected-resource"'
                    )
                }, b""
            if request.url.path == "/.well-known/oauth-protected-resource":
                headers, body = _json_payload({
                    "resource": server_url,
                    "authorization_servers": ["https://auth.example.com"],
                })
                return 200, headers, body
            if request.url.path == "/.well-known/oauth-authorization-server":
                headers, body = _json_payload(_oauth_metadata().model_dump(mode="json"))
                return 200, headers, body
            if request.url.path == "/oauth/token":
                headers, body = _json_payload({
                    "access_token": "fresh-access",
                    "refresh_token": "rotated-refresh",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                })
                return 200, headers, body
            return 404, {}, b""

        async with httpx.AsyncClient(
            transport=_StreamingAsyncTransport(handle_404),
            auth=auth,
        ) as client:
            response = await client.get(server_url)

        assert response.status_code == 200
        snapshot = await MCPOAuthStorage("linear", server_url).get_snapshot()
        assert snapshot.oauth_metadata == _oauth_metadata()
        assert snapshot.tokens is not None
        assert snapshot.tokens.refresh_token == "rotated-refresh"

    # 503 transient refresh error preserves tokens and raises MCPTokenRefreshError.
    with monkeypatch.context() as mp:
        _use_data_dir(tmp_path / "stream_503", mp)
        storage = MCPOAuthStorage("linear", server_url)
        original = OAuthToken(
            access_token="expired-access",
            refresh_token="refresh-token",
            expires_in=-1,
        )
        await storage.set_oauth_metadata(_oauth_metadata())
        await storage.set_tokens(original)
        await storage.set_client_info(OAuthClientInformationFull(
            redirect_uris=["https://agent.example/auth/mcp/callback"],
            client_id="registered-client",
        ))
        auth = await create_mcp_oauth_auth("linear", server_url)

        async def handle_503(_request: httpx.Request) -> tuple[int, dict[str, str], bytes]:
            return 503, {"content-type": "text/plain"}, b"temporarily unavailable"

        with pytest.raises(MCPTokenRefreshError, match="will retry later"):
            async with httpx.AsyncClient(
                transport=_StreamingAsyncTransport(handle_503),
                auth=auth,
            ) as client:
                await client.get(server_url)

        assert await MCPOAuthStorage("linear", server_url).get_tokens() == original
