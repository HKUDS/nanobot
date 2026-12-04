from __future__ import annotations

import asyncio
import gzip
import json
import threading
from collections.abc import Awaitable, Callable
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY, AsyncMock, MagicMock
from urllib.parse import parse_qs, urlsplit

import pytest
from websockets.datastructures import Headers

from nanobot.agent.tools.mcp_metadata import MCPRuntimeSnapshot
from nanobot.bus.queue import MessageBus
from nanobot.config.loader import get_config_path
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import MCPServerConfig
from nanobot.runtime_admission import RuntimeBusyError
from nanobot.webui.http_utils import http_json_response
from nanobot.webui.mcp_presets_api import custom_mcp_action
from nanobot.webui.settings_contracts import MutationParams
from nanobot.webui.settings_routes import _SETTINGS_ROUTES, WebUISettingsRouter
from nanobot.webui.settings_services import WebUISettingsServices


def _router(
    *,
    authorized: bool = True,
    config_path: Path | None = None,
    mcp_runtime_snapshot: Callable[[], MCPRuntimeSnapshot] | None = None,
    mcp_reload: Callable[[], Awaitable[dict[str, object]]] | None = None,
    mcp_apply_proxy: Callable[[str, str], None] | None = None,
    image_generation_reload: Callable[[], Awaitable[dict[str, object]]] | None = None,
    rename_model_preset: Callable[[str, str], int] | None = None,
    refresh_runtime_config: Callable[[], None] | None = None,
) -> WebUISettingsRouter:
    return WebUISettingsRouter(
        settings=WebUISettingsServices.create(
            config_path or get_config_path(),
            rename_model_preset=rename_model_preset,
            refresh_runtime_config=refresh_runtime_config,
        ),
        bus=MessageBus(),
        logger=SimpleNamespace(exception=lambda *_args: None, warning=lambda *_args: None),
        check_api_token=lambda _request: authorized,
        parse_query=lambda path: parse_qs(urlsplit(path).query),
        json_response=http_json_response,
        error_response=lambda status, message: http_json_response(
            {"error": message},
            status=status,
        ),
        runtime_surface="browser",
        runtime_capabilities={},
        mcp_runtime_snapshot=mcp_runtime_snapshot,
        mcp_reload=mcp_reload,
        mcp_apply_proxy=mcp_apply_proxy,
        image_generation_reload=image_generation_reload,
        mcp_oauth_redirect_uri=lambda _request: "https://gateway.example/auth/mcp/callback",
    )


def _mutation_request(path: str, payload: dict[str, object]) -> tuple[str, MutationParams]:
    if path.startswith("/api/settings/channels/") and "/connect/" in path:
        _, channel, _, operation = path.rsplit("/", 3)
        return f"settings.channel.connect.{operation}", MutationParams({"channel": channel, **payload})
    action = _SETTINGS_ROUTES[path].mutation
    assert action is not None
    return action, MutationParams(payload)


async def _mutate(
    router: WebUISettingsRouter, request: tuple[str, MutationParams],
):
    action, params = request
    return await router.dispatch_mutation(None, Headers(), action, params)


async def test_sandbox_check_is_websocket_only_and_serialized(tmp_path, monkeypatch):
    path = "/api/settings/sandbox/check"
    router = _router(config_path=tmp_path / "config.json")
    response = await router.dispatch(None, SimpleNamespace(path=path, headers=Headers()), path)
    assert response.status_code == 405
    started, release = asyncio.Event(), asyncio.Event()

    async def probe(config, workspace):
        started.set()
        await release.wait()
        return {"state": "passed", "reason": "", "launcher": "/usr/bin/bwrap", "revision": "test", "supported_backend": "bwrap"}

    monkeypatch.setattr("nanobot.webui.settings_system.check_sandbox", probe)
    first = asyncio.create_task(_mutate(router, _mutation_request(path, {})))
    await asyncio.wait_for(started.wait(), 2)
    try:
        assert (await _mutate(router, _mutation_request(path, {}))).status_code == 409
    finally:
        release.set()
    assert (await first).status_code == 200
    assert (await _mutate(router, _mutation_request(path, {}))).status_code == 200


@pytest.mark.asyncio
async def test_nanobot_update_requires_local_permission_and_websocket(tmp_path, monkeypatch):
    router = _router(config_path=tmp_path / "config.json")
    path = "/api/settings/nanobot-update/job/prepare"
    request = SimpleNamespace(path=path, headers=Headers())
    response = await router.dispatch(None, request, path)
    assert response.status_code == 405
    response = await _mutate(router, _mutation_request(path, {}))
    assert response.status_code == 403
    monkeypatch.setattr(router._system, "allow_feature_package_install", lambda _: True)
    response = await _mutate(router, _mutation_request(path, {"id": "invalid"}))
    assert response.status_code == 400
    router._runtime_surface = "native"
    response = await _mutate(router, _mutation_request(path, {}))
    assert response.status_code == 409


@pytest.mark.asyncio
async def test_close_releases_channel_connectors() -> None:
    router = _router()
    closed = False

    class Connector:
        has_pending_work = False

        async def handle(self, action, query):
            return {}

        async def close(self) -> None:
            nonlocal closed
            closed = True

    router._system._channel_connectors["whatsapp"] = Connector()

    await router.close()

    assert closed is True
    assert router._system._channel_connectors == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("finish", ["cancel", "logout", "shutdown"])
