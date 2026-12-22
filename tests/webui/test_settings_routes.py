from __future__ import annotations

import asyncio
import gzip
import json
import subprocess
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
from nanobot.webui.settings_apply import SettingsApplyState
from nanobot.webui.settings_contracts import MutationParams
from nanobot.webui.settings_routes import (
    _SETTINGS_MUTATION_PATHS,
    _SETTINGS_READ_ROUTES,
    _SETTINGS_ROUTES,
    _SETTINGS_WS_ROUTES,
    WebUISettingsRouter,
)
from nanobot.webui.settings_services import WebUISettingsServices


def _router(
    *,
    authorized: bool = True,
    config_path: Path | None = None,
    apply_state: SettingsApplyState | None = None,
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
            apply_state=apply_state,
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


@pytest.mark.asyncio
@pytest.mark.parametrize("same_feature", [False, True])
async def test_concurrent_feature_actions_serialize_installation_without_blocking_config(
    tmp_path, monkeypatch, same_feature,
) -> None:
    import nanobot.optional_features as optional_features
    from nanobot.config.loader import load_config, save_config
    from nanobot.config.schema import Config

    config_path = tmp_path / "config.json"
    workspace = str(tmp_path / "persisted-workspace")
    save_config(Config.model_validate({
        "agents": {"defaults": {"workspace": workspace}},
        "providers": {"custom": {"apiKey": "${INSTALL_TEST_KEY}"}},
        "channels": {"matrix": {"enabled": False}, "slack": {"enabled": False}},
    }), config_path)
    names = {"matrix"} if same_feature else {"matrix", "slack"}
    installed: set[str] = set()
    state_lock = threading.Lock()
    entered = threading.Event()
    release = threading.Event()
    overlapped = threading.Event()
    calls: list[str] = []
    active = 0
    maximum = 0
    extra_installed = optional_features.extra_installed

    def available(name, dependencies):
        if name in names:
            with state_lock:
                return name in installed
        return extra_installed(name, dependencies)

    def installer(argv, **_kwargs):
        nonlocal active, maximum
        assert argv[1:4] == ["-m", "pip", "install"]
        name = "matrix" if any("matrix-nio" in arg for arg in argv) else "slack"
        assert name in names
        with state_lock:
            calls.append(name)
            active += 1
            maximum = max(maximum, active)
            if active > 1:
                overlapped.set()
        entered.set()
        assert release.wait(10)
        with state_lock:
            installed.add(name)
            active -= 1
        return subprocess.CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr(optional_features, "extra_installed", available)
    monkeypatch.setattr(optional_features.subprocess, "run", installer)
    router = _router(config_path=config_path)
    connection = SimpleNamespace(remote_address=("127.0.0.1", 47561))
    path = "/api/settings/nanobot-features/enable"

    async def local_request(route, payload):
        action, params = _mutation_request(route, payload)
        return await router.dispatch_mutation(connection, Headers({"Host": "127.0.0.1"}), action, params)

    tasks = [asyncio.create_task(local_request(path, {"name": "matrix"}))]
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        second_name = "matrix" if same_feature else "slack"
        tasks.append(asyncio.create_task(local_request(path, {"name": second_name, "install_only": True})))
        update_path = "/api/settings/runtime-config/update"
        update_response = await asyncio.wait_for(
            local_request(update_path, {"values": {"agents.defaults.max_tool_iterations": 37}}), timeout=5,
        )
        assert update_response is not None and update_response.status_code == 200
        observed_overlap = await asyncio.to_thread(overlapped.wait, 0.5)
    finally:
        release.set()
        try:
            responses = await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=10)
        finally:
            await router.close()
    assert all(
        not isinstance(response, BaseException) and response is not None and response.status_code == 200
        for response in responses
    )
    assert not observed_overlap
    assert maximum == 1
    assert calls == (["matrix"] if same_feature else ["matrix", "slack"])
    persisted = load_config(config_path)
    assert persisted.channels.matrix["enabled"] is True
    assert persisted.channels.slack["enabled"] is False
    assert persisted.agents.defaults.max_tool_iterations == 37
    assert persisted.agents.defaults.workspace == workspace
    assert persisted.providers.custom.api_key == "${INSTALL_TEST_KEY}"


@pytest.mark.asyncio
async def test_privileged_system_mutations_enforce_websocket_permission_and_serialization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    sandbox_dir = tmp_path / "sandbox"
    sandbox_dir.mkdir()
    sandbox_path = "/api/settings/sandbox/check"
    router = _router(config_path=sandbox_dir / "config.json")
    response = await router.dispatch(None, SimpleNamespace(path=sandbox_path, headers=Headers()), sandbox_path)
    assert response.status_code == 405
    started, release = asyncio.Event(), asyncio.Event()

    async def probe(config, workspace):
        started.set()
        await release.wait()
        return {"state": "passed", "reason": "", "launcher": "/usr/bin/bwrap", "revision": "test", "supported_backend": "bwrap"}

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.settings_system.check_sandbox", probe)
        first = asyncio.create_task(_mutate(router, _mutation_request(sandbox_path, {})))
        await asyncio.wait_for(started.wait(), 2)
        try:
            assert (await _mutate(router, _mutation_request(sandbox_path, {}))).status_code == 409
        finally:
            release.set()
        assert (await first).status_code == 200
        assert (await _mutate(router, _mutation_request(sandbox_path, {}))).status_code == 200

    update_dir = tmp_path / "update"
    update_dir.mkdir()
    router = _router(config_path=update_dir / "config.json")
    update_path = "/api/settings/nanobot-update/job/prepare"
    request = SimpleNamespace(path=update_path, headers=Headers())
    assert (await router.dispatch(None, request, update_path)).status_code == 405
    assert (await _mutate(router, _mutation_request(update_path, {}))).status_code == 403
    with monkeypatch.context() as mp:
        mp.setattr(router._system, "allow_feature_package_install", lambda _: True)
        assert (await _mutate(router, _mutation_request(update_path, {"id": "invalid"}))).status_code == 400
        router._runtime_surface = "native"
        assert (await _mutate(router, _mutation_request(update_path, {}))).status_code == 409

    mutation_path = "/api/settings/provider/update"
    get_request = SimpleNamespace(
        path=f"{mutation_path}?provider=openrouter&api_key=must-not-run",
        headers=Headers(),
    )
    denied = await _router().dispatch(None, get_request, mutation_path)
    assert denied is not None
    assert denied.status_code == 405
    assert json.loads(denied.body) == {
        "error": "WebUI mutations require an authenticated WebSocket"
    }


