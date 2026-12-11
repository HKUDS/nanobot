import asyncio
import json
import socket
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from pydantic import ValidationError
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.webui import remote_instances, remote_ssh
from nanobot.webui.client_contract import webui_contract
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.remote_instances import RemoteInstances
from nanobot.webui.remote_proxy import RemoteProxy
from nanobot.webui.remote_ssh import (
    RemoteError,
    RemoteProfile,
    open_tunnel,
    ssh_arguments,
    ssh_error,
)


def make_manager(tmp_path, name):
    case_dir = tmp_path / name
    case_dir.mkdir(parents=True, exist_ok=True)
    return RemoteInstances(case_dir)


async def save(manager, **values):
    result = await manager.action("save", {"profile": {"name": "Team", "host": "ubuntu@example.test", **values}})
    return result["id"]


def make_ssh(mp):
    tunnel = SimpleNamespace(active=True, error="", port=23455, pause=AsyncMock(), close=AsyncMock(), resume=MagicMock())
    proxy = SimpleNamespace(tunnel=tunnel, port=23456, origin="http://127.0.0.1:23456",
                            secret="local-capability", pause=tunnel.pause, close=tunnel.close,
                            resume=MagicMock())
    mp.setattr(RemoteProxy, "open", AsyncMock(return_value=proxy))
    probe = AsyncMock(return_value={"port": 8765, "secret": "private-webui-secret", "hostname": "team-host"})
    mp.setattr(remote_ssh, "probe", probe)
    mp.setattr(remote_ssh, "open_tunnel", AsyncMock(return_value=tunnel))
    state = {"status": 200, "identity": {"protocolVersion": 1, "gatewayId": "remote-one", "webui": webui_contract()}}
    requests = []

    def respond(request):
        requests.append(request.url.port)
        if request.url.path == "/webui/terminal":
            assert request.headers["X-Nanobot-Auth"] == "private-webui-secret"
            return httpx.Response(state["status"], json=state["identity"])
        raise AssertionError(f"A data-only host must not be asked for a frontend: {request.url.path}")

    real_client = httpx.AsyncClient
    mp.setattr(httpx, "AsyncClient", lambda **kwargs: real_client(transport=httpx.MockTransport(respond), **kwargs))
    return SimpleNamespace(tunnel=tunnel, proxy=proxy, probe=probe, state=state, client=real_client, requests=requests)


def make_gateway(tmp_path, name="gw"):
    gw_dir = tmp_path / name
    gw_dir.mkdir(parents=True, exist_ok=True)
    return build_gateway_services(
        config=WebSocketConfig(host="127.0.0.1"), bus=MagicMock(), session_manager=None,
        static_dist_path=None, workspace_path=gw_dir, config_path=gw_dir / "config.json",
        default_restrict_to_workspace=False, runtime_model_name=None,
        runtime_surface="browser", runtime_capabilities_overrides=None,
    )


def make_read_directory(gateway, manager, mp):
    mp.setattr(gateway.http, "remote_instances", manager)
    token = gateway.tokens.issue_api_token(60)
    connection = SimpleNamespace(remote_address=("127.0.0.1", 10000))

    async def read(query=""):
        request = Request("/api/remote-instances" + (f"?{query}" if query else ""), Headers({
            "Host": "127.0.0.1:8765", "Authorization": f"Bearer {token}",
        }))
        return await gateway.http.dispatch(connection, request)

    return read


async def setup_connected_hosts(manager, ssh, mp):
    first = await save(manager)
    await manager.action("connect", {"id": first})
    second = await save(manager, host="another-host")
    tunnel = SimpleNamespace(active=True, error="", port=23457, pause=AsyncMock(), close=AsyncMock())
    proxy = SimpleNamespace(tunnel=tunnel, port=23458, origin="http://127.0.0.1:23458",
                            secret="local-two", pause=tunnel.pause, close=tunnel.close)
    mp.setattr(remote_ssh, "open_tunnel", AsyncMock(return_value=tunnel))
    RemoteProxy.open.return_value = proxy
    ssh.state["identity"]["gatewayId"] = "remote-two"
    await manager.action("connect", {"id": second})
    ssh.state["identity"]["gatewayId"] = "remote-one"
    ssh.requests.clear()
    return first, second


@pytest.fixture
def gateway(tmp_path):
    return make_gateway(tmp_path, "fixture_gw")


async def test_profile_save_dedup_validation_and_corrupt_store(tmp_path, monkeypatch):
    # Save survives restart without credentials and rejects forbidden fields
    manager = make_manager(tmp_path, "restart")
    key = await save(manager)
    assert RemoteInstances(manager.path.parent).snapshot()["profiles"][0]["id"] == key
    assert "secret" not in manager.path.read_text()
    with pytest.raises(ValidationError):
        await save(manager, private_key="must-never-save")

    # Unchanged save allows retry without rewriting file or pausing live tunnel
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "unchanged_save")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        before = manager.path.read_bytes()
        result = await manager.action("save", {"id": key, "profile": {
            "name": "Team", "host": "ubuntu@example.test",
        }})
        assert result["id"] == key
        assert manager.path.read_bytes() == before
        ssh.tunnel.pause.assert_not_awaited()

    # Re-adding exact destination reuses entry without renaming or disconnecting
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "readd_exact")
        ssh = make_ssh(mp)
        key = await save(manager)
        before = manager.path.read_bytes()
        assert await save(manager, name="Another name") == key
        assert manager.path.read_bytes() == before
        await manager.action("connect", {"id": key})
        before = manager.path.read_bytes()
        live = manager.connections[key]
        assert await save(manager, name="Still the same instance") == key
        assert manager.path.read_bytes() == before
        assert manager.connections[key] is live
        ssh.tunnel.pause.assert_not_awaited()
        ssh.tunnel.close.assert_not_awaited()

    # Different destinations are not collapsed before connecting
    for i, change in enumerate([
        {"host": "another-alias"}, {"port": 2222}, {"identity_file": "/other/key"},
        {"runtime_user": "nanobot"}, {"ssh_config": "/other/config"},
        {"config_path": "/srv/another-bot/config.json"},
    ]):
        manager = make_manager(tmp_path, f"diff_dest_{i}")
        first = await save(manager)
        assert await save(manager, **change) != first, f"change={change!r}"
        assert len(manager.snapshot()["profiles"]) == 2, f"change={change!r}"

    # Corrupt profile store is never overwritten
    manager = make_manager(tmp_path, "corrupt_store")
    manager.path.write_text("corrupt")
    with pytest.raises(RemoteError, match="profile_store_invalid"):
        await save(manager)
    assert manager.path.read_text() == "corrupt"