async def test_provider_login_keeps_maintenance_busy_until_worker_exits(tmp_path, monkeypatch, finish):
    router = _router(config_path=tmp_path / "config.json")
    stopping, release = threading.Event(), threading.Event()
    saved = []

    def login(*, on_authorization, cancelled, persist, **_kwargs):
        assert persist is False
        on_authorization("https://github.com/login/device", "FIXTURE", 60)
        assert cancelled.wait(3)
        stopping.set()
        assert release.wait(3)
        return SimpleNamespace(access="late-fixture-token")

    monkeypatch.setattr("nanobot.providers.github_copilot_oauth.login_github_copilot", login)
    monkeypatch.setattr("nanobot.providers.github_copilot_provider.get_storage", lambda: SimpleNamespace(
        get_token_path=lambda: tmp_path / "copilot.json", save=saved.append,
    ))
    monkeypatch.setattr("nanobot.webui.settings_api.settings_payload", lambda **_: {})
    path = "/api/settings/provider/oauth-login"
    response = await _mutate(router, _mutation_request(path, {"provider": "github_copilot"}))
    assert response.status_code == 200
    payload = response.result
    with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
        pytest.fail("The authorization prompt still has a live worker")
    try:
        if finish == "shutdown":
            shutdown = asyncio.create_task(router.close())
            assert await asyncio.to_thread(stopping.wait, 1)
            shutdown.cancel()
            with pytest.raises(asyncio.CancelledError):
                await shutdown
        else:
            path = (
                "/api/settings/provider/oauth-logout" if finish == "logout"
                else "/api/settings/provider/oauth-login/complete"
            )
            response = await _mutate(router, _mutation_request(path, {
                "provider": "github_copilot", "flow_id": payload["flow_id"], "cancel": "true",
            }))
            assert response.status_code == 200
            assert await asyncio.to_thread(stopping.wait, 1)
        assert router.settings.oauth_flows.get("github_copilot", payload["flow_id"]) is None
        with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
            pytest.fail("Removing a login or cancelling its close awaiter cannot forget the thread")
    finally:
        release.set()
        await router.close()
    assert saved == []
    assert not router.settings.oauth_flows.has_pending_work
    with router.bus.admission.pause_if_idle(lambda: False):
        pass


@pytest.mark.asyncio
async def test_failed_codex_login_start_still_owns_late_worker(tmp_path, monkeypatch):
    import nanobot.providers.openai_codex_oauth as oauth

    router = _router(config_path=tmp_path / "config.json")
    entered, release = threading.Event(), threading.Event()
    target = tmp_path / "codex.json"
    monkeypatch.setenv("OAUTH_CLI_KIT_TOKEN_PATH", str(target))
    monkeypatch.setattr(oauth, "_AUTHORIZATION_URL_TIMEOUT_S", 0.02)

    def login(*, storage, **_kwargs):
        entered.set()
        assert release.wait(3)
        storage.save(SimpleNamespace(access="late-fixture-token"))

    monkeypatch.setattr(oauth, "login_oauth_interactive", login)
    path = "/api/settings/provider/oauth-login"
    try:
        response = await _mutate(router, _mutation_request(path, {
            "provider": "openai_codex", "remote_browser": "true",
        }))
        assert response.status_code == 502
        assert entered.is_set()
        with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
            pytest.fail("A failed start must retain its background worker")
    finally:
        release.set()
        await router.close()
    assert not target.exists()
    with router.bus.admission.pause_if_idle(lambda: False):
        pass


@pytest.mark.asyncio
@pytest.mark.parametrize("close_fails", [False, True])
async def test_channel_setup_blocks_maintenance_until_confirmed_cleanup(
    tmp_path, monkeypatch, close_fails,
) -> None:
    cleanup_started, allow_cleanup = asyncio.Event(), asyncio.Event()

    class Connector:
        has_pending_work = True

        async def handle(self, action, query):
            return {"status": "pending", "session_id": "test"}

        async def close(self):
            cleanup_started.set()
            await allow_cleanup.wait()
            if close_fails:
                raise RuntimeError("native writer has not stopped")
            self.has_pending_work = False

    connector = Connector()
    monkeypatch.setattr(
        "nanobot.webui.settings_routes.load_channel_plugin",
        lambda _: SimpleNamespace(load_connector=lambda: connector),
    )
    router = _router(config_path=tmp_path / "config.json")
    path = "/api/settings/channels/whatsapp/connect/start"
    response = await _mutate(router, _mutation_request(path, {}))
    assert response.status_code == 200
    assert response.result["status"] == "pending"
    with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
        pytest.fail("Returning a QR code does not finish its connection")
    shutdown = asyncio.create_task(router.close())
    try:
        await asyncio.wait_for(cleanup_started.wait(), timeout=0.5)
        with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
            pytest.fail("Cleanup still owns its pending connection")
    finally:
        allow_cleanup.set()
        await shutdown
    if close_fails:
        assert router._system._channel_connectors["whatsapp"] is connector
        with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
            pytest.fail("A failed close must not release ownership")
        close_fails = False
        await router.close()
    assert router._system._channel_connectors == {}
    with router.bus.admission.pause_if_idle(lambda: False):
        pass


@pytest.mark.asyncio
async def test_legacy_connector_can_connect_but_cannot_claim_maintenance_idle(tmp_path, monkeypatch):
    connector = SimpleNamespace(handle=AsyncMock(return_value={"status": "pending"}))
    monkeypatch.setattr(
        "nanobot.webui.settings_routes.load_channel_plugin",
        lambda _: SimpleNamespace(load_connector=lambda: connector),
    )
    router = _router(config_path=tmp_path / "config.json")
    path = "/api/settings/channels/custom/connect/start"
    response = await _mutate(router, _mutation_request(path, {}))
    assert response.status_code == 200
    await router.close()
    with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
        pytest.fail("An untracked extension must not be assumed idle")


@pytest.mark.asyncio
async def test_mcp_list_serializes_local_runtime_failure_snapshot(tmp_path) -> None:
    config_path = tmp_path / "config.json"
    custom_mcp_action(
        "custom",
        {
            "name": ["team-docs"],
            "transport": ["streamableHttp"],
            "url": ["https://mcp.example.com/mcp"],
        },
        config_path=config_path,
    )
    snapshot_calls = 0

    def runtime_snapshot() -> MCPRuntimeSnapshot:
        nonlocal snapshot_calls
        snapshot_calls += 1
        return MCPRuntimeSnapshot({"team-docs": "failed"})

    router = _router(
        config_path=config_path,
        mcp_runtime_snapshot=runtime_snapshot,
    )
    request = SimpleNamespace(
        path="/api/settings/mcp-presets",
        headers=Headers(),
    )

    response = await router.dispatch(None, request, "/api/settings/mcp-presets")

    assert response is not None
    assert response.status_code == 200
    payload = json.loads(response.body)
    row = next(item for item in payload["presets"] if item["name"] == "team-docs")
    assert row["status"] == "configured"
    assert row["runtime_status"] == "failed"
    assert b'"runtime_status": "failed"' in response.body
    assert snapshot_calls == 1


@pytest.mark.asyncio
async def test_usage_query_runs_off_the_event_loop(monkeypatch) -> None:
    calling_thread = threading.get_ident()
    worker_threads: list[int] = []

    def usage_payload(**_kwargs):
        worker_threads.append(threading.get_ident())
        return {"days": []}

    monkeypatch.setattr("nanobot.webui.settings_routes.settings_usage_payload", usage_payload)
    request = SimpleNamespace(path="/api/settings/usage", headers=Headers())

    response = await _router().dispatch(None, request, request.path)

    assert response is not None
    assert response.status_code == 200
    assert worker_threads and worker_threads[0] != calling_thread