@pytest.mark.asyncio
async def test_provider_oauth_lifecycle_retains_admission_and_reads_completion_payload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import nanobot.providers.openai_codex_oauth as oauth

    for finish in ("cancel", "logout", "shutdown"):
        case_dir = tmp_path / f"login_{finish}"
        case_dir.mkdir()
        router = _router(config_path=case_dir / "config.json")
        stopping, release = threading.Event(), threading.Event()
        saved: list[object] = []

        def login(*, on_authorization, cancelled, persist, _stopping=stopping, _release=release, **_kwargs):
            assert persist is False
            on_authorization("https://github.com/login/device", "FIXTURE", 60)
            assert cancelled.wait(3)
            _stopping.set()
            assert _release.wait(3)
            return SimpleNamespace(access="late-fixture-token")

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.providers.github_copilot_oauth.login_github_copilot", login)
            mp.setattr("nanobot.providers.github_copilot_provider.get_storage", lambda d=case_dir, s=saved: SimpleNamespace(
                get_token_path=lambda: d / "copilot.json", save=s.append,
            ))
            mp.setattr("nanobot.webui.settings_api.settings_payload", lambda **_: {})
            path = "/api/settings/provider/oauth-login"
            response = await _mutate(router, _mutation_request(path, {"provider": "github_copilot"}))
            assert response.status_code == 200, finish
            payload = response.result
            with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
                pytest.fail(f"[{finish}] The authorization prompt still has a live worker")
            try:
                if finish == "shutdown":
                    shutdown = asyncio.create_task(router.close())
                    assert await asyncio.to_thread(stopping.wait, 1)
                    shutdown.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await shutdown
                else:
                    finish_path = (
                        "/api/settings/provider/oauth-logout" if finish == "logout"
                        else "/api/settings/provider/oauth-login/complete"
                    )
                    response = await _mutate(router, _mutation_request(finish_path, {
                        "provider": "github_copilot", "flow_id": payload["flow_id"], "cancel": "true",
                    }))
                    assert response.status_code == 200, finish
                    assert await asyncio.to_thread(stopping.wait, 1)
                assert router.settings.oauth_flows.get("github_copilot", payload["flow_id"]) is None
                with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
                    pytest.fail(f"[{finish}] Removing a login or cancelling its close awaiter cannot forget the thread")
            finally:
                release.set()
                await router.close()
            assert saved == [], finish
            assert not router.settings.oauth_flows.has_pending_work, finish
            with router.bus.admission.pause_if_idle(lambda: False):
                pass

    codex_dir = tmp_path / "codex_failed"
    codex_dir.mkdir()
    router = _router(config_path=codex_dir / "config.json")
    entered, release = threading.Event(), threading.Event()
    target = codex_dir / "codex.json"

    def codex_login(*, storage, **_kwargs):
        entered.set()
        assert release.wait(3)
        storage.save(SimpleNamespace(access="late-fixture-token"))

    with monkeypatch.context() as mp:
        mp.setenv("OAUTH_CLI_KIT_TOKEN_PATH", str(target))
        mp.setattr(oauth, "_AUTHORIZATION_URL_TIMEOUT_S", 0.02)
        mp.setattr(oauth, "login_oauth_interactive", codex_login)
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

    for provider, authorization_response in (
        ("xai_grok", "secret"),
        ("openai_codex", "http://localhost:1455/auth/callback?code=secret&state=test"),
    ):
        captured: dict[str, object] = {}

        def complete(
            _self, query,
            authorization_response=None,
            *,
            oauth_flows=None,
            _provider=provider,
            _captured=captured,
        ):
            _captured.update(query=query, authorization_response=authorization_response)
            return {
                "status": "pending",
                "provider": _provider,
                "flow_id": "flow-123",
            }

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.webui.settings_api.SettingsOperations.oauth_complete", complete)
            request = _mutation_request(
                "/api/settings/provider/oauth-login/complete",
                {
                    "provider": provider,
                    "flow_id": "flow-123",
                    "authorization_response": authorization_response,
                },
            )
            response = await _mutate(_router(), request)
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


@pytest.mark.asyncio
async def test_channel_connector_lifecycle_blocks_maintenance_until_confirmed_cleanup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    router = _router()
    closed = False

    class IdleConnector:
        has_pending_work = False

        async def handle(self, action, query):
            return {}

        async def close(self) -> None:
            nonlocal closed
            closed = True

    router._system._channel_connectors["whatsapp"] = IdleConnector()
    await router.close()
    assert closed is True
    assert router._system._channel_connectors == {}

    for close_fails in (False, True):
        case_dir = tmp_path / f"connector_{close_fails}"
        case_dir.mkdir()
        cleanup_started, allow_cleanup = asyncio.Event(), asyncio.Event()
        should_fail = close_fails

        class PendingConnector:
            has_pending_work = True

            async def handle(self, action, query):
                return {"status": "pending", "session_id": "test"}

            async def close(self):
                cleanup_started.set()
                await allow_cleanup.wait()
                if should_fail:
                    raise RuntimeError("native writer has not stopped")
                self.has_pending_work = False

        connector = PendingConnector()
        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.webui.settings_routes.load_channel_plugin",
                lambda _, c=connector: SimpleNamespace(load_connector=lambda: c),
            )
            router = _router(config_path=case_dir / "config.json")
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
                should_fail = False
                await router.close()
            assert router._system._channel_connectors == {}
            with router.bus.admission.pause_if_idle(lambda: False):
                pass

    legacy_dir = tmp_path / "legacy_connector"
    legacy_dir.mkdir()
    legacy_connector = SimpleNamespace(handle=AsyncMock(return_value={"status": "pending"}))
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.webui.settings_routes.load_channel_plugin",
            lambda _: SimpleNamespace(load_connector=lambda: legacy_connector),
        )
        router = _router(config_path=legacy_dir / "config.json")
        response = await _mutate(router, _mutation_request("/api/settings/channels/custom/connect/start", {}))
        assert response.status_code == 200
        await router.close()
        with pytest.raises(RuntimeBusyError), router.bus.admission.pause_if_idle(lambda: False):
            pytest.fail("An untracked extension must not be assumed idle")