async def test_profile_rename_preserves_connection_and_validates_inputs(tmp_path, monkeypatch):
    # Renaming a connected profile only changes display name without touching tunnel
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "rename_connected")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        before = json.loads(manager.path.read_text(encoding="utf-8"))
        live = manager.connections[key]
        result = await manager.action("rename", {"id": key, "name": "  腾讯云 nanobot  "})
        assert result["profiles"][0]["name"] == "腾讯云 nanobot"
        assert result["profiles"][0]["connected"] is True
        before[key]["name"] = "腾讯云 nanobot"
        assert json.loads(manager.path.read_text(encoding="utf-8")) == before
        assert RemoteInstances(manager.path.parent).snapshot()["profiles"][0]["name"] == "腾讯云 nanobot"
        assert manager.connections[key] is live
        ssh.tunnel.pause.assert_not_awaited()
        ssh.tunnel.close.assert_not_awaited()
        assert ssh.probe.await_count == 1

    # Invalid names are rejected without changing saved profile bytes
    manager = make_manager(tmp_path, "rename_invalid")
    key = await save(manager)
    before = manager.path.read_bytes()
    for name in (None, 7, {}, "", "   ", "a" * 65, "a\nb", "a\x00b", "a\x7fb"):
        with pytest.raises(RemoteError, match="invalid_name"):
            await manager.action("rename", {"id": key, "name": name})
        assert manager.path.read_bytes() == before, f"name={name!r}"

    # Rename validates id and does not merge profiles with matching names
    manager = make_manager(tmp_path, "rename_id")
    first = await save(manager)
    second = await save(manager, host="other-host")
    await manager.action("rename", {"id": first, "name": "x" * 64})
    assert manager._read()[second].name == "Team"
    with pytest.raises(RemoteError, match="profile_not_found"):
        await manager.action("rename", {"id": "missing", "name": "Team"})


async def test_webui_contract_compatibility_and_upgrade_lifecycle(tmp_path, monkeypatch):
    # Contract failures keep profile and report the right update target
    for i, (contract, code) in enumerate([
        (None, "webui_compatibility_unknown"),
        ({**webui_contract(), "min_protocol": 2, "max_protocol": 2}, "client_update_required"),
        ({**webui_contract(), "capabilities": []}, "host_update_required"),
    ]):
        with monkeypatch.context() as mp:
            manager = make_manager(tmp_path, f"contract_fail_{i}")
            ssh = make_ssh(mp)
            key = await save(manager)
            ssh.state["identity"]["webui"] = contract
            with pytest.raises(RemoteError, match=code):
                await manager.action("connect", {"id": key})
            RemoteProxy.open.assert_not_awaited()
            ssh.tunnel.close.assert_awaited_once()
            snapshot = manager.snapshot()
            assert len(snapshot["profiles"]) == 1, f"code={code}"
            assert snapshot["profiles"][0]["connection_error"] == code
            assert not snapshot["profiles"][0]["connected"]
            assert snapshot["profiles"][0]["compatibility"]["status"] != "compatible"
            assert not manager.connections

    # Server upgrade rechecks compatibility without new pairing
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "upgrade_recheck")
        ssh = make_ssh(mp)
        key = await save(manager)
        ssh.state["identity"].pop("webui")
        with pytest.raises(RemoteError, match="webui_compatibility_unknown"):
            await manager.action("connect", {"id": key})
        saved = manager.path.read_text(encoding="utf-8")
        ssh.state["identity"]["webui"] = {**webui_contract(), "version": "9.0.0"}
        await manager.action("connect", {"id": key})
        assert manager.snapshot()["profiles"][0]["compatibility"]["status"] == "compatible"
        assert set(json.loads(manager.path.read_text(encoding="utf-8"))) == set(json.loads(saved))

    # Host contract change during health invalidates live proxy
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "contract_change_live")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        ssh.state["identity"]["webui"] = {**webui_contract(), "capabilities": []}
        await manager.health()
        ssh.proxy.pause.assert_awaited_once()
        assert manager.snapshot()["profiles"][0]["connection_error"] == "host_update_required"


async def test_connect_disconnect_refresh_reconnect_and_view_identity(tmp_path, monkeypatch):
    # Connect checks protocol, never leaks remote secret, and disconnect only pauses tunnel
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "connect_disconnect")
        ssh = make_ssh(mp)
        key = await save(manager)
        connection = await manager.action("connect", {"id": key})
        assert connection["hostname"] == "team-host"
        assert connection["gateway_id"] == "remote-one"
        assert connection["url"].startswith("http://127.0.0.1:23456/#/?bootstrapSecret=")
        assert "private-webui-secret" not in json.dumps(connection)
        assert "private-webui-secret" not in json.dumps(manager.snapshot())
        assert "private-webui-secret" not in manager.path.read_text()
        await manager.action("disconnect", {"id": key})
        ssh.tunnel.pause.assert_awaited_once()
        ssh.tunnel.close.assert_not_awaited()
        assert not manager.snapshot()["profiles"][0]["connected"]
        assert len(manager.snapshot()["profiles"]) == 1

    # New local manager gets a new view_id for the same remote while reconnect keeps view_id
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "view_identity")
        make_ssh(mp)
        key = await save(manager)
        first = await manager.action("connect", {"id": key})
        await manager.action("disconnect", {"id": key})
        resumed = await manager.action("connect", {"id": key})
        assert resumed["view_id"] == first["view_id"]
        restarted = RemoteInstances(manager.path.parent)
        second = await restarted.action("connect", {"id": key})
        assert second["gateway_id"] == first["gateway_id"]
        assert second["view_id"] != first["view_id"]
        assert restarted.snapshot()["profiles"][0]["view_id"] == second["view_id"]
        assert "view_id" not in manager.path.read_text()

    # Refresh reuses a healthy tunnel without re-probing
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "refresh")
        ssh = make_ssh(mp)
        key = await save(manager)
        first = await manager.action("connect", {"id": key})
        second = await manager.action("connect", {"id": key})
        assert first["url"] == second["url"]
        ssh.probe.assert_awaited_once()
        ssh.tunnel.close.assert_not_awaited()

    # Reconnect resumes reserved listener without reopening tunnel
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "reconnect_resume")
        ssh = make_ssh(mp)
        key = await save(manager)
        first = await manager.action("connect", {"id": key})
        await manager.action("disconnect", {"id": key})
        second = await manager.action("connect", {"id": key})
        assert first["url"] == second["url"]
        remote_ssh.open_tunnel.assert_awaited_once()
        ssh.tunnel.resume.assert_called_once()
        ssh.tunnel.close.assert_not_awaited()

    # Explicit disconnect reports disconnected rather than a network failure, and clears on reconnect
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "explicit_disconnect")
        make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        await manager.action("disconnect", {"id": key})
        assert (await manager.health())["profiles"][0]["connection_error"] == "disconnected"
        await manager.action("connect", {"id": key})
        profile = (await manager.health())["profiles"][0]
        assert profile["connected"]
        assert not profile.get("connection_error")