@pytest.mark.asyncio
async def test_full_settings_query_runs_off_the_event_loop(monkeypatch) -> None:
    calling_thread = threading.get_ident()
    worker_threads: list[int] = []
    router = _router()

    def settings_response():
        worker_threads.append(threading.get_ident())
        return http_json_response({"ok": True})

    monkeypatch.setattr(router, "_handle_settings", settings_response)
    request = SimpleNamespace(path="/api/settings", headers=Headers())

    response = await router.dispatch(None, request, request.path)

    assert response is not None
    assert response.status_code == 200
    assert worker_threads and worker_threads[0] != calling_thread


@pytest.mark.asyncio
@pytest.mark.parametrize(("provider", "model", "effort", "expected"), [
    ("openai", "gpt-4o", "", "chat_completions"),
    ("openai", "gpt-4o", "high", "responses"),
    ("tenant", "gpt-6-luna", "high", "chat_completions"),
    ("openai_codex", "gpt-6-astra", "", "responses"),
])
async def test_automatic_model_api_read_resolves_drafts_without_saving_or_probing(
    tmp_path, monkeypatch, provider, model, effort, expected,
) -> None:
    from nanobot.config.loader import save_config
    from nanobot.config.schema import Config

    config_path = tmp_path / "config.json"
    save_config(Config.model_validate({"providers": {
        "openai": {"apiKey": "fixture"},
        "tenant": {"apiBase": "https://tenant.test/v1"},
    }}), config_path)
    before = config_path.read_bytes()

    def unexpected_client(*_args, **_kwargs):
        pytest.fail("API resolution must not construct an HTTP client")

    monkeypatch.setattr("httpx.Client", unexpected_client)
    monkeypatch.setattr("httpx.AsyncClient", unexpected_client)
    path = f"/api/settings/model-api?provider={provider}&model={model}&reasoning_effort={effort}"
    request = SimpleNamespace(path=path, headers=Headers())
    route = "/api/settings/model-api"
    denied = await _router(authorized=False, config_path=config_path).dispatch(None, request, route)
    assert denied is not None and denied.status_code == 401
    response = await _router(config_path=config_path).dispatch(None, request, route)
    assert response is not None and response.status_code == 200
    assert json.loads(response.body) == {"provider": provider, "api": expected}
    assert config_path.read_bytes() == before
    assert WebUISettingsRouter.is_mutation_path(route) is False


@pytest.mark.asyncio
async def test_mcp_reload_callback_is_bounded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    started = asyncio.Event()

    async def reload_mcp() -> dict[str, object]:
        started.set()
        await asyncio.Event().wait()
        return {"ok": True}

    monkeypatch.setattr(
        "nanobot.webui.settings_routes._MCP_RELOAD_TIMEOUT_SECONDS",
        0.01,
    )
    router = _router(mcp_reload=reload_mcp)

    result = await router._reload_mcp_runtime()

    assert started.is_set()
    assert result == {
        "ok": False,
        "message": "MCP hot reload timed out. Restart nanobot to pick up changes.",
        "requires_restart": True,
    }


@pytest.mark.asyncio
async def test_settings_shutdown_joins_browser_authorization_and_releases_admission(
    tmp_path, monkeypatch,
) -> None:
    config = MCPServerConfig(type="streamableHttp", auth="oauth", url="https://mcp.example/mcp")
    monkeypatch.setattr(
        "nanobot.webui.settings_routes.ensure_mcp_oauth_server",
        lambda _query, *, config_path=None: ("linear", config, NetworkConfig()),
    )
    monkeypatch.setattr("nanobot.webui.mcp_oauth_api.validate_url_target", lambda _: (True, ""))
    cleanup_started, allow_cleanup = asyncio.Event(), asyncio.Event()

    async def connect(_servers, _registry, *, oauth_handlers, network):
        handlers = oauth_handlers["linear"]
        await handlers.redirect_handler("https://accounts.example/authorize?state=settings")
        try:
            await handlers.callback_handler()
        finally:
            cleanup_started.set()
            await allow_cleanup.wait()
        return {}

    monkeypatch.setattr("nanobot.webui.mcp_oauth_api.connect_mcp_servers", connect)
    router = _router(config_path=tmp_path / "config.json")
    path = "/api/settings/mcp-oauth/start"
    response = await _mutate(router, _mutation_request(path, {"name": "linear"}))
    assert response.status_code == 200
    assert response.result["status"] == "authorization_required"
    with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
        pytest.fail("Settings returned, but authorization has not finished")

    shutdown = asyncio.create_task(router.close())
    try:
        await asyncio.wait_for(cleanup_started.wait(), timeout=0.5)
        assert not shutdown.done()
        with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
            pytest.fail("Settings shutdown must retain ownership through cleanup")
    finally:
        allow_cleanup.set()
        await shutdown
    with router.bus.admission.pause_if_idle(lambda: False):
        pass


@pytest.mark.asyncio
async def test_mcp_oauth_start_uses_gateway_callback_and_sanitizes_errors(monkeypatch) -> None:
    config = SimpleNamespace(
        type="streamableHttp",
        auth="oauth",
        url="https://app.xmind.com/api/mcp",
    )
    network = SimpleNamespace(proxy="http://shared.example:8080")
    monkeypatch.setattr(
        "nanobot.webui.settings_routes.ensure_mcp_oauth_server",
        lambda _query, *, config_path=None: ("xmind", config, network),
    )
    router = _router()
    start = AsyncMock(return_value={
        "status": "authorization_required",
        "flow_id": "flow-123",
        "name": "xmind",
        "authorization_url": "https://xmind.example/authorize?state=state-123",
    })
    router._mcp_oauth = SimpleNamespace(start=start)
    request = _mutation_request(
        "/api/settings/mcp-oauth/start",
        {"name": "xmind"},
    )

    response = await _mutate(router, request)

    assert response is not None
    assert response.status_code == 200
    assert response.result["flow_id"] == "flow-123"
    start.assert_awaited_once_with(
        "xmind",
        config,
        "https://gateway.example/auth/mcp/callback",
        reload_mcp=ANY,
        network=network,
        reset_credentials=False,
    )


    failed = _router()
    failed._mcp_oauth = SimpleNamespace(
        start=AsyncMock(side_effect=RuntimeError("upstream secret response"))
    )
    failed_response = await _mutate(failed, request)
    assert failed_response is not None
    assert failed_response.status_code == 500
    assert failed_response.message == "MCP OAuth start failed"