@pytest.mark.asyncio
async def test_mcp_oauth_start_activates_resolved_policy_without_unrelated_credentials(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.config.loader import save_config
    from nanobot.config.schema import Config
    from nanobot.security.network import validate_url_target

    monkeypatch.setattr("nanobot.security.network._allowed_networks", [])
    monkeypatch.setenv("NANOBOT_TEST_OAUTH_CIDR", "10.0.0.0/8")
    monkeypatch.delenv("NANOBOT_TEST_OAUTH_UNRELATED_KEY", raising=False)
    config = Config()
    config.tools.ssrf_whitelist = ["${NANOBOT_TEST_OAUTH_CIDR}"]
    config.providers.openai.api_key = "${NANOBOT_TEST_OAUTH_UNRELATED_KEY}"
    config.tools.mcp_servers["demo"] = MCPServerConfig(
        type="streamableHttp", auth="oauth", url="http://10.23.45.67/mcp",
    )
    config_path = tmp_path / "config.json"
    save_config(config, config_path)
    before = config_path.read_bytes()
    accepted: list[bool] = []

    async def connect(servers, _registry, *, oauth_handlers, network):
        accepted.append(validate_url_target(servers["demo"].url)[0])
        return {}

    monkeypatch.setattr("nanobot.webui.mcp_oauth_api.connect_mcp_servers", connect)
    router = _router(config_path=config_path)
    request = _mutation_request("/api/settings/mcp-oauth/start", {"name": "demo"})
    try:
        response = await _mutate(router, request)
        assert response.status_code == 200
        assert accepted == [True]
        assert config_path.read_bytes() == before

        monkeypatch.delenv("NANOBOT_TEST_OAUTH_CIDR")
        failed = await _mutate(router, request)
        assert failed.status_code == 500
        assert failed.message == "MCP OAuth start failed"
        assert accepted == [True]
        assert validate_url_target("http://10.23.45.67/mcp")[0]
    finally:
        await router.close()


@pytest.mark.asyncio
async def test_mcp_oauth_flow_callback_completion_proxy_flag_and_shutdown(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.config.loader import load_config

    shutdown_dir = tmp_path / "oauth_shutdown"
    shutdown_dir.mkdir()
    oauth_cfg = MCPServerConfig(type="streamableHttp", auth="oauth", url="https://mcp.example/mcp")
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

    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.webui.settings_routes.materialize_mcp_oauth_server",
            lambda _config, _query: ("linear", oauth_cfg, NetworkConfig()),
        )
        mp.setattr("nanobot.webui.mcp_oauth_api.validate_url_target", lambda _: (True, ""))
        mp.setattr("nanobot.webui.mcp_oauth_api.connect_mcp_servers", connect)
        router = _router(config_path=shutdown_dir / "config.json")
        response = await _mutate(router, _mutation_request("/api/settings/mcp-oauth/start", {"name": "linear"}))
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

    xmind_cfg = SimpleNamespace(type="streamableHttp", auth="oauth", url="https://app.xmind.com/api/mcp")
    network = SimpleNamespace(proxy="http://shared.example:8080")
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.webui.settings_routes.materialize_mcp_oauth_server",
            lambda _config, _query: ("xmind", xmind_cfg, network),
        )
        router = _router()
        start = AsyncMock(return_value={
            "status": "authorization_required",
            "flow_id": "flow-123",
            "name": "xmind",
            "authorization_url": "https://xmind.example/authorize?state=state-123",
        })
        router._mcp_oauth = SimpleNamespace(start=start)
        request = _mutation_request("/api/settings/mcp-oauth/start", {"name": "xmind"})
        response = await _mutate(router, request)
        assert response is not None
        assert response.status_code == 200
        assert response.result["flow_id"] == "flow-123"
        start.assert_awaited_once_with(
            "xmind",
            xmind_cfg,
            "https://gateway.example/auth/mcp/callback",
            reload_mcp=ANY,
            network=network,
            reset_credentials=False,
            ssrf_whitelist=[],
        )

        failed = _router()
        failed._mcp_oauth = SimpleNamespace(start=AsyncMock(side_effect=RuntimeError("upstream secret response")))
        failed_response = await _mutate(failed, request)
        assert failed_response is not None
        assert failed_response.status_code == 500
        assert failed_response.message == "MCP OAuth start failed"

    cb_router = _router(authorized=False)
    submit_cb = MagicMock(return_value="xmind")
    cb_router._mcp_oauth = SimpleNamespace(submit_callback=submit_cb)
    cb_request = SimpleNamespace(
        path="/auth/mcp/callback?code=oauth-code&state=state-123",
        headers=Headers(),
    )
    cb_response = await cb_router.dispatch(None, cb_request, "/auth/mcp/callback")
    assert cb_response is not None
    assert cb_response.status_code == 200
    assert cb_response.headers["Content-Type"] == "text/html; charset=utf-8"
    assert cb_response.headers["Cache-Control"] == "no-store"
    assert "frame-ancestors 'none'" in cb_response.headers["Content-Security-Policy"]
    assert b"window.close" in cb_response.body
    assert b'<html lang="en">' in cb_response.body
    assert b"Authorization received" in cb_response.body
    assert b"oauth-code" not in cb_response.body
    submit_cb.assert_called_once_with(state="state-123", code="oauth-code", error=None)

    callback_url = "http://127.0.0.1:8765/auth/mcp/callback?code=oauth-code&state=state-123"
    manual_router = _router()
    submit_url = MagicMock(
        return_value={
            "flow_id": "flow-123",
            "name": "linear",
            "status": "connecting",
            "expires_in": 299,
            "completion_input": "callback_url",
        }
    )
    manual_router._mcp_oauth = SimpleNamespace(submit_callback_url=submit_url)
    manual_response = await _mutate(
        manual_router,
        _mutation_request("/api/settings/mcp-oauth/complete", {"flow_id": "flow-123", "callback_url": callback_url}),
    )
    assert manual_response is not None
    assert manual_response.status_code == 200
    assert manual_response.result["status"] == "connecting"
    assert "oauth-code" not in json.dumps(manual_response.result)
    submit_url.assert_called_once_with(flow_id="flow-123", callback_url=callback_url)

    proxy_dir = tmp_path / "oauth_first_proxy"
    proxy_dir.mkdir()
    config_path = proxy_dir / "config.json"
    config_path.write_text(json.dumps({
        "network": {"proxy": "http://shared.example:8080"},
        "agents": {"defaults": {"workspace": str(proxy_dir / "workspace")}},
    }), encoding="utf-8")
    proxy_router = _router(config_path=config_path)
    captured: dict[str, object] = {}

    async def start_with_proxy(name, cfg, redirect_uri, *, reload_mcp, network, reset_credentials, ssrf_whitelist):
        saved = load_config(config_path)
        assert name == "xmind"
        assert cfg.auth == "oauth"
        assert cfg.use_proxy is True
        assert saved.tools.mcp_servers[name].use_proxy is True
        assert network == saved.network
        captured["network"] = network.proxy
        return {"status": "authorization_required", "name": name, "flow_id": "first-flow"}

    proxy_router._mcp_oauth = SimpleNamespace(start=start_with_proxy)
    proxy_response = await _mutate(
        proxy_router,
        _mutation_request("/api/settings/mcp-oauth/start", {"name": "xmind", "use_proxy": True}),
    )
    assert proxy_response is not None
    assert proxy_response.status_code == 200
    assert proxy_response.result["flow_id"] == "first-flow"
    assert captured == {"network": "http://shared.example:8080"}