async def test_connect_target_errors_listener_cleanup_and_pair_rejection(tmp_path, monkeypatch):
    # Bad target closes tunnel and never returns a launch URL
    for i, (status, identity, error) in enumerate([
        (401, {}, "remote_auth_failed"),
        (404, {}, "incompatible_gateway"),
        (200, {"protocolVersion": 2, "gatewayId": "other"}, "incompatible_gateway"),
        (200, {"protocolVersion": 1}, "incompatible_gateway"),
    ]):
        with monkeypatch.context() as mp:
            manager = make_manager(tmp_path, f"bad_target_{i}")
            ssh = make_ssh(mp)
            key = await save(manager)
            ssh.state.update(status=status, identity=identity)
            with pytest.raises(RemoteError, match=error):
                await manager.action("connect", {"id": key})
            ssh.tunnel.close.assert_awaited_once()
            assert not manager.connections

    # Failed initial retries do not accumulate listeners
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "failed_retries")
        ssh = make_ssh(mp)
        mp.setattr(remote_ssh.shutil, "which", lambda _: "fixture-ssh")
        mp.setattr(remote_ssh, "open_tunnel", AsyncMock(wraps=open_tunnel))
        key = await save(manager)
        ssh.state["status"] = 404
        for _ in range(8):
            with pytest.raises(RemoteError, match="incompatible_gateway"):
                await manager.action("connect", {"id": key})
            assert not manager._proxies
            assert json.loads(manager.path.read_text())[key]["local_port"] == 0

    # Failed reconnect retains published origin proxy without closing tunnel
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "failed_reconnect")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        await manager.action("disconnect", {"id": key})
        ssh.state["status"] = 404
        with pytest.raises(RemoteError, match="incompatible_gateway"):
            await manager.action("connect", {"id": key})
        assert manager._proxies == {23456: ssh.proxy}
        ssh.tunnel.close.assert_not_awaited()

    # Rejected pair key reports pair_authorization_rejected vs ssh_auth_failed
    for paired in (False, True):
        with monkeypatch.context() as mp:
            manager = make_manager(tmp_path, f"pair_reject_{paired}")
            ssh = make_ssh(mp)
            key = await save(manager)
            if paired:
                profiles = manager._read()
                profiles[key].pair_id = key
                manager._write(profiles)
                mp.setattr(manager.pairing, "connection", lambda _: ssh.probe.return_value)
            ssh.tunnel.error = "ssh_auth_failed"

            def reject(_):
                raise httpx.ReadError("SSH authentication rejected")

            mp.setattr(httpx, "AsyncClient", lambda **kwargs: ssh.client(
                transport=httpx.MockTransport(reject), **kwargs,
            ))
            with pytest.raises(RemoteError, match="pair_authorization_rejected" if paired else "ssh_auth_failed"):
                await manager.action("connect", {"id": key})
            assert not manager.connections
            ssh.tunnel.close.assert_awaited_once()


async def test_gateway_dedup_self_connect_and_offline_alias_replacement(tmp_path, monkeypatch):
    # Connecting to own gateway is rejected without nesting
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "own_gateway")
        ssh = make_ssh(mp)
        manager.local_gateway_id = "remote-one"
        key = await save(manager)
        with pytest.raises(RemoteError, match="same_instance"):
            await manager.action("connect", {"id": key})
        ssh.tunnel.close.assert_awaited_once()
        assert not manager.connections

    # Aliases cannot open duplicate views for the same gateway, but distinct gateways can
    for gateway_id in ("remote-one", "another-instance"):
        with monkeypatch.context() as mp:
            manager = make_manager(tmp_path, f"alias_{gateway_id}")
            ssh = make_ssh(mp)
            first = await save(manager)
            await manager.action("connect", {"id": first})
            first_connection = manager.connections[first]
            alias = await save(manager, host="another-alias", config_path="/srv/bot/config.json")
            second_tunnel = SimpleNamespace(active=True, error="", port=23457, close=AsyncMock())
            second_proxy = SimpleNamespace(port=23458, origin="http://127.0.0.1:23458", secret="local-two")
            mp.setattr(remote_ssh, "open_tunnel", AsyncMock(return_value=second_tunnel))
            mp.setattr(RemoteProxy, "open", AsyncMock(return_value=second_proxy))
            ssh.state["identity"]["gatewayId"] = gateway_id
            if gateway_id == "remote-one":
                with pytest.raises(RemoteError, match="duplicate_instance"):
                    await manager.action("connect", {"id": alias})
                second_tunnel.close.assert_awaited_once()
                RemoteProxy.open.assert_not_awaited()
                assert alias not in manager.connections
            else:
                assert (await manager.action("connect", {"id": alias}))["gateway_id"] == gateway_id
                second_tunnel.close.assert_not_awaited()
            assert manager.connections[first] is first_connection
            ssh.tunnel.pause.assert_not_awaited()
            ssh.tunnel.close.assert_not_awaited()

    # Offline alias does not block a working replacement connection to the same gateway
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "offline_alias")
        ssh = make_ssh(mp)
        first = await save(manager)
        await manager.action("connect", {"id": first})
        ssh.tunnel.active = False
        alias = await save(manager, host="working-route")
        second_tunnel = SimpleNamespace(active=True, error="", port=23457, close=AsyncMock())
        second_proxy = SimpleNamespace(port=23458, origin="http://127.0.0.1:23458", secret="local-two")
        mp.setattr(remote_ssh, "open_tunnel", AsyncMock(return_value=second_tunnel))
        mp.setattr(RemoteProxy, "open", AsyncMock(return_value=second_proxy))

        assert (await manager.action("connect", {"id": alias}))["gateway_id"] == "remote-one"
        assert first not in manager.connections
        assert manager.connections[alias].proxy is second_proxy
        ssh.tunnel.pause.assert_awaited_once()
        ssh.tunnel.close.assert_not_awaited()
        assert len(manager.snapshot()["profiles"]) == 2


async def test_profile_edit_origin_retention_and_offline_edit_rules(tmp_path, monkeypatch):
    # Reconnect keeps origin across rename, while changing target drops origin and compatibility
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "origin_retention")
        make_ssh(mp)
        key = await save(manager)
        first = await manager.action("connect", {"id": key})
        assert json.loads(manager.path.read_text())[key]["local_port"] == 23456
        await manager.action("disconnect", {"id": key})
        await manager.action("save", {"id": key, "profile": {"name": "Renamed", "host": "ubuntu@example.test"}})
        assert json.loads(manager.path.read_text())[key]["local_port"] == 23456
        assert json.loads(manager.path.read_text())[key]["local_client_origin"] is True
        second = await manager.action("connect", {"id": key})
        assert second["url"] == first["url"]
        RemoteProxy.open.assert_awaited_once()
        await manager.action("disconnect", {"id": key})
        await manager.action("save", {"id": key, "profile": {"name": "Other", "host": "other.example.test"}})
        assert json.loads(manager.path.read_text())[key]["local_port"] == 0
        assert "compatibility" not in manager.snapshot()["profiles"][0]

    # Editing a failed target clears its compatibility diagnosis
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "edit_failed_target")
        ssh = make_ssh(mp)
        key = await save(manager)
        ssh.state["identity"].pop("webui")
        with pytest.raises(RemoteError, match="webui_compatibility_unknown"):
            await manager.action("connect", {"id": key})
        result = await manager.action("save", {"id": key, "profile": {
            "name": "Other", "host": "other.example.test",
        }})
        assert result["profiles"][0]["connection_error"] == "disconnected"
        assert "compatibility" not in result["profiles"][0]

    # Changing instance selectors drops origin port but keeps server host key trust
    for i, change in enumerate([
        {"config_path": "/srv/other-bot/config.json"},
        {"runtime_user": "other-bot"},
        {"identity_file": "/tmp/other-identity"},
    ]):
        with monkeypatch.context() as mp:
            manager = make_manager(tmp_path, f"change_instance_{i}")
            make_ssh(mp)
            key = await save(manager)
            await manager.action("connect", {"id": key})
            await manager.action("disconnect", {"id": key})
            known_hosts = manager.path.parent / "remote-hosts" / key
            known_hosts.parent.mkdir()
            known_hosts.write_text("nanobot-remote ssh-ed25519 fixture\n")
            await manager.action("save", {"id": key, "profile": {
                "name": "Another bot", "host": "ubuntu@example.test", **change,
            }})
            assert json.loads(manager.path.read_text())[key]["local_port"] == 0, f"change={change!r}"
            assert known_hosts.read_text() == "nanobot-remote ssh-ed25519 fixture\n", f"change={change!r}"

    # Offline profiles (process exit or health error) can be edited without hidden disconnect
    for failure in ("process-exit", "health-error"):
        with monkeypatch.context() as mp:
            manager = make_manager(tmp_path, f"offline_edit_{failure}")
            ssh = make_ssh(mp)
            key = await save(manager)
            await manager.action("connect", {"id": key})
            if failure == "process-exit":
                ssh.tunnel.active = False
            else:
                ssh.state["status"] = 503
            assert not (await manager.health())["profiles"][0]["connected"], f"failure={failure}"
            await manager.action("save", {"id": key, "profile": {"name": "Fixed", "host": "fixed.example.test"}})
            ssh.tunnel.pause.assert_awaited_once()
            assert key not in manager.connections
            assert manager.snapshot()["profiles"][0]["host"] == "fixed.example.test"

    # Live connected profile still requires explicit disconnect before edit
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "live_edit_blocked")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        with pytest.raises(RemoteError, match="disconnect_before_edit"):
            await manager.action("save", {"id": key, "profile": {"name": "Changed", "host": "other.test"}})
        ssh.tunnel.close.assert_not_awaited()