@pytest.mark.asyncio
async def test_mcp_oauth_callback_is_state_authenticated_and_returns_close_page() -> None:
    router = _router(authorized=False)
    submit = MagicMock(return_value="xmind")
    router._mcp_oauth = SimpleNamespace(submit_callback=submit)
    request = SimpleNamespace(
        path="/auth/mcp/callback?code=oauth-code&state=state-123",
        headers=Headers(),
    )

    response = await router.dispatch(None, request, "/auth/mcp/callback")

    assert response is not None
    assert response.status_code == 200
    assert response.headers["Content-Type"] == "text/html; charset=utf-8"
    assert response.headers["Cache-Control"] == "no-store"
    assert "frame-ancestors 'none'" in response.headers["Content-Security-Policy"]
    assert b"window.close" in response.body
    assert b'<html lang="en">' in response.body
    assert b"Authorization received" in response.body
    assert b"oauth-code" not in response.body
    submit.assert_called_once_with(state="state-123", code="oauth-code", error=None)


@pytest.mark.asyncio
async def test_mcp_oauth_manual_completion_reads_websocket_payload() -> None:
    callback_url = (
        "http://127.0.0.1:8765/auth/mcp/callback?code=oauth-code&state=state-123"
    )
    router = _router()
    submit = MagicMock(
        return_value={
            "flow_id": "flow-123",
            "name": "linear",
            "status": "connecting",
            "expires_in": 299,
            "completion_input": "callback_url",
        }
    )
    router._mcp_oauth = SimpleNamespace(submit_callback_url=submit)
    request = _mutation_request(
        "/api/settings/mcp-oauth/complete",
        {"flow_id": "flow-123", "callback_url": callback_url},
    )

    response = await _mutate(router, request)

    assert response is not None
    assert response.status_code == 200
    assert response.result["status"] == "connecting"
    assert "oauth-code" not in json.dumps(response.result)
    submit.assert_called_once_with(flow_id="flow-123", callback_url=callback_url)



@pytest.mark.parametrize(
    ("provider", "authorization_response"),
    [
        ("xai_grok", "secret"),
        (
            "openai_codex",
            "http://localhost:1455/auth/callback?code=secret&state=test",
        ),
    ],
)
@pytest.mark.asyncio
async def test_oauth_completion_reads_websocket_payload(
    monkeypatch,
    provider: str,
    authorization_response: str,
) -> None:
    captured: dict[str, object] = {}

    def complete(
        query,
        authorization_response=None,
        *,
        oauth_flows=None,
        config_path=None,
    ):
        captured.update(query=query, authorization_response=authorization_response)
        return {
            "status": "pending",
            "provider": provider,
            "flow_id": "flow-123",
        }

    monkeypatch.setattr("nanobot.webui.settings_routes.complete_oauth_provider", complete)
    router = _router()
    request = _mutation_request(
        "/api/settings/provider/oauth-login/complete",
        {
            "provider": provider,
            "flow_id": "flow-123",
            "authorization_response": authorization_response,
        },
    )

    response = await _mutate(router, request)

    assert response is not None
    assert response.status_code == 200
    assert response.result == {
        "status": "pending",
        "provider": provider,
        "flow_id": "flow-123",
    }
    assert captured == {
        "query": MutationParams({"provider": provider, "flow_id": "flow-123", "authorization_response": authorization_response}),
        "authorization_response": authorization_response,
    }


@pytest.mark.parametrize(
    ("route_path", "function_name", "payload"),
    [
        (
            "/api/settings/update",
            "update_agent_settings",
            {"model_preset": "Codex"},
        ),
        (
            "/api/settings/model-configurations/create",
            "create_model_configuration",
            {"name": "Codex", "model": "openai-codex/gpt-5.6"},
        ),
        (
            "/api/settings/model-configurations/delete",
            "delete_model_configuration",
            {"name": "spare"},
        ),
        (
            "/api/settings/model-configurations/migrate",
            "migrate_model_configurations",
            {},
        ),
        (
            "/api/settings/model-call-order/update",
            "update_model_call_order",
            {"order": ["backup"]},
        ),
        (
            "/api/settings/provider/create",
            "create_provider_settings",
            {"name": "team", "api_base": "https://llm.example/v1"},
        ),
        (
            "/api/settings/provider/update",
            "update_provider_settings",
            {"provider": "team", "api_base": "https://llm.example/v2"},
        ),
    ],
)
@pytest.mark.asyncio
async def test_runtime_config_mutation_routes_refresh_live_runtime(
    monkeypatch,
    route_path: str,
    function_name: str,
    payload: dict[str, object],
) -> None:
    captured: dict[str, object] = {}
    refresh_runtime_config = MagicMock()

    def mutate(query, *, config_path=None):
        captured["query"] = query
        return {"routed": function_name}

    monkeypatch.setattr(f"nanobot.webui.settings_routes.{function_name}", mutate)
    request = _mutation_request(route_path, payload)

    response = await _mutate(_router(
        refresh_runtime_config=refresh_runtime_config,
    ), request)

    assert response is not None
    assert response.status_code == 200
    assert response.result["routed"] == function_name
    assert captured["query"] == MutationParams(payload)
    refresh_runtime_config.assert_called_once_with()


@pytest.mark.asyncio
async def test_model_update_route_forwards_session_rename_dependency(monkeypatch) -> None:
    rename_model_preset = MagicMock(return_value=2)
    refresh_runtime_config = MagicMock()
    captured: dict[str, object] = {}

    def update(query, *, config_path=None, rename_model_preset=None):
        captured.update(query=query, rename_model_preset=rename_model_preset)
        return {"updated": True}

    monkeypatch.setattr("nanobot.webui.settings_routes.update_model_configuration", update)
    path = "/api/settings/model-configurations/update"
    request = _mutation_request(path, {"name": "openai", "new_name": "Codex"})

    response = await _mutate(_router(
        rename_model_preset=rename_model_preset,
        refresh_runtime_config=refresh_runtime_config,
    ), request)

    assert response is not None
    assert response.status_code == 200
    assert captured == {
        "query": MutationParams({"name": "openai", "new_name": "Codex"}),
        "rename_model_preset": rename_model_preset,
    }
    refresh_runtime_config.assert_called_once_with()