@pytest.mark.asyncio
async def test_mcp_list_reload_and_proxy_validation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.config.loader import load_config, save_config
    from nanobot.config.schema import Config

    list_dir = tmp_path / "mcp_list"
    list_dir.mkdir()
    config_path = list_dir / "config.json"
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

    router = _router(config_path=config_path, mcp_runtime_snapshot=runtime_snapshot)
    request = SimpleNamespace(path="/api/settings/mcp-presets", headers=Headers())
    response = await router.dispatch(None, request, "/api/settings/mcp-presets")
    assert response is not None
    assert response.status_code == 200
    payload = json.loads(response.body)
    row = next(item for item in payload["presets"] if item["name"] == "team-docs")
    assert row["status"] == "configured"
    assert row["runtime_status"] == "failed"
    assert b'"runtime_status": "failed"' in response.body
    assert snapshot_calls == 1

    started = asyncio.Event()

    async def reload_mcp() -> dict[str, object]:
        started.set()
        await asyncio.Event().wait()
        return {"ok": True}

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.settings_routes._MCP_RELOAD_TIMEOUT_SECONDS", 0.01)
        result = await _router(mcp_reload=reload_mcp)._reload_mcp_runtime()
        assert started.is_set()
        assert result == {
            "ok": False,
            "message": "MCP hot reload timed out. Restart nanobot to pick up changes.",
            "requires_restart": True,
        }

    proxy_dir = tmp_path / "mcp_proxy_guard"
    proxy_dir.mkdir()
    proxy_config_path = proxy_dir / "config.json"
    config = Config.model_validate({
        "network": {"proxy": "http://proxy.example:8080"},
        "tools": {"mcpServers": {"docs": {"url": "https://docs.example/mcp", "headers": {"X-Key": "${DOCS_KEY}"}}}},
    })
    with monkeypatch.context() as mp:
        mp.delenv("DOCS_KEY", raising=False)
        save_config(config, proxy_config_path)
        proxy_req = _mutation_request("/api/settings/mcp-presets/proxy", {"name": "docs", "use_proxy": "true"})
        assert (await _mutate(_router(config_path=proxy_config_path), proxy_req)).status_code == 503
        apply_proxy = MagicMock()
        wired = _router(config_path=proxy_config_path, mcp_apply_proxy=apply_proxy)
        assert (await _mutate(wired, proxy_req)).status_code == 400
        assert load_config(proxy_config_path).tools.mcp_servers["docs"].use_proxy is False
        apply_proxy.assert_not_called()