async def test_origin_port_ledger_retirement_legacy_migration_and_corruption(tmp_path, monkeypatch):
    # Retired origins survive edit, forget, and restart without storing secrets
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "retired_origins")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        await manager.action("disconnect", {"id": key})
        await manager.action("save", {"id": key, "profile": {
            "name": "Other instance", "host": "ubuntu@example.test", "config_path": "/srv/b/config.json",
        }})
        restarted = RemoteInstances(manager.path.parent)

        async def different_origin(*args, local_port, excluded_ports):
            assert local_port == 0
            assert 23456 in excluded_ports
            ssh.proxy.port = 23457
            return ssh.proxy

        mp.setattr(RemoteProxy, "open", different_origin)
        await restarted.action("connect", {"id": key})
        await restarted.action("remove", {"id": key})
        assert restarted.snapshot()["profiles"] == []
        restarted_again = RemoteInstances(manager.path.parent)
        assert restarted_again._remember_origins({}) == {23456, 23457}
        assert "private-webui-secret" not in (manager.path.parent / "remote-origin-ports.json").read_text()

    # Old profile local_port is remembered in ledger before first edit
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "old_origin")
        make_ssh(mp)
        key = await save(manager)
        old = json.loads(manager.path.read_text())
        old[key]["local_port"] = 23456
        manager.path.write_text(json.dumps(old))
        await manager.action("save", {"id": key, "profile": {
            "name": "Other", "host": "ubuntu@example.test", "runtime_user": "other-user",
        }})
        assert RemoteInstances(manager.path.parent)._remember_origins({}) == {23456}

    # Legacy transparent or remote-code origin is never reused
    for proxy_origin in (False, True):
        with monkeypatch.context() as mp:
            manager = make_manager(tmp_path, f"legacy_origin_{proxy_origin}")
            make_ssh(mp)
            key = await save(manager)
            old = json.loads(manager.path.read_text())
            old[key]["local_port"] = 12345
            old[key]["proxy_origin"] = proxy_origin
            manager.path.write_text(json.dumps(old))
            await manager.action("connect", {"id": key})
            kwargs = RemoteProxy.open.call_args.kwargs
            assert kwargs["local_port"] == 0, f"proxy_origin={proxy_origin}"
            assert 12345 in kwargs["excluded_ports"], f"proxy_origin={proxy_origin}"
            assert json.loads(manager.path.read_text())[key]["proxy_origin"] is True
            assert json.loads(manager.path.read_text())[key]["local_client_origin"] is True
            assert "proxy_origin" not in manager.snapshot()["profiles"][0]

    # Invalid origin ledger blocks target change without losing saved profile or host pin
    manager = make_manager(tmp_path, "invalid_ledger")
    key = await save(manager)
    before = manager.path.read_bytes()
    ledger = manager.path.parent / "remote-origin-ports.json"
    ledger.write_text('{"corrupt": true}')
    known_hosts = manager.path.parent / "remote-hosts" / key
    known_hosts.parent.mkdir()
    known_hosts.write_text("trusted-key")
    with pytest.raises(RemoteError, match="profile_store_invalid"):
        await manager.action("save", {"id": key, "profile": {"name": "Other", "host": "other.example.test"}})
    assert manager.path.read_bytes() == before
    assert known_hosts.read_text() == "trusted-key"


async def test_forget_shutdown_and_close_lifecycle(tmp_path, monkeypatch):
    # Forget removes saved profile and pauses tunnel without releasing origin
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "forget")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        await manager.action("remove", {"id": key})
        assert manager.snapshot()["profiles"] == []
        ssh.tunnel.pause.assert_awaited_once()
        ssh.tunnel.close.assert_not_awaited()

    # Closing local manager reaps SSH tunnels while keeping saved profile
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "close_reaps")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        await manager.close()
        ssh.tunnel.close.assert_awaited_once()
        assert len(manager.snapshot()["profiles"]) == 1

    # Shutdown prevents opening new tunnels
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "shutdown_blocks")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.close()
        with pytest.raises(RemoteError, match="local_io_error"):
            await manager.action("connect", {"id": key})
        ssh.probe.assert_not_awaited()

    # Shutdown waits for in-flight health request before releasing origin
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "shutdown_health_wait")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        entered, release = asyncio.Event(), asyncio.Event()

        async def respond(request):
            entered.set()
            await release.wait()
            ssh.tunnel.close.assert_not_awaited()
            assert request.headers["X-Nanobot-Auth"] == "private-webui-secret"
            return httpx.Response(200, json=ssh.state["identity"])

        mp.setattr(httpx, "AsyncClient", lambda **kwargs: ssh.client(
            transport=httpx.MockTransport(respond), **kwargs,
        ))
        health = asyncio.create_task(manager.health())
        await asyncio.wait_for(entered.wait(), 2)
        shutdown = asyncio.create_task(manager.close())
        try:
            await asyncio.sleep(0)
            assert not shutdown.done()
            ssh.tunnel.close.assert_not_awaited()
        finally:
            release.set()
            await asyncio.gather(health, shutdown)
        ssh.tunnel.close.assert_awaited_once()


async def test_host_key_trust_and_changed_host_protection(tmp_path, monkeypatch):
    # New host trust is explicit, scoped per profile, and one-use
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "new_host_trust")
        ssh = make_ssh(mp)
        key = await save(manager)
        ssh.probe.side_effect = RemoteError("host_key_unknown")
        with pytest.raises(RemoteError):
            await manager.action("connect", {"id": key})
        mp.setattr(remote_ssh, "scan_host_key", AsyncMock(return_value=("nanobot-remote ssh-ed25519 test-key\n", "SHA256:test")))
        result = await manager.action("fingerprint", {"id": key})
        assert result["fingerprint"] == "SHA256:test"
        assert not list(manager.path.parent.glob("remote-hosts/*"))
        await manager.action("trust", {"id": key, "challenge": result["challenge"]})
        assert (manager.path.parent / "remote-hosts" / key).read_text() == "nanobot-remote ssh-ed25519 test-key\n"
        with pytest.raises(RemoteError, match="host_key_changed"):
            await manager.action("trust", {"id": key, "challenge": result["challenge"]})
        with pytest.raises(RemoteError, match="host_key_changed"):
            await manager.action("fingerprint", {"id": key})

    # Changed known host cannot be overridden via connect or fingerprint
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "changed_known_host")
        ssh = make_ssh(mp)
        key = await save(manager)
        ssh.probe.side_effect = RemoteError("host_key_changed")
        with pytest.raises(RemoteError, match="host_key_changed"):
            await manager.action("connect", {"id": key})
        with pytest.raises(RemoteError, match="host_key_changed"):
            await manager.action("fingerprint", {"id": key})