@pytest.mark.asyncio
async def test_older_client_does_not_partially_update_provider_settings(tmp_path) -> None:
    config_path = tmp_path / "config.json"
    before = '{"providers":{"openai":{"apiKey":"fixture","api":{"supportedApis":["responses"]}}}}'
    config_path.write_text(before, encoding="utf-8")
    refresh = MagicMock()
    router = _router(config_path=config_path, refresh_runtime_config=refresh)
    path = "/api/settings/provider/update"
    request = _mutation_request(path, {"provider": "openai", "apiType": "auto", "apiBase": "https://example.test/v1"})

    response = await _mutate(router, request)

    assert response is not None
    assert response.status_code == 400
    assert "Update the client" in response.message
    assert config_path.read_text(encoding="utf-8") == before
    refresh.assert_not_called()


@pytest.mark.asyncio
async def test_settings_get_mutation_route_is_method_not_allowed() -> None:
    path = "/api/settings/provider/update"
    request = SimpleNamespace(
        path=f"{path}?provider=openrouter&api_key=must-not-run",
        headers=Headers(),
    )

    response = await _router().dispatch(None, request, path)

    assert response is not None
    assert response.status_code == 405
    assert json.loads(response.body) == {
        "error": "WebUI mutations require an authenticated WebSocket"
    }


@pytest.mark.parametrize(
    ("update_info", "expected"),
    [
        (None, {"updateAvailable": None}),
        (
            {
                "currentVersion": "1.2.0",
                "latestVersion": "1.3.0",
                "pypiUrl": "https://pypi.org/project/nanobot-ai/",
            },
            {
                "updateAvailable": {
                    "currentVersion": "1.2.0",
                    "latestVersion": "1.3.0",
                    "pypiUrl": "https://pypi.org/project/nanobot-ai/",
                }
            },
        ),
    ],
)
@pytest.mark.asyncio
async def test_version_check_route_returns_stable_payload(
    monkeypatch: pytest.MonkeyPatch,
    update_info: dict[str, str] | None,
    expected: dict[str, object],
) -> None:
    monkeypatch.setattr(
        "nanobot.webui.settings_routes.check_for_update",
        AsyncMock(return_value={"updateAvailable": update_info, "releaseStatus": {"state": "available" if update_info else "current"}}),
    )
    request = SimpleNamespace(path="/api/settings/version-check", headers=Headers())

    response = await _router().dispatch(None, request, request.path)

    assert response is not None
    assert response.status_code == 200
    assert json.loads(response.body) == expected


async def test_version_check_and_mcp_requests_share_the_gateway_loop(monkeypatch, tmp_path):
    import httpx
    from packaging.tags import Tag

    import nanobot
    from nanobot.release_feed import PYPI_URL, ReleaseFeed
    from nanobot.releases import release_filenames
    from nanobot.security import network
    from nanobot.update_channel import UpdateChannel
    from nanobot.webui import version_check

    gateway_loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    second_queued = asyncio.Event()
    finish = asyncio.Event()
    requests = []

    class ResolverLock(asyncio.Lock):
        async def acquire(self):
            if self.locked():
                second_queued.set()
            return await super().acquire()

    def resolve(url, **_kwargs):
        if url == f"{PYPI_URL}/json":
            gateway_loop.call_soon_threadsafe(finish.set)
        return True, "", ("93.184.216.34",)

    async def respond(request):
        assert asyncio.get_running_loop() is gateway_loop
        requests.append(str(request.url))
        if request.url.host == "mcp.example":
            entered.set()
            await finish.wait()
            return httpx.Response(200, json={})
        assert str(request.url) == f"{PYPI_URL}/json"
        return httpx.Response(200, json={
            "info": {"name": "nanobot-ai", "version": "0.3.5", "requires_python": ">=3.11"},
            "urls": [{"filename": name, "size": 123, "yanked": False,
                      "digests": {"sha256": "c" * 64},
                      "url": f"https://files.pythonhosted.org/packages/{name}"}
                     for name in sorted(release_filenames("0.3.5"))
                     if name.endswith((".whl", ".tar.gz"))],
        })

    def transport():
        return network.PinnedDNSAsyncTransport(inner=httpx.MockTransport(respond))

    monkeypatch.setattr(network.PinnedDNSAsyncTransport, "_resolver_lock", ResolverLock())
    monkeypatch.setattr(network, "resolve_url_target", resolve)
    monkeypatch.setattr(nanobot, "__version__", "0.3.5")
    monkeypatch.setattr(version_check, "read_update_channel", UpdateChannel)
    monkeypatch.setattr(version_check, "installation_state_dir", lambda: tmp_path)
    monkeypatch.setattr(version_check, "ReleaseFeed", lambda directory: ReleaseFeed(
        directory, transport=transport(), supported_tags=[Tag("py3", "none", "win_amd64")],
    ))
    request = SimpleNamespace(path="/api/settings/version-check", headers=Headers())

    async with httpx.AsyncClient(transport=transport(), trust_env=False) as client:
        first = asyncio.create_task(client.get("https://mcp.example/first"))
        await asyncio.wait_for(entered.wait(), timeout=5)
        second = asyncio.create_task(client.get("https://mcp.example/second"))
        try:
            await asyncio.wait_for(second_queued.wait(), timeout=5)
            response = await asyncio.wait_for(_router().dispatch(None, request, request.path), timeout=5)
        finally:
            finish.set()
            await asyncio.gather(first, second)
        subsequent = await client.get("https://mcp.example/subsequent")

    assert response.status_code == 200
    assert json.loads(response.body) == {"updateAvailable": None}
    assert subsequent.status_code == 200
    assert requests == ["https://mcp.example/first", "https://mcp.example/second",
                        f"{PYPI_URL}/json", "https://mcp.example/subsequent"]