@pytest.mark.asyncio
async def test_mcp_proxy_mutation_persists_reloads_and_keeps_oauth_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from mcp.shared.auth import OAuthToken
    from websockets.http11 import Request

    from nanobot.agent.tools.mcp import MCPProvider
    from nanobot.agent.tools.mcp_metadata import mcp_connection_target
    from nanobot.agent.tools.mcp_oauth import MCPOAuthStorage
    from nanobot.agent.tools.registry import ToolRegistry
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.config.loader import load_config, save_config
    from nanobot.config.schema import Config
    from nanobot.webui.gateway_services import build_gateway_services

    for use_proxy in (True, False):
        case_dir = tmp_path / f"proxy_{use_proxy}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.agent.tools.mcp_oauth.get_data_dir", lambda d=case_dir: d)
            config_path = case_dir / "config.json"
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

            attempts: list[list[str]] = []
            handshake = asyncio.Event()
            fail = True

            def load_servers(p=config_path):
                saved = load_config(p)
                return saved.tools.mcp_servers, saved.network

            async def connect(servers, _registry, *, network, _attempts=attempts, _handshake=handshake):
                cfg = servers["team-docs"]
                _attempts.append(list(servers))
                await _handshake.wait()
                if fail:
                    return {}
                return {"team-docs": SimpleNamespace(
                    active_target=mcp_connection_target(cfg, network.resolve_proxy(cfg.use_proxy)),
                    icons=[], aclose=AsyncMock(),
                )}

            mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", connect)
            config.tools.mcp_servers["unrelated"] = MCPServerConfig(command="not-run")
            config.network.proxy = "http://demo:proxy-secret@proxy.example:8080"
            save_config(config, config_path)
            provider = MCPProvider.from_config(config, ToolRegistry(), server_loader=load_servers)
            gateway = build_gateway_services(
                config=WebSocketConfig(), bus=MessageBus(), session_manager=None,
                static_dist_path=None, workspace_path=case_dir, config_path=config_path,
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
async def test_read_queries_offload_from_event_loop_and_support_caching(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calling_thread = threading.get_ident()

    usage_threads: list[int] = []
    with monkeypatch.context() as mp:
        def usage_payload(_self, **_kwargs):
            usage_threads.append(threading.get_ident())
            return {"days": []}

        mp.setattr("nanobot.webui.settings_api.SettingsOperations.usage_payload", usage_payload)
        req = SimpleNamespace(
            path="/api/settings/usage?details=true",
            headers=Headers([("Accept-Encoding", "br"), ("Accept-Encoding", "gzip")]),
        )
        resp = await _router().dispatch(None, req, "/api/settings/usage")
        assert resp is not None and resp.status_code == 200
        assert json.loads(resp.body) == {"days": []}
        assert usage_threads and usage_threads[0] != calling_thread

    settings_threads: list[int] = []
    router = _router()
    with monkeypatch.context() as mp:
        def settings_response():
            settings_threads.append(threading.get_ident())
            return http_json_response({"ok": True})

        mp.setattr(router, "_handle_settings", settings_response)
        req = SimpleNamespace(path="/api/settings", headers=Headers())
        resp = await router.dispatch(None, req, req.path)
        assert resp is not None and resp.status_code == 200
        assert settings_threads and settings_threads[0] != calling_thread

    calls: list[bool] = []
    payload = {"days": [{"date": "2026-06-03", "total_tokens": 12}] * 100, "revision": "overview"}
    with monkeypatch.context() as mp:
        def cached_usage(_self, **kwargs):
            calls.append(kwargs["details"])
            return {**payload, "revision": "models" if kwargs["details"] else "overview"}

        mp.setattr("nanobot.webui.settings_api.SettingsOperations.usage_payload", cached_usage)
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
        assert (await _router(authorized=False).dispatch(None, request, path)).status_code == 401


@pytest.mark.asyncio
async def test_automatic_model_api_read_resolves_drafts_without_saving_or_probing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.config.loader import save_config
    from nanobot.config.schema import Config

    def unexpected_client(*_args, **_kwargs):
        pytest.fail("API resolution must not construct an HTTP client")

    monkeypatch.setattr("httpx.Client", unexpected_client)
    monkeypatch.setattr("httpx.AsyncClient", unexpected_client)

    cases = (
        ("openai", "gpt-4o", "", "chat_completions"),
        ("openai", "gpt-4o", "high", "responses"),
        ("tenant", "gpt-6-luna", "high", "chat_completions"),
        ("openai_codex", "gpt-6-astra", "", "responses"),
    )
    for index, (provider, model, effort, expected) in enumerate(cases):
        case_dir = tmp_path / f"case_{index}"
        case_dir.mkdir()
        config_path = case_dir / "config.json"
        save_config(Config.model_validate({"providers": {
            "openai": {"apiKey": "fixture"},
            "tenant": {"apiBase": "https://tenant.test/v1"},
        }}), config_path)
        before = config_path.read_bytes()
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
async def test_delete_preset_keeps_dream_settings_in_sync(tmp_path: Path) -> None:
    from nanobot.config.live_settings import SettingsStore
    from nanobot.config.loader import load_config, save_config
    from nanobot.config.schema import Config, ModelPresetConfig

    path = tmp_path / "config.json"
    config = Config()
    config.model_presets = {name: ModelPresetConfig(model="gpt-4o-mini") for name in ("spare", "dream")}
    config.agents.defaults.dream.model_override = "dream"
    save_config(config, path)
    store = SettingsStore.from_defaults(config.agents.defaults)
    router = _router(config_path=path, apply_state=SettingsApplyState(config, store.apply_config))

    for name, expected in (("spare", "dream"), ("dream", None)):
        request = _mutation_request("/api/settings/model-configurations/delete", {"name": name})
        response = await _mutate(router, request)
        assert response.status_code == 200
        saved = load_config(path)
        assert name not in saved.model_presets
        assert saved.agents.defaults.dream.model_override == expected
        assert store.current.dream_model_preset == expected


@pytest.mark.asyncio
async def test_config_and_provider_mutations_refresh_live_runtime_and_guard_schema(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    routes = (
        ("/api/settings/update", "update_agent", {"model_preset": "Codex"}),
        ("/api/settings/model-configurations/create", "create_model", {"name": "Codex", "model": "openai-codex/gpt-5.6"}),
        ("/api/settings/model-configurations/delete", "delete_model", {"name": "spare"}),
        ("/api/settings/model-configurations/migrate", "migrate_models", {}),
        ("/api/settings/model-call-order/update", "update_call_order", {"order": ["backup"]}),
        ("/api/settings/provider/create", "create_provider", {"name": "team", "api_base": "https://llm.example/v1"}),
        ("/api/settings/provider/update", "update_provider", {"provider": "team", "api_base": "https://llm.example/v2"}),
    )
    for route_path, function_name, payload in routes:
        captured: dict[str, object] = {}
        refresh_runtime_config = MagicMock()

        def mutate(_self, query, *, _fn=function_name, _captured=captured):
            _captured["query"] = query
            return {"routed": _fn}

        with monkeypatch.context() as mp:
            mp.setattr(f"nanobot.webui.settings_api.SettingsOperations.{function_name}", mutate)
            response = await _mutate(
                _router(refresh_runtime_config=refresh_runtime_config),
                _mutation_request(route_path, payload),
            )
            assert response is not None, route_path
            assert response.status_code == 200, route_path
            assert response.result["routed"] == function_name
            assert captured["query"] == MutationParams(payload)
            refresh_runtime_config.assert_called_once_with()

    rename_model_preset = MagicMock(return_value=2)
    refresh_runtime_config = MagicMock()
    captured_update: dict[str, object] = {}

    def update(_self, query, *, rename_model_preset=None):
        captured_update.update(query=query, rename_model_preset=rename_model_preset)
        return {"updated": True}

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.settings_api.SettingsOperations.update_model", update)
        response = await _mutate(
            _router(rename_model_preset=rename_model_preset, refresh_runtime_config=refresh_runtime_config),
            _mutation_request("/api/settings/model-configurations/update", {"name": "openai", "new_name": "Codex"}),
        )
        assert response is not None and response.status_code == 200
        assert captured_update == {
            "query": MutationParams({"name": "openai", "new_name": "Codex"}),
            "rename_model_preset": rename_model_preset,
        }
        refresh_runtime_config.assert_called_once_with()

    case_dir = tmp_path / "older_client"
    case_dir.mkdir()
    config_path = case_dir / "config.json"
    before = '{"providers":{"openai":{"apiKey":"fixture","api":{"supportedApis":["responses"]}}}}'
    config_path.write_text(before, encoding="utf-8")
    refresh = MagicMock()
    router = _router(config_path=config_path, refresh_runtime_config=refresh)
    response = await _mutate(
        router,
        _mutation_request("/api/settings/provider/update", {"provider": "openai", "apiType": "auto", "apiBase": "https://example.test/v1"}),
    )
    assert response is not None and response.status_code == 400
    assert "Update the client" in response.message
    assert config_path.read_text(encoding="utf-8") == before
    refresh.assert_not_called()


@pytest.mark.asyncio
async def test_version_check_route_contract_auth_channel_status_and_owner(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.webui import settings_system

    stable_cases = (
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
    )
    for update_info, expected in stable_cases:
        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.webui.settings_routes.check_for_update",
                AsyncMock(return_value={"updateAvailable": update_info, "releaseStatus": {"state": "available" if update_info else "current"}}),
            )
            request = SimpleNamespace(path="/api/settings/version-check", headers=Headers())
            response = await _router().dispatch(None, request, request.path)
            assert response is not None and response.status_code == 200
            assert json.loads(response.body) == expected

    with monkeypatch.context() as mp:
        check = AsyncMock(side_effect=RuntimeError("upstream secret body"))
        mp.setattr("nanobot.webui.settings_routes.check_for_update", check)
        request = SimpleNamespace(path="/api/settings/version-check", headers=Headers())
        unauthorized = await _router(authorized=False).dispatch(None, request, request.path)
        assert unauthorized is not None and unauthorized.status_code == 401
        check.assert_not_called()

        failed = await _router().dispatch(None, request, request.path)
        assert failed is not None and failed.status_code == 500
        assert json.loads(failed.body) == {"error": "version check failed"}
        assert "upstream secret body" not in failed.body.decode()
        check.assert_awaited_once_with()

    for state in ("waiting_stable", "withdrawn", "unavailable", "publishing", "unsupported"):
        result = {"updateAvailable": None, "releaseStatus": {
            "channel": "stable", "revision": 2, "currentVersion": "0.3.7.dev42", "state": state,
        }}
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.webui.settings_routes.check_for_update", AsyncMock(return_value=result))
            request = SimpleNamespace(path="/api/settings/version-check", headers=Headers())
            router = _router()
            assert (await router.dispatch(None, request, request.path)).status_code == 409, state
            request.path += "?channel_status=1"
            response = await router.dispatch(None, request, "/api/settings/version-check")
            assert response.status_code == 200, state
            assert json.loads(response.body)["releaseStatus"] == result["releaseStatus"]
            assert response.headers["Cache-Control"] == "no-store"

    with monkeypatch.context() as mp:
        result = {"updateAvailable": None, "releaseStatus": {"state": "current"}}
        mp.setattr("nanobot.webui.settings_routes.check_for_update", AsyncMock(return_value=result))
        inspect_owner = MagicMock(return_value=SimpleNamespace(owner="pipx", records={}))
        mp.setattr(settings_system, "inspect_update_installation", inspect_owner)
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
async def test_restart_tracking_across_runtime_web_image_and_mcp_settings(tmp_path: Path, monkeypatch) -> None:
    from nanobot.config.loader import load_config, save_config
    from nanobot.config.schema import Config
    from nanobot.security.network import validate_url_target

    monkeypatch.setattr("nanobot.security.network._allowed_networks", [])

    runtime_path = "/api/settings/runtime-config/update"

    case_dir = tmp_path / "runtime_ws"
    case_dir.mkdir()
    config_path = case_dir / "config.json"
    router = _router(config_path=config_path)
    assert (await router.dispatch(None, SimpleNamespace(path=runtime_path, headers=Headers()), runtime_path)).status_code == 405
    assert not config_path.exists()
    assert (await _mutate(router, _mutation_request(runtime_path, {"values": {"channels.send_progress": False}}))).status_code == 400
    assert not config_path.exists()
    result = await _mutate(router, _mutation_request(runtime_path, {
        "values": {"tools.exec.timeout": 19, "agents.defaults.langfuse_enabled": False},
    }))
    assert result.status_code == 200
    saved = load_config(config_path)
    assert saved.tools.exec.timeout == 19
    assert saved.agents.defaults.langfuse_enabled is False
    assert result.result["runtime_config"]["tools.exec.timeout"] == 19
    assert result.result["runtime_config"]["agents.defaults.langfuse_enabled"] is False
    assert result.result["restart_required_sections"] == ["runtime"]
    refreshed = await router.dispatch(None, SimpleNamespace(path="/api/settings", headers=Headers()), "/api/settings")
    assert json.loads(refreshed.body)["restart_required_sections"] == ["runtime"]

    norefresh_dir = tmp_path / "runtime_no_refresh"
    norefresh_dir.mkdir()
    refresh = MagicMock()
    router = _router(config_path=norefresh_dir / "config.json", refresh_runtime_config=refresh)
    response = await _mutate(router, _mutation_request(runtime_path, {
        "values": {"agents.defaults.dream.enabled": False, "gateway.port": 19001},
    }))
    assert response.status_code == 200
    assert response.result["requires_restart"]
    refresh.assert_not_called()

    revert_dir = tmp_path / "runtime_revert"
    revert_dir.mkdir()
    router = _router(config_path=revert_dir / "config.json")
    config = router.settings.config.load()
    original_memory = config.agents.defaults.dream.enabled
    original_web = config.tools.web.enable

    async def update_runtime(values):
        resp = await _mutate(router, _mutation_request(runtime_path, {"values": values}))
        assert resp.status_code == 200
        return resp.result

    assert not (await update_runtime({"tools.ssrf_whitelist": ["10.0.0.0/8"]}))["requires_restart"]
    assert validate_url_target("http://10.23.45.67/api")[0]
    await update_runtime({"tools.ssrf_whitelist": []})
    assert not validate_url_target("http://10.23.45.67/api")[0]
    assert (await update_runtime({"agents.defaults.dream.enabled": not original_memory}))["requires_restart"]
    await update_runtime({"tools.web.enable": not original_web})
    assert (await update_runtime({"agents.defaults.dream.enabled": original_memory}))["requires_restart"]
    reverted = await update_runtime({"tools.web.enable": original_web})
    assert reverted["requires_restart"] is False
    assert reverted["restart_required_sections"] == []
    refreshed = await router.dispatch(None, SimpleNamespace(path="/api/settings", headers=Headers()), "/api/settings")
    assert json.loads(refreshed.body)["requires_restart"] is False

    web_dir = tmp_path / "web_revert"
    web_dir.mkdir()
    router = _router(config_path=web_dir / "config.json")
    config = router.settings.config.load()
    original_reader = config.tools.web.fetch.use_jina_reader
    original_port = config.gateway.port
    web_path = "/api/settings/web-search/update"
    first = await _mutate(router, _mutation_request(web_path, {
        "provider": "duckduckgo", "use_jina_reader": not original_reader,
    }))
    assert first.status_code == 200 and first.result["restart_required_sections"] == ["browser"]
    changed = await _mutate(router, _mutation_request(runtime_path, {"values": {"gateway.port": original_port + 1}}))
    assert changed.status_code == 200 and set(changed.result["restart_required_sections"]) == {"browser", "runtime"}
    restored = await _mutate(router, _mutation_request(web_path, {
        "provider": "duckduckgo", "use_jina_reader": original_reader,
    }))
    assert restored.status_code == 200 and restored.result["restart_required_sections"] == ["runtime"]
    refreshed = await router.dispatch(None, SimpleNamespace(path="/api/settings", headers=Headers()), "/api/settings")
    assert json.loads(refreshed.body)["restart_required_sections"] == ["runtime"]
    reverted = await _mutate(router, _mutation_request(runtime_path, {"values": {"gateway.port": original_port}}))
    assert reverted.status_code == 200 and reverted.result["restart_required_sections"] == []

    image_retry_dir = tmp_path / "image_retry"
    image_retry_dir.mkdir()
    reload_image = AsyncMock(side_effect=[{"ok": False}, {"ok": True}])
    router = _router(config_path=image_retry_dir / "config.json", image_generation_reload=reload_image)
    image_req = _mutation_request("/api/settings/image-generation/update", {"enabled": False, "model": "new-image"})
    first = await _mutate(router, image_req)
    assert first.result["hot_reload"]["ok"] is False
    assert first.result["restart_required_sections"] == ["image"]
    unrelated = await _mutate(router, _mutation_request(runtime_path, {"values": {"gateway.port": 19001}}))
    assert unrelated.result["restart_required_sections"] == ["image", "runtime"]
    reload_image.assert_awaited_once()
    retry = await _mutate(router, image_req)
    assert retry.result["hot_reload"]["ok"] is True
    assert retry.result["restart_required_reasons"] == ["gateway.port"]
    await _mutate(router, image_req)
    assert reload_image.await_count == 2

    for enabled in (False, True):
        img_dir = tmp_path / f"image_roundtrip_{enabled}"
        img_dir.mkdir()
        img_cfg = Config()
        img_cfg.providers.openrouter.api_key = "sk-test"
        img_cfg.tools.image_generation.enabled = enabled
        img_cfg_path = img_dir / "config.json"
        save_config(img_cfg, img_cfg_path)
        router = _router(
            config_path=img_cfg_path,
            image_generation_reload=AsyncMock(return_value={"ok": False, "requires_restart": True}),
        )
        router.logger.warning = MagicMock()
        img_path = "/api/settings/image-generation/update"
        changed = await _mutate(router, _mutation_request(img_path, {"enabled": not enabled}))
        assert changed.result["requires_restart"] is True
        reverted = await _mutate(router, _mutation_request(img_path, {"enabled": enabled}))
        assert reverted.result["requires_restart"] is False
        assert reverted.result["restart_required_sections"] == []

    cross_dir = tmp_path / "cross_forms"
    cross_dir.mkdir()
    cross_cfg = Config.model_validate({"tools": {"mcpServers": {"demo": {"command": "fixture-not-executed"}}}})
    cross_path = cross_dir / "config.json"
    save_config(cross_cfg, cross_path)
    router = _router(config_path=cross_path, mcp_reload=AsyncMock(side_effect=[
        {"ok": False, "requires_restart": True}, {"ok": True, "requires_restart": False},
    ]))

    async def save_form(route, values):
        resp = await _mutate(router, _mutation_request("/api/settings/" + route, values))
        assert resp.status_code == 200, resp
        return resp.result["restart_required_reasons"]

    cold = "gateway.port"
    hint = "agents.defaults.tool_hint_max_length"
    assert await save_form("runtime-config/update", {"values": {cold: 19001, hint: 38}}) == [hint, cold]
    assert await save_form("update", {"tool_hint_max_length": cross_cfg.agents.defaults.tool_hint_max_length}) == [cold]
    assert await save_form("mcp-presets/tools", {"name": "demo", "enabled_tools": ["read"]}) == [cold, "mcp"]
    assert await save_form("mcp-presets/tools", {"name": "demo", "enabled_tools": ["list"]}) == [cold]
    assert await save_form("runtime-config/update", {"values": {cold: cross_cfg.gateway.port}}) == []


@pytest.mark.asyncio
async def test_model_probe_route_enforces_ws_and_dispatches_probe(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.config.loader import save_config
    from nanobot.config.schema import Config

    cfg_path = tmp_path / "config.json"
    save_config(Config(), cfg_path)
    router = _router(config_path=cfg_path)

    resp = await router.dispatch(
        None,
        SimpleNamespace(path="/api/settings/model/probe", headers=Headers()),
        "/api/settings/model/probe",
    )
    assert resp.status_code == 405

    monkeypatch.setattr(
        "nanobot.webui.settings_routes.probe_model_reply",
        AsyncMock(return_value={"status": "ok", "message": "hello", "elapsed_seconds": 0.4}),
    )
    probe_res = await _mutate(
        router,
        _mutation_request("/api/settings/model/probe", {"provider": "openai", "model": "gpt-5"}),
    )
    assert probe_res.status_code == 200
    assert probe_res.result == {"status": "ok", "message": "hello", "elapsed_seconds": 0.4}


@pytest.mark.asyncio
async def test_provider_connection_test_is_websocket_only_and_does_not_save(tmp_path, monkeypatch):
    path = "/api/settings/provider/test"
    config_path = tmp_path / "config.json"
    config_path.write_text("{}")
    refresh = MagicMock()
    router = _router(config_path=config_path, refresh_runtime_config=refresh)
    response = await router.dispatch(None, SimpleNamespace(path=path, headers=Headers()), path)
    assert response.status_code == 405
    get = MagicMock(return_value=SimpleNamespace(status_code=401))
    monkeypatch.setattr("nanobot.webui.settings_api.httpx.get", get)
    result = await _mutate(router, _mutation_request(path, {
        "provider": "minimax", "apiBase": "https://api.minimax.cn/v1", "apiKey": "test-key",
    }))
    assert result.result is not None and result.result["status"] == "auth_error"
    assert get.call_args.args == ("https://api.minimax.cn/v1/models",)
    assert get.call_args.kwargs["headers"]["Authorization"] == "Bearer test-key"
    assert config_path.read_text() == "{}"
    refresh.assert_not_called()


@pytest.mark.asyncio
async def test_single_source_route_registries_and_native_json_mutations(tmp_path: Path) -> None:
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.config.loader import load_config, save_config
    from nanobot.config.schema import Config
    from nanobot.webui.gateway_services import build_gateway_services
    from nanobot.webui.ws_http import (
        _AUTOMATION_MUTATION_ACTIONS,
        _RECOVERY_MUTATION_ACTIONS,
        _REMOTE_MUTATION_ACTIONS,
        _STAR_PROMPT_MUTATION_ACTIONS,
        GatewayHTTPHandler,
    )

    assert set(_SETTINGS_READ_ROUTES) | set(_SETTINGS_MUTATION_PATHS) == set(_SETTINGS_ROUTES)
    assert set(_SETTINGS_READ_ROUTES).isdisjoint(_SETTINGS_MUTATION_PATHS)
    assert len(_SETTINGS_WS_ROUTES) == len(_SETTINGS_MUTATION_PATHS)
    for path, route in _SETTINGS_ROUTES.items():
        if route.mutation is None:
            assert WebUISettingsRouter.is_mutation_path(path) is False
        else:
            assert WebUISettingsRouter.is_mutation_path(path) is True
            assert _SETTINGS_WS_ROUTES[route.mutation] is route

    cfg_path = tmp_path / "config.json"
    cfg = Config.model_validate({
        "providers": {"openai": {"apiKey": "sk-test"}},
        "modelPresets": {
            "codex": {"provider": "openai_codex", "model": "openai-codex/gpt-6.2-sol"},
        },
    })
    save_config(cfg, cfg_path)
    gateway = build_gateway_services(
        config=WebSocketConfig(),
        bus=MessageBus(),
        session_manager=None,
        static_dist_path=None,
        workspace_path=tmp_path,
        config_path=cfg_path,
        default_restrict_to_workspace=True,
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
    )
    try:
        expected_static = {
            *(f"/api/webui/automations/{op.replace('_', '-')}" for op in _AUTOMATION_MUTATION_ACTIONS),
            *(f"/api/webui/recovery/{op}" for op in _RECOVERY_MUTATION_ACTIONS),
            *(f"/api/webui/star-prompt/{op}" for op in _STAR_PROMPT_MUTATION_ACTIONS),
            *(r.http_path for r in GatewayHTTPHandler._DIRECT_MUTATIONS.values() if r.http_path is not None),
        }
        assert GatewayHTTPHandler._STATIC_MUTATION_PATHS == expected_static
        for path in expected_static:
            assert gateway.http._is_webui_mutation_path(path) is True
        for op in _REMOTE_MUTATION_ACTIONS:
            assert gateway.http._is_webui_mutation_path(f"/api/remote-instances/{op}") is True
        for unknown_action in ("remote.nonexistent", "automation.nonexistent", "recovery.nonexistent", "star_prompt.nonexistent"):
            res = await gateway.http.dispatch_webui_mutation(None, unknown_action, {})
            assert res.status_code == 404, unknown_action

        created = await gateway.http.dispatch_webui_mutation(
            None,
            "settings.model_configuration.create",
            {
                "name": "FastNative",
                "provider": "openai",
                "model": "gpt-4.1",
                "max_tokens": 4096,
                "context_window_tokens": 128_000,
                "temperature": 0.25,
                "supports_images": False,
                "append_to_order": True,
                "include_usage": False,
            },
        )
        assert created.status_code == 200
        assert created.result is not None
        assert "usage" not in created.result
        saved = load_config(cfg_path)
        preset = saved.model_presets["FastNative"]
        assert (preset.max_tokens, preset.context_window_tokens, preset.temperature, preset.supports_images) == (
            4096, 128_000, 0.25, False,
        )
        assert saved.agents.defaults.model_preset == "FastNative"

        codex_false = await gateway.http.dispatch_webui_mutation(
            None,
            "settings.model_configuration.update",
            {"name": "codex", "codex_fast_mode": False, "include_usage": False},
        )
        assert codex_false.status_code == 200
        assert load_config(cfg_path).model_presets["codex"].codex_fast_mode is False

        bool_as_int = await gateway.http.dispatch_webui_mutation(
            None,
            "settings.model_configuration.update",
            {"name": "FastNative", "max_tokens": True},
        )
        assert bool_as_int.status_code == 400
        assert "max_tokens must be an integer" in (bool_as_int.message or "")
    finally:
        await gateway.http.settings_routes.close()