async def test_health_errors_restart_detection_and_timeout_budgets(tmp_path, monkeypatch):
    # Server restart requires reconnect rather than silent fallback
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "server_restart")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        ssh.state["identity"]["gatewayId"] = "restarted"
        profile = (await manager.health())["profiles"][0]
        assert not profile["connected"]
        assert profile["connection_error"] == "instance_changed"
        assert profile["gateway_id"] == "remote-one"
        assert key in manager.connections
        ssh.tunnel.close.assert_not_awaited()

    # Health reports actionable safe errors without leaking secrets
    for i, (status, identity, error) in enumerate([
        (401, {}, "remote_auth_failed"),
        (403, {}, "remote_auth_failed"),
        (200, {"protocolVersion": 2, "gatewayId": "remote-one"}, "incompatible_gateway"),
        (200, {"protocolVersion": True, "gatewayId": "remote-one"}, "incompatible_gateway"),
        (200, [], "incompatible_gateway"),
    ]):
        with monkeypatch.context() as mp:
            manager = make_manager(tmp_path, f"health_err_{i}")
            ssh = make_ssh(mp)
            key = await save(manager)
            await manager.action("connect", {"id": key})
            ssh.state.update(status=status, identity=identity)
            profile = (await manager.health())["profiles"][0]
            assert profile["connection_error"] == error, f"case={i}"
            assert not profile["connected"]
            assert "private-webui-secret" not in json.dumps(profile)

    # Health deadline returns editable offline directory and deduplicates recent failure
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "health_deadline")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        cancelled = asyncio.Event()
        checks = 0

        async def respond(request):
            nonlocal checks
            checks += 1
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        mp.setattr(remote_instances, "_HEALTH_TIMEOUT_SECONDS", 0.02)
        mp.setattr(httpx, "AsyncClient", lambda **kwargs: ssh.client(
            transport=httpx.MockTransport(respond), **kwargs,
        ))
        directory = await asyncio.wait_for(manager.health(), 1)
        assert not directory["profiles"][0]["connected"]
        assert directory["profiles"][0]["health_check"] > 0
        assert cancelled.is_set()
        assert (await manager.health({key}))["profiles"] == directory["profiles"]
        assert checks == 1
        await manager.action("save", {"id": key, "profile": {
            "name": "Repaired", "host": "ubuntu@example.test",
        }})
        assert manager.snapshot()["profiles"][0]["name"] == "Repaired"

    # Health timeout budget includes waiting for connection lock
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "health_lock_budget")
        ssh = make_ssh(mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        mp.setattr(remote_instances, "_HEALTH_TIMEOUT_SECONDS", 0.02)
        async with manager._lock:
            directory = await asyncio.wait_for(manager.health(), 1)
        assert directory["profiles"][0]["id"] == key
        assert "health_check" not in directory["profiles"][0]
        assert ssh.requests == [23455]  # Only the initial connection verification.


async def test_directory_snapshot_selective_checks_and_query_validation(tmp_path, monkeypatch):
    # Directory snapshot does not probe or wait for health lock
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "dir_snapshot")
        ssh = make_ssh(mp)
        gw = make_gateway(tmp_path, "gw_snapshot")
        read_directory = make_read_directory(gw, manager, mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        await save(manager, host="saved-only")
        ssh.requests.clear()
        ssh.state["status"] = 503
        async with manager._lock:
            response = await asyncio.wait_for(read_directory(), 1)
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        assert json.loads(response.body) == manager.snapshot()
        assert ssh.requests == []
        ssh.probe.assert_awaited_once()

    # Directory checks only requested existing connections
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "dir_selective")
        ssh = make_ssh(mp)
        gw = make_gateway(tmp_path, "gw_selective")
        read_directory = make_read_directory(gw, manager, mp)
        first, second = await setup_connected_hosts(manager, ssh, mp)
        disconnected = await save(manager, host="saved-only")
        response = await read_directory(
            f"check={first}&check={first.upper()}&check={disconnected}&check=00000000-0000-0000-0000-000000000000",
        )
        assert response.status_code == 200
        profiles = {item["id"]: item for item in json.loads(response.body)["profiles"]}
        assert set(profiles) == {first, second, disconnected}
        assert profiles[first]["connected"]
        assert profiles[first]["health_check"] > 0
        assert "health_check" not in profiles[second]
        assert "health_check" not in profiles[disconnected]
        assert profiles[disconnected]["connection_error"] == "disconnected"
        assert ssh.requests == [23455]
        assert ssh.probe.await_count == 2

    # Invalid health queries are rejected before probing, while 20 duplicate checks probe once
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "dir_query_validation")
        ssh = make_ssh(mp)
        gw = make_gateway(tmp_path, "gw_query_validation")
        read_directory = make_read_directory(gw, manager, mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        for query in (
            "check", "check=", "check=not-an-id", "other=value", "check=%GG",
            "check=00000000-0000-0000-0000-000000000000&other=value",
            "check=00000000-0000-0000-0000-000000000000&",
            "check=00000000-0000-0000-0000-000000000000%00",
            "check=00000000-0000-0000-0000-000000000000#fragment",
            "check=" + "a" * 4097,
            "&".join(["check=00000000-0000-0000-0000-000000000000"] * 21),
        ):
            ssh.requests.clear()
            response = await read_directory(query)
            assert response.status_code == 400, f"query={query!r}"
            assert response.body == b"invalid_health_check", f"query={query!r}"
            assert ssh.requests == [], f"query={query!r}"

        ssh.requests.clear()
        response = await read_directory("&".join([f"check={key}"] * 20))
        assert response.status_code == 200
        assert ssh.requests == [23455]


async def test_overlapping_and_recent_directory_checks_share_results(tmp_path, monkeypatch):
    # Overlapping and recent directory checks share results for both healthy and failing statuses
    for status in (200, 503):
        with monkeypatch.context() as mp:
            manager = make_manager(tmp_path, f"overlap_{status}")
            ssh = make_ssh(mp)
            gw = make_gateway(tmp_path, f"gw_overlap_{status}")
            read_directory = make_read_directory(gw, manager, mp)
            first, second = await setup_connected_hosts(manager, ssh, mp)
            entered, release = asyncio.Event(), asyncio.Event()
            checked = []
            now = 100.0
            mp.setattr(remote_instances, "time", SimpleNamespace(monotonic=lambda: now))

            async def respond(request):
                checked.append(request.url.port)
                entered.set()
                await release.wait()
                identity = {**ssh.state["identity"],
                            "gatewayId": "remote-one" if request.url.port == 23455 else "remote-two"}
                return httpx.Response(status, json=identity)

            mp.setattr(httpx, "AsyncClient", lambda **kwargs: ssh.client(
                transport=httpx.MockTransport(respond), **kwargs,
            ))
            one = asyncio.create_task(read_directory(f"check={first}"))
            await asyncio.wait_for(entered.wait(), 2)
            both = asyncio.create_task(read_directory(f"check={first}&check={second}"))
            try:
                cancelled = asyncio.create_task(read_directory(f"check={first}"))
                await asyncio.sleep(0)
                cancelled.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await cancelled
                assert not one.done()
                assert not both.done()
                assert checked == [23455]
            finally:
                release.set()
                one_response, both_response = await asyncio.gather(one, both)
            first_profile = json.loads(one_response.body)["profiles"][0]
            profiles = json.loads(both_response.body)["profiles"]
            assert first_profile["health_check"] == profiles[0]["health_check"]
            assert all(item["connected"] == (status == 200) for item in profiles)
            assert checked == [23455, 23457]
            now += 4.9
            recent = await read_directory(f"check={first}&check={second}")
            assert json.loads(recent.body)["profiles"] == profiles
            assert checked == [23455, 23457]
            now += 0.2
            refreshed = json.loads((await read_directory(f"check={first}&check={second}")).body)["profiles"]
            assert all(new["health_check"] != old["health_check"] for new, old in zip(refreshed, profiles))
            assert checked == [23455, 23457, 23455, 23457]

    # Overlapping check is reused even if another host holds the lock past the freshness window
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "overlap_lock_held")
        ssh = make_ssh(mp)
        gw = make_gateway(tmp_path, "gw_overlap_lock")
        read_directory = make_read_directory(gw, manager, mp)
        first, second = await setup_connected_hosts(manager, ssh, mp)
        entered, first_replied = asyncio.Event(), asyncio.Event()
        release_first, release_second = asyncio.Event(), asyncio.Event()
        checked = []
        now = 100.0
        mp.setattr(remote_instances, "time", SimpleNamespace(monotonic=lambda: now))

        async def respond_two(request):
            checked.append(request.url.port)
            if request.url.port == 23455:
                entered.set()
                await release_first.wait()
                first_replied.set()
            else:
                await release_second.wait()
            return httpx.Response(503)

        mp.setattr(httpx, "AsyncClient", lambda **kwargs: ssh.client(
            transport=httpx.MockTransport(respond_two), **kwargs,
        ))
        both = asyncio.create_task(read_directory(f"check={first}&check={second}"))
        await asyncio.wait_for(entered.wait(), 2)
        one = asyncio.create_task(read_directory(f"check={first}"))
        try:
            await asyncio.sleep(0)
            release_first.set()
            await asyncio.wait_for(first_replied.wait(), 2)
            assert manager.connections[first].health_check is not None
            now += 6
        finally:
            release_first.set()
            release_second.set()
            both_response, one_response = await asyncio.gather(both, one)
        assert checked == [23455, 23457]
        assert json.loads(one_response.body)["profiles"] == json.loads(both_response.body)["profiles"]