@pytest.mark.asyncio
async def test_version_check_route_enforces_auth_and_bounds_failures(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    check = AsyncMock(side_effect=RuntimeError("upstream secret body"))
    monkeypatch.setattr("nanobot.webui.settings_routes.check_for_update", check)
    request = SimpleNamespace(path="/api/settings/version-check", headers=Headers())

    unauthorized = await _router(authorized=False).dispatch(None, request, request.path)
    assert unauthorized is not None
    assert unauthorized.status_code == 401
    check.assert_not_called()

    failed = await _router().dispatch(None, request, request.path)
    assert failed is not None
    assert failed.status_code == 500
    assert json.loads(failed.body) == {"error": "version check failed"}
    assert "upstream secret body" not in failed.body.decode()
    check.assert_awaited_once_with()


@pytest.mark.parametrize("state", ["waiting_stable", "withdrawn", "unavailable", "publishing", "unsupported"])
async def test_channel_status_is_explicit_and_old_clients_never_report_false_success(monkeypatch, state):
    result = {"updateAvailable": None, "releaseStatus": {
        "channel": "stable", "revision": 2, "currentVersion": "0.3.7.dev42", "state": state,
    }}
    monkeypatch.setattr("nanobot.webui.settings_routes.check_for_update", AsyncMock(return_value=result))
    request = SimpleNamespace(path="/api/settings/version-check", headers=Headers())
    router = _router()
    response = await router.dispatch(None, request, request.path)
    assert response.status_code == 409
    request.path += "?channel_status=1"
    response = await router.dispatch(None, request, "/api/settings/version-check")
    assert response.status_code == 200
    assert json.loads(response.body)["releaseStatus"] == result["releaseStatus"]
    assert response.headers["Cache-Control"] == "no-store"


async def test_version_check_owner_is_additive_read_only_and_failure_is_not_a_release_failure(monkeypatch):
    from nanobot.webui import settings_system

    result = {"updateAvailable": None, "releaseStatus": {"state": "current"}}
    monkeypatch.setattr("nanobot.webui.settings_routes.check_for_update", AsyncMock(return_value=result))
    inspect_owner = MagicMock(return_value=SimpleNamespace(owner="pipx", records={}))
    monkeypatch.setattr(settings_system, "inspect_update_installation", inspect_owner)
    request = SimpleNamespace(path="/api/settings/version-check", headers=Headers())
    router = _router()
    legacy = await router.dispatch(None, request, "/api/settings/version-check")
    assert json.loads(legacy.body) == {"updateAvailable": None}
    inspect_owner.assert_not_called()
    request.path += "?channel_status=1"
    modern = await router.dispatch(None, request, "/api/settings/version-check")
    assert json.loads(modern.body)["installation_method"] == "pipx"
    inspect_owner.side_effect = ValueError("private receipt secret")
    unavailable = await router.dispatch(None, request, "/api/settings/version-check")
    body = json.loads(unavailable.body)
    assert body["installation_method"] is None and body["releaseStatus"] == result["releaseStatus"]
    assert "secret" not in unavailable.body.decode()


async def test_runtime_config_requires_websocket_and_tracks_restart(tmp_path):
    from nanobot.config.loader import load_config

    path = "/api/settings/runtime-config/update"
    config_path = tmp_path / "config.json"
    request = _mutation_request(path, {"values": {"tools.exec.timeout": 19, "agents.defaults.langfuse_enabled": False}})
    router = _router(config_path=config_path)
    http_request = SimpleNamespace(path=path, headers=Headers())
    assert (await router.dispatch(None, http_request, path)).status_code == 405
    assert not config_path.exists()
    invalid = _mutation_request(path, {"values": {"channels.send_progress": False}})
    assert (await _mutate(router, invalid)).status_code == 400
    assert not config_path.exists()
    result = await _mutate(router, request)
    assert result.status_code == 200
    saved = load_config(config_path)
    assert saved.tools.exec.timeout == 19
    assert saved.agents.defaults.langfuse_enabled is False
    body = result.result
    assert body["runtime_config"]["tools.exec.timeout"] == 19
    assert body["runtime_config"]["agents.defaults.langfuse_enabled"] is False
    assert body["restart_required_sections"] == ["runtime"]
    refreshed = await router.dispatch(None, SimpleNamespace(path="/api/settings", headers=Headers()), "/api/settings")
    assert json.loads(refreshed.body)["restart_required_sections"] == ["runtime"]


async def test_runtime_settings_only_save_without_refreshing_or_rebinding(tmp_path):
    refresh = MagicMock()
    router = _router(config_path=tmp_path / "config.json", refresh_runtime_config=refresh)
    path = "/api/settings/runtime-config/update"
    response = await _mutate(router, _mutation_request(path, {
        "values": {"agents.defaults.dream.enabled": False, "gateway.port": 19001},
    }))
    assert response.status_code == 200
    assert response.result["requires_restart"]
    refresh.assert_not_called()


async def test_reverting_runtime_switch_clears_restart_but_preserves_other_changes(tmp_path):
    router = _router(config_path=tmp_path / "config.json")
    config = router.settings.config.load()
    original_memory = config.agents.defaults.dream.enabled
    original_web = config.tools.web.enable
    path = "/api/settings/runtime-config/update"

    async def update(values):
        response = await _mutate(router, _mutation_request(path, {"values": values}))
        assert response.status_code == 200
        return response.result

    assert (await update({"agents.defaults.dream.enabled": not original_memory}))["requires_restart"]
    await update({"tools.web.enable": not original_web})
    assert (await update({"agents.defaults.dream.enabled": original_memory}))["requires_restart"]
    reverted = await update({"tools.web.enable": original_web})
    assert reverted["requires_restart"] is False
    assert reverted["restart_required_sections"] == []
    refreshed = await router.dispatch(None, SimpleNamespace(path="/api/settings", headers=Headers()), "/api/settings")
    assert json.loads(refreshed.body)["requires_restart"] is False


async def test_reverting_web_reader_preserves_unrelated_restart_reason(tmp_path):
    router = _router(config_path=tmp_path / "config.json")
    config = router.settings.config.load()
    original_reader = config.tools.web.fetch.use_jina_reader
    original_port = config.gateway.port
    path = "/api/settings/web-search/update"
    first = await _mutate(router, _mutation_request(path, {
        "provider": "duckduckgo", "use_jina_reader": not original_reader,
    }))
    assert first.status_code == 200
    assert first.result["restart_required_sections"] == ["browser"]

    runtime_path = "/api/settings/runtime-config/update"
    changed = await _mutate(router, _mutation_request(runtime_path, {
        "values": {"gateway.port": original_port + 1},
    }))
    assert changed.status_code == 200
    assert set(changed.result["restart_required_sections"]) == {"browser", "runtime"}

    restored = await _mutate(router, _mutation_request(path, {
        "provider": "duckduckgo", "use_jina_reader": original_reader,
    }))
    assert restored.status_code == 200
    assert restored.result["restart_required_sections"] == ["runtime"]
    refreshed = await router.dispatch(None, SimpleNamespace(path="/api/settings", headers=Headers()), "/api/settings")
    assert json.loads(refreshed.body)["restart_required_sections"] == ["runtime"]
    reverted = await _mutate(router, _mutation_request(runtime_path, {
        "values": {"gateway.port": original_port},
    }))
    assert reverted.status_code == 200
    assert reverted.result["restart_required_sections"] == []


async def test_failed_image_reload_retries_only_on_image_save(tmp_path):
    reload_image = AsyncMock(side_effect=[{"ok": False}, {"ok": True}])
    router = _router(config_path=tmp_path / "config.json", image_generation_reload=reload_image)
    image = _mutation_request("/api/settings/image-generation/update", {"enabled": False, "model": "new-image"})
    first = await _mutate(router, image)
    assert first.result["hot_reload"]["ok"] is False
    assert first.result["restart_required_sections"] == ["image"]

    unrelated = await _mutate(router, _mutation_request("/api/settings/runtime-config/update", {
        "values": {"gateway.port": 19001},
    }))
    assert unrelated.result["restart_required_sections"] == ["image", "runtime"]
    reload_image.assert_awaited_once()
    retry = await _mutate(router, image)
    assert retry.result["hot_reload"]["ok"] is True
    assert retry.result["restart_required_reasons"] == ["gateway.port"]
    await _mutate(router, image)
    assert reload_image.await_count == 2


@pytest.mark.parametrize("enabled", [False, True])
async def test_image_switch_round_trip_clears_restart(tmp_path, enabled):
    from nanobot.config.loader import save_config
    from nanobot.config.schema import Config

    config = Config()
    config.providers.openrouter.api_key = "sk-test"
    config.tools.image_generation.enabled = enabled
    config_path = tmp_path / "config.json"
    save_config(config, config_path)
    router = _router(
        config_path=config_path,
        image_generation_reload=AsyncMock(return_value={"ok": False, "requires_restart": True}),
    )
    router.logger.warning = MagicMock()
    path = "/api/settings/image-generation/update"
    changed = await _mutate(router, _mutation_request(path, {"enabled": not enabled}))
    assert changed.result["requires_restart"] is True
    reverted = await _mutate(router, _mutation_request(path, {"enabled": enabled}))
    assert reverted.result["requires_restart"] is False
    assert reverted.result["restart_required_sections"] == []


@pytest.mark.asyncio
async def test_first_mcp_oauth_request_saves_proxy_flag_before_starting_flow(tmp_path) -> None:
    from nanobot.config.loader import load_config

    config_path = tmp_path / "config.json"
    config_path.write_text(json.dumps({
        "network": {"proxy": "http://shared.example:8080"},
        "agents": {"defaults": {"workspace": str(tmp_path / "workspace")}},
    }), encoding="utf-8")
    router = _router(config_path=config_path)
    captured = {}

    async def start(name, cfg, redirect_uri, *, reload_mcp, network, reset_credentials):
        saved = load_config(config_path)
        assert name == "xmind"
        assert cfg.auth == "oauth"
        assert cfg.use_proxy is True
        assert saved.tools.mcp_servers[name].use_proxy is True
        assert network == saved.network
        captured["network"] = network.proxy
        return {"status": "authorization_required", "name": name, "flow_id": "first-flow"}

    router._mcp_oauth = SimpleNamespace(start=start)
    request = _mutation_request(
        "/api/settings/mcp-oauth/start",
        {"name": "xmind", "use_proxy": True},
    )
    response = await _mutate(router, request)

    assert response is not None
    assert response.status_code == 200
    assert response.result["flow_id"] == "first-flow"
    assert captured == {"network": "http://shared.example:8080"}


@pytest.mark.asyncio
@pytest.mark.parametrize("use_proxy", [True, False])
async def test_mcp_proxy_mutation_persists_reloads_and_keeps_oauth_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, use_proxy: bool,
) -> None:
    from mcp.shared.auth import OAuthToken
    from websockets.http11 import Request

    from nanobot.agent.tools.mcp import MCPProvider
    from nanobot.agent.tools.mcp_metadata import mcp_connection_target
    from nanobot.agent.tools.mcp_oauth import MCPOAuthStorage
    from nanobot.agent.tools.registry import ToolRegistry
    from nanobot.bus.queue import MessageBus
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.config.loader import load_config, save_config
    from nanobot.config.schema import Config
    from nanobot.webui.gateway_services import build_gateway_services

    monkeypatch.setattr("nanobot.agent.tools.mcp_oauth.get_data_dir", lambda: tmp_path)
    config_path = tmp_path / "config.json"
    config = Config.model_validate({
        "network": {"proxy": "http://proxy.example:8080"},
        "tools": {"mcpServers": {"team-docs": {
            "type": "streamableHttp", "auth": "oauth",
            "url": "https://mcp.example.com/mcp", "useProxy": not use_proxy,
            "headers": {"X-Organization": "team"}, "enabledTools": ["read"],
        }}},
    })
    save_config(config, config_path)
    original = config.tools.mcp_servers["team-docs"].model_copy(deep=True)
    storage = MCPOAuthStorage("team-docs", original.url)
    await storage.set_tokens(OAuthToken(access_token="synthetic-access", token_type="Bearer"))

    attempts = []
    handshake = asyncio.Event()
    fail = True

    def load_servers():
        saved = load_config(config_path)
        return saved.tools.mcp_servers, saved.network

    async def connect(servers, _registry, *, network):
        cfg = servers["team-docs"]
        attempts.append(list(servers))
        await handshake.wait()
        if fail:
            return {}
        return {"team-docs": SimpleNamespace(
            active_target=mcp_connection_target(cfg, network.resolve_proxy(cfg.use_proxy)),
            icons=[], aclose=AsyncMock(),
        )}

    monkeypatch.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", connect)
    config.tools.mcp_servers["unrelated"] = MCPServerConfig(command="not-run")
    config.network.proxy = "http://demo:proxy-secret@proxy.example:8080"
    save_config(config, config_path)
    provider = MCPProvider.from_config(config, ToolRegistry(), server_loader=load_servers)
    gateway = build_gateway_services(
        config=WebSocketConfig(), bus=MessageBus(), session_manager=None,
        static_dist_path=None, workspace_path=tmp_path, config_path=config_path,
        default_restrict_to_workspace=True, runtime_model_name=None,
        runtime_surface="browser", runtime_capabilities_overrides=None, mcp_reload=provider.reload,
        mcp_apply_proxy=provider.apply_proxy, mcp_runtime_snapshot=provider.runtime_snapshot,
    )
    connection = SimpleNamespace(
        remote_address=("127.0.0.1", 12345),
        request=Request("/", Headers({"Host": "127.0.0.1:8765"})),
    )
    path = "/api/settings/mcp-presets"
    headers = Headers({"Authorization": f"Bearer {gateway.tokens.issue_api_token(300)}"})

    async def read():
        response = await gateway.http.dispatch(connection, Request(path, headers))
        assert response.status_code == 200
        assert b"proxy-secret" not in response.body
        payload = json.loads(response.body)
        assert payload["requires_restart"] is False
        return next(row for row in payload["presets"] if row["name"] == "team-docs")

    async def save():
        response = await asyncio.wait_for(gateway.http.dispatch_webui_mutation(
            connection, "settings.mcp.proxy", {"name": "team-docs", "use_proxy": str(use_proxy).lower()},
        ), timeout=2)
        assert response.status_code == 200
        payload = response.result
        assert payload["requires_restart"] is False
        row = next(row for row in payload["presets"] if row["name"] == "team-docs")
        assert row["use_proxy"] is use_proxy
        return row["proxy_apply_status"]

    async def wait_status(expected):
        async with asyncio.timeout(2):
            while (await read()).get("proxy_apply_status") != expected:
                await asyncio.sleep(0)

    try:
        http_response = await gateway.http.dispatch(connection, Request(path + "/proxy", Headers()))
        assert http_response.status_code == 405
        assert "proxy_apply_status" not in await read()
        assert await save() == "applying"
        assert load_config(config_path).tools.mcp_servers["team-docs"] == original.model_copy(update={"use_proxy": use_proxy})
        await wait_status("applying")
        handshake.set()
        await wait_status("failed")
        fail = False
        assert await save() == "applying"
        await wait_status("applied")
        assert storage.has_credentials() is True
        assert attempts == [["team-docs"], ["team-docs"]]
        saved = load_config(config_path)
        saved.network.proxy = "http://different.example:8080"
        save_config(saved, config_path)
        assert (await read())["proxy_apply_status"] == ("failed" if use_proxy else "applied")
        assert len(attempts) == 2

        await provider.aclose()
        response = await gateway.http.dispatch_webui_mutation(
            connection, "settings.mcp.proxy", {"name": "team-docs", "use_proxy": str(not use_proxy).lower()},
        )
        assert response.status_code == 200
        assert response.result["last_action"]["ok"] is False
        row = next(row for row in response.result["presets"] if row["name"] == "team-docs")
        assert row["use_proxy"] == (await read())["use_proxy"] == (not use_proxy)
    finally:
        await provider.aclose()
        await gateway.http.settings_routes.close()