async def test_queued_and_cancelled_health_check_concurrency(tmp_path, monkeypatch):
    # Queued health check does not probe a replaced connection
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "queued_replaced")
        ssh = make_ssh(mp)
        gw = make_gateway(tmp_path, "gw_queued_replaced")
        read_directory = make_read_directory(gw, manager, mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        first = json.loads((await read_directory(f"check={key}")).body)["profiles"][0]
        previous = manager.connections[key]
        ssh.requests.clear()
        async with manager._lock:
            disconnect = asyncio.create_task(manager.action("disconnect", {"id": key}))
            reconnect = asyncio.create_task(manager.action("connect", {"id": key}))
            health = asyncio.create_task(read_directory(f"check={key}"))
            await asyncio.sleep(0)
        disconnected, _, response = await asyncio.gather(disconnect, reconnect, health)
        assert "health_check" not in disconnected["profiles"][0]
        assert manager.connections[key] is not previous
        assert "health_check" not in json.loads(response.body)["profiles"][0]
        assert ssh.requests == [23455]  # Reconnect verification, not the obsolete demand.
        refreshed = json.loads((await read_directory(f"check={key}")).body)["profiles"][0]
        assert refreshed["health_check"] != first["health_check"]
        assert ssh.requests == [23455, 23455]

    # Cancelled health retains lifetime lock until request cleanup completes
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "cancelled_health")
        ssh = make_ssh(mp)
        gw = make_gateway(tmp_path, "gw_cancelled_health")
        read_directory = make_read_directory(gw, manager, mp)
        key = await save(manager)
        await manager.action("connect", {"id": key})
        entered, cleaning, release = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def respond(request):
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleaning.set()
                await release.wait()
                ssh.tunnel.close.assert_not_awaited()

        mp.setattr(httpx, "AsyncClient", lambda **kwargs: ssh.client(
            transport=httpx.MockTransport(respond), **kwargs,
        ))
        health = asyncio.create_task(read_directory(f"check={key}"))
        await asyncio.wait_for(entered.wait(), 2)
        health.cancel()
        await asyncio.wait_for(cleaning.wait(), 2)
        shutdown = asyncio.create_task(manager.close())
        try:
            await asyncio.sleep(0)
            assert not shutdown.done()
            assert manager._lock.locked()
            assert "health_check" not in manager.snapshot()["profiles"][0]
            ssh.tunnel.close.assert_not_awaited()
        finally:
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await health
            await shutdown
        ssh.tunnel.close.assert_awaited_once()
        assert "health_check" not in manager.snapshot()["profiles"][0]


async def test_http_access_control_and_method_restrictions(gateway):
    # HTTP mutations are not GETtable even with token
    for action in ("save", "discover", "inspect", "pick_file", "connect", "remove", "trust"):
        request = Request(f"/api/remote-instances/{action}", Headers())
        connection = SimpleNamespace(remote_address=("127.0.0.1", 10000))
        result = await gateway.http.dispatch(connection, request)
        assert result.status_code == 405, f"action={action}"

    # SSH directory access requires local peer/host/origin and valid bearer auth
    token = gateway.tokens.issue_api_token(60)
    for query in ("", "?check=00000000-0000-0000-0000-000000000000"):
        for peer, host, origin, status in (
            ("127.0.0.1", "127.0.0.1:8765", "http://127.0.0.1:8765", 200),
            ("203.0.113.1", "127.0.0.1:8765", "http://127.0.0.1:8765", 403),
            ("127.0.0.1", "bot.example.com", "https://bot.example.com", 403),
            ("127.0.0.1", "127.0.0.1:8765", "https://evil.example", 403),
        ):
            connection = SimpleNamespace(remote_address=(peer, 10000))
            request = Request("/api/remote-instances" + query, Headers({
                "Host": host, "Origin": origin, "Authorization": f"Bearer {token}",
            }))
            result = await gateway.http.dispatch(connection, request)
            assert result.status_code == status, f"peer={peer}, host={host}, origin={origin}, query={query}"
            unauth = Request("/api/remote-instances" + query, Headers({"Host": host}))
            assert (await gateway.http.dispatch(connection, unauth)).status_code == 401


async def test_trusted_proxy_lists_configured_webuis_without_ssh_access(gateway):
    from nanobot.channels.websocket.runtime import TrustedProxyAuthConfig

    links = {"https://a.example.test": "Build", "https://b.example.test": "Review"}
    gateway.http.config.trusted_proxy_auth = TrustedProxyAuthConfig.model_validate({
        "trustedPeerCidrs": ["127.0.0.1/32"], "assertionHeader": "X-Verified-User", "hostLinks": links,
    })
    token = gateway.tokens.issue_api_token(60)
    profile_id = await save(gateway.http.remote_instances)
    for peer, host, asserted, status in (
        ("127.0.0.1", "a.example.test", True, 200),
        ("127.0.0.1", "127.0.0.1", True, 200),
        ("127.0.0.1", "a.example.test", False, 403),
        ("192.0.2.7", "a.example.test", True, 403),
    ):
        connection = SimpleNamespace(remote_address=(peer, 10000))
        headers = Headers({"Host": host, "Authorization": f"Bearer {token}"})
        if asserted:
            headers["X-Verified-User"] = "operator"
        response = await gateway.http.dispatch(connection, Request("/api/remote-instances", headers))
        assert response.status_code == status
        if status == 200:
            assert json.loads(response.body) == {"available": False, "profiles": [], "host_links": links}
            probe = await gateway.http.dispatch(connection, Request(f"/api/remote-instances?check={profile_id}", headers))
            assert probe.status_code == 403
        mutation = await gateway.http.dispatch_webui_mutation(
            SimpleNamespace(remote_address=connection.remote_address, request=SimpleNamespace(headers=headers)),
            "remote.connect", {"id": profile_id},
        )
        assert mutation.status_code == 403


@pytest.mark.parametrize("origin", ["http://b.example", "https://user@b.example", "https://b.example/chat",
                                    "https://b.example/?token=value", "https://b.example/#/login"])
def test_proxy_host_links_accept_only_https_origins(origin):
    with pytest.raises(ValidationError):
        WebSocketConfig.model_validate({"trustedProxyAuth": {
            "trustedPeerCidrs": ["127.0.0.1/32"], "assertionHeader": "X-Verified-User",
            "hostLinks": {origin: "Review"},
        }})


def test_proxy_host_links_normalize_origins_and_reject_duplicates():
    proxy = {"trustedPeerCidrs": ["127.0.0.1/32"], "assertionHeader": "X-Verified-User",
             "hostLinks": {"https://B.example:443/": " Review "}}
    config = WebSocketConfig.model_validate({"trustedProxyAuth": proxy})
    assert config.trusted_proxy_auth is not None
    assert config.trusted_proxy_auth.host_links == {"https://b.example": "Review"}
    with pytest.raises(ValidationError, match="must be unique"):
        WebSocketConfig.model_validate({"trustedProxyAuth": {**proxy, "hostLinks": {
            "https://B.example:443/": "Review", "https://b.example": "Another name",
        }}})


async def test_native_file_picker_behavior_errors_locking_and_local_only(tmp_path, gateway, monkeypatch):
    from nanobot.webui import native_file_picker

    # File picker returns selected path or None without creating profile file
    for i, path in enumerate(("/local/ssh-config", None)):
        with monkeypatch.context() as mp:
            manager = make_manager(tmp_path, f"picker_{i}")
            choose = AsyncMock(return_value=path)
            mp.setattr(native_file_picker, "pick_native_file", choose)
            assert await manager.action("pick_file", {}) == {"path": path}
            assert not manager.path.exists()
            choose.assert_awaited_once_with()

    # File picker failure redacts native error diagnostic
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "picker_error")
        mp.setattr(native_file_picker, "pick_native_file", AsyncMock(
            side_effect=native_file_picker.NativeFilePickerError("private diagnostic"),
        ))
        with pytest.raises(RemoteError, match="^file_picker_unavailable$"):
            await manager.action("pick_file", {})

    # File picker lock prevents opening multiple concurrent system dialogs
    with monkeypatch.context() as mp:
        manager = make_manager(tmp_path, "picker_lock")
        choose = AsyncMock()
        mp.setattr(native_file_picker, "pick_native_file", choose)
        async with manager._picker_lock:
            with pytest.raises(RemoteError, match="file_picker_unavailable"):
                await manager.action("pick_file", {})
        choose.assert_not_awaited()

    # Remote / non-local clients cannot open local file picker
    for peer, host, origin in (
        ("203.0.113.1", "127.0.0.1:8765", "http://127.0.0.1:8765"),
        ("127.0.0.1", "bot.example.com", "https://bot.example.com"),
        ("127.0.0.1", "127.0.0.1:8765", "https://evil.example"),
    ):
        with monkeypatch.context() as mp:
            choose = AsyncMock()
            mp.setattr(native_file_picker, "pick_native_file", choose)
            connection = SimpleNamespace(remote_address=(peer, 10000), request=SimpleNamespace(
                headers=Headers({"Host": host, "Origin": origin}),
            ))
            result = await gateway.http.dispatch_webui_mutation(connection, "remote.pick_file", {})
            assert result.status_code == 403, f"peer={peer}, host={host}, origin={origin}"
            assert result.message == "remote_connections_local_only"
            choose.assert_not_awaited()


def test_ssh_host_validation_arguments_and_error_redaction(monkeypatch):
    # Hosts cannot be shell metacharacters or SSH options
    for host in ("-oProxyCommand=evil", "user@host;whoami", "a\nb", "$(id)", "host name"):
        with pytest.raises(ValidationError):
            RemoteProfile(name="Team", host=host)

    # Strict SSH options without agent forwarding
    with monkeypatch.context() as mp:
        mp.setattr(remote_ssh.shutil, "which", lambda _: "/usr/bin/ssh")
        args = ssh_arguments(RemoteProfile(name="Team", host="my-alias"))
        for option in (
            "StrictHostKeyChecking=yes", "BatchMode=yes", "ForwardAgent=no", "ControlPath=none",
            "PermitLocalCommand=no", "ExitOnForwardFailure=yes", "RemoteCommand=none",
        ):
            assert option in args
        assert "StrictHostKeyChecking=no" not in args

    # Errors never echo raw SSH stderr output
    for stderr, code in (
        (b"WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED", "host_key_changed"),
        (b"Host key verification failed", "host_key_unknown"),
        (b"Permission denied (publickey). secret-information", "ssh_auth_failed"),
        (b"timed out with private address", "ssh_unreachable"),
        (b"sudo: permission denied for private-user", "runtime_user_denied"),
        (b"WARNING: UNPROTECTED PRIVATE KEY FILE! Permission denied", "ssh_key_permissions"),
        (b"sign_and_send_pubkey: signing failed for /private/path: agent refused operation\nPermission denied", "ssh_agent_refused"),
        (b"/private/config: Bad configuration option: typo", "ssh_config_invalid"),
        (b"channel 0: open failed: administratively prohibited: open failed", "ssh_forwarding_denied"),
        (b"channel 0: open failed: connect failed: Connection refused", "remote_unreachable"),
    ):
        assert ssh_error(stderr) == code, f"stderr={stderr!r}"