@pytest.mark.asyncio
async def test_usage_query_supports_lazy_details_and_conditional_compressed_responses(monkeypatch):
    calls = []
    payload = {"days": [{"date": "2026-06-03", "total_tokens": 12}] * 100, "revision": "overview"}

    def usage_payload(**kwargs):
        calls.append(kwargs["details"])
        return {**payload, "revision": "models" if kwargs["details"] else "overview"}

    monkeypatch.setattr("nanobot.webui.settings_routes.settings_usage_payload", usage_payload)
    router = _router()
    path = "/api/settings/usage"
    request = SimpleNamespace(path=path, headers=Headers({"Accept-Encoding": "gzip"}))
    first = await router.dispatch(None, request, path)
    assert first.status_code == 200
    assert first.headers["Content-Encoding"] == "gzip"
    assert json.loads(gzip.decompress(first.body)) == payload
    assert first.headers["ETag"] == 'W/"overview"'
    request.headers["If-None-Match"] = first.headers["ETag"]
    unchanged = await router.dispatch(None, request, path)
    assert unchanged.status_code == 304
    assert unchanged.body == b""
    request.path = f"{path}?details=true"
    detailed = await router.dispatch(None, request, path)
    assert detailed.status_code == 200
    assert detailed.headers["ETag"] == 'W/"models"'
    assert calls == [False, False, True]
    request.path = f"{path}?details=invalid"
    assert (await router.dispatch(None, request, path)).status_code == 400
    unauthorized = _router(authorized=False)
    assert (await unauthorized.dispatch(None, request, path)).status_code == 401


async def test_restart_reasons_follow_fields_across_forms_and_mcp_recovery(tmp_path):
    from nanobot.config.loader import save_config
    from nanobot.config.schema import Config

    config = Config.model_validate({"tools": {"mcpServers": {"demo": {"command": "fixture-not-executed"}}}})
    path = tmp_path / "config.json"
    save_config(config, path)
    router = _router(config_path=path, mcp_reload=AsyncMock(side_effect=[
        {"ok": False, "requires_restart": True}, {"ok": True, "requires_restart": False},
    ]))

    async def save(route, values):
        response = await _mutate(router, _mutation_request("/api/settings/" + route, values))
        assert response.status_code == 200, response
        return response.result["restart_required_reasons"]

    cold = "gateway.port"
    hint = "agents.defaults.tool_hint_max_length"
    assert await save("runtime-config/update", {"values": {cold: 19001, hint: 38}}) == [hint, cold]
    assert await save("update", {"tool_hint_max_length": config.agents.defaults.tool_hint_max_length}) == [cold]
    assert await save("mcp-presets/tools", {"name": "demo", "enabled_tools": ["read"]}) == [cold, "mcp"]
    assert await save("mcp-presets/tools", {"name": "demo", "enabled_tools": ["list"]}) == [cold]
    assert await save("runtime-config/update", {"values": {cold: config.gateway.port}}) == []


async def test_mcp_proxy_mutation_requires_runtime_and_resolvable_target(tmp_path, monkeypatch):
    from nanobot.config.loader import load_config, save_config
    from nanobot.config.schema import Config

    path = tmp_path / "config.json"
    config = Config.model_validate({
        "network": {"proxy": "http://proxy.example:8080"},
        "tools": {"mcpServers": {"docs": {"url": "https://docs.example/mcp", "headers": {"X-Key": "${DOCS_KEY}"}}}},
    })
    monkeypatch.delenv("DOCS_KEY", raising=False)
    save_config(config, path)
    request = _mutation_request("/api/settings/mcp-presets/proxy", {"name": "docs", "use_proxy": "true"})
    unsupported = _router(config_path=path)
    assert (await _mutate(unsupported, request)).status_code == 503
    apply_proxy = MagicMock()
    wired = _router(config_path=path, mcp_apply_proxy=apply_proxy)
    assert (await _mutate(wired, request)).status_code == 400
    assert load_config(path).tools.mcp_servers["docs"].use_proxy is False
    apply_proxy.assert_not_called()