async def test_ssh_probe_protocol_banners_retries_and_cancellation(monkeypatch):
    # Cancellation reaps in-flight probe subprocess
    with monkeypatch.context() as mp:
        process = MagicMock(returncode=None)
        process.communicate = AsyncMock(side_effect=asyncio.CancelledError)
        process.wait = AsyncMock(return_value=0)
        mp.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=process))
        with pytest.raises(asyncio.CancelledError):
            await remote_ssh.probe(RemoteProfile(name="Test", host="example.test"))
        process.terminate.assert_called_once()

    # Probe ignores shell banners without exposing them
    data = {"port": 8765, "secret": "synthetic-root"}
    for banner in (b"", b"Welcome to the server\n", b'{"port": 1}\nWelcome without newline'):
        with monkeypatch.context() as mp:
            process = MagicMock(returncode=0)
            process.communicate = AsyncMock(return_value=(
                banner + b"\n" + remote_ssh._PROBE_PREFIX + json.dumps(data).encode() + b"\nGoodbye\n", b"",
            ))
            mp.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=process))
            assert await remote_ssh.probe(RemoteProfile(name="Test", host="example.test")) == data, f"banner={banner!r}"

    # Probe only retries with fallback python when remote interpreter is missing
    for returncode, stderr, expected_error in (
        (127, b"python3: not found", ""),
        (49, b"'python3' is not recognized as an internal or external command", ""),
        (1, b"'python3' is not recognized as an internal or external command", ""),
        (1, b"Authorized users only.\r\n'python3' is not recognized as an internal or external command,\r\n"
            b"operable program or batch file.\r\n", ""),
        (1, '"python3" 不是内部或外部命令'.encode(), ""),
        (1, b"FullyQualifiedErrorId : CommandNotFoundException", ""),
        (255, b"Permission denied (publickey).", "ssh_auth_failed"),
        (1, b"Use 'python3' for authorized jobs.\r\nTraceback (most recent call last):\r\n"
            b"RuntimeError: probe failed\r\n", "probe_failed"),
    ):
        with monkeypatch.context() as mp:
            attempt = MagicMock(returncode=returncode, communicate=AsyncMock(return_value=(b"", stderr)))
            fallback = MagicMock(returncode=0, communicate=AsyncMock(return_value=(
                remote_ssh._PROBE_PREFIX + json.dumps(data).encode() + b"\r\n", b"",
            )))
            spawn = AsyncMock(side_effect=[attempt, fallback])
            mp.setattr(asyncio, "create_subprocess_exec", spawn)
            profile = RemoteProfile(name="Test", host="example.test", config_path=r"C:\測試 & 100%\config.json")
            if expected_error:
                with pytest.raises(RemoteError, match=f"^{expected_error}$"):
                    await remote_ssh.probe(profile)
                spawn.assert_awaited_once()
            else:
                assert await remote_ssh.probe(profile) == data, f"stderr={stderr!r}"
                assert [call.args[-1] for call in spawn.await_args_list] == ["python3 -", "python -"]
                assert attempt.communicate.await_args == fallback.communicate.await_args

    # Invalid probe protocol output reports probe_failed, never config_invalid
    for output in (
        b"Welcome. Password required for private-user.",
        b'\x1eNANOBOT_REMOTE:{"port": 8765, "secret": "s"}\n\x1eNANOBOT_REMOTE:{}',
        b"\x1eNANOBOT_REMOTE:not-json-with-private-data",
    ):
        with monkeypatch.context() as mp:
            process = MagicMock(returncode=0)
            process.communicate = AsyncMock(return_value=(output, b""))
            mp.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=process))
            with pytest.raises(RemoteError, match="^probe_failed$"):
                await remote_ssh.probe(RemoteProfile(name="Test", host="example.test"))


def test_ssh_probe_config_parsing_utf8_and_gateway_requirements(tmp_path, monkeypatch):
    # Probe enforces gateway requirements even when publicWsUrl is set
    for i, (overrides, error) in enumerate([
        ({"trustedProxyAuth": {"assertionHeader": "X-User", "trustedPeerCidrs": ["127.0.0.1/32"]}},
         "incompatible_gateway"),
        ({"trusted_proxy_auth": {"assertion_header": "X-User", "trusted_peer_cidrs": ["127.0.0.1/32"]}},
         "incompatible_gateway"),
        ({"sslCertfile": "/etc/nanobot/cert.pem", "sslKeyfile": "/etc/nanobot/key.pem"}, "incompatible_gateway"),
        ({"ssl_certfile": "/etc/nanobot/cert.pem", "ssl_keyfile": "/etc/nanobot/key.pem"}, "incompatible_gateway"),
        ({"tokenIssueSecret": ""}, "webui_auth_required"),
    ]):
        case_dir = tmp_path / f"req_{i}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        path.write_text(json.dumps({"channels": {"websocket": {
            "enabled": True, "tokenIssueSecret": "synthetic-root",
            "publicWsUrl": "wss://public.test/edge/ws", **overrides,
        }}}))
        result = subprocess.run([sys.executable, "-c", remote_ssh._PROBE, str(path)],
                                capture_output=True, text=True, check=True)
        assert json.loads(result.stdout.split("NANOBOT_REMOTE:")[1]) == {"error": error}, f"overrides={overrides!r}"

    # Probe reports malformed config payloads as config_invalid
    for i, config in enumerate([
        b"invalid JSON", b"[]", b'{"channels": null}', b'{"channels": {"websocket": []}}', b'{"name":"\xff"}',
    ]):
        case_dir = tmp_path / f"malformed_{i}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        path.write_bytes(config)
        result = subprocess.run([sys.executable, "-c", remote_ssh._PROBE, str(path)],
                                capture_output=True, text=True, check=True)
        assert json.loads(result.stdout.split("NANOBOT_REMOTE:")[1]) == {"error": "config_invalid"}, f"config={config!r}"

    # Probe reads UTF-8 config under C locale for both publicWsUrl and public_ws_url
    for i, field in enumerate(("publicWsUrl", "public_ws_url")):
        case_dir = tmp_path / f"utf8_{i}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        path.write_text(json.dumps({"channels": {"websocket": {
            "enabled": True, "token": "synthetic-root", "port": 8865, "tokenIssuePath": "/测试",
            field: "wss://public.test/edge/ws",
        }}}, ensure_ascii=False), encoding="utf-8")
        with monkeypatch.context() as mp:
            mp.setenv("PYTHONUTF8", "0")
            mp.setenv("PYTHONCOERCECLOCALE", "0")
            mp.setenv("LC_ALL", "C")
            result = subprocess.run([sys.executable, "-c", remote_ssh._PROBE, str(path)],
                                    capture_output=True, text=True, check=True)
        assert json.loads(result.stdout.split("NANOBOT_REMOTE:")[1]) == {
            "port": 8865, "secret": "synthetic-root", "token_issue_path": "/测试",
            "hostname": socket.gethostname(), "config_path": str(path),
        }, f"field={field}"


async def test_tunnel_refuses_an_existing_listener(monkeypatch):
    spawn = AsyncMock()
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    with socket.socket() as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        with pytest.raises(RemoteError, match="local_port_in_use"):
            await remote_ssh.open_tunnel(
                RemoteProfile(name="Test", host="example.test"), 8765,
                local_port=listener.getsockname()[1],
            )
    spawn.assert_not_awaited()


@pytest.mark.skipif(hasattr(socket, "SO_EXCLUSIVEADDRUSE"), reason="Unix TIME_WAIT reuse; Windows requires exclusive ownership")
async def test_tunnel_reuses_closed_port_with_time_wait():
    with socket.socket() as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        port = listener.getsockname()[1]
        with socket.create_connection(("127.0.0.1", port), timeout=1) as peer:
            accepted, _ = listener.accept()
            accepted.close()  # Server-side active close leaves TIME_WAIT after peer closes.
            assert peer.recv(1) == b""
    tunnel = await remote_ssh.open_tunnel(
        RemoteProfile(name="Test", host="example.test"), 8765, local_port=port,
    )
    assert tunnel.port == port
    await tunnel.close()
