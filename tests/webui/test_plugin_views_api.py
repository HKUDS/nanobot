from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import Mock

import pytest

from nanobot.agent import plugins as agent_plugins
from nanobot.agent.plugins import (
    agent_plugin_package_fingerprint,
    discover_agent_plugins,
    set_agent_plugin_enabled,
)
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config
from nanobot.plugins.runtime import RuntimeExtensionManager
from nanobot.process_runtime import process_is_running
from nanobot.session.manager import SessionManager
from nanobot.webui.gateway_services import GatewayServices, build_gateway_services
from nanobot.webui.mcp_presets_api import mcp_presets_payload
from tests.plugins._harness import (
    EXP_CTX,
    EXP_EVT,
    EXP_TOOLS,
    EXP_VIEW,
    http_get_json,
    http_post_view_json,
    install_wit_plugin,
    path_with_base_python,
)


@pytest.fixture(autouse=True)
def _isolate_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    config_path.parent.mkdir(parents=True, exist_ok=True)
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    config_path.write_text(json.dumps({"agents": {"defaults": {"workspace": str(workspace)}}}), encoding="utf-8")
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: config_path)
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    monkeypatch.setenv("PATH", path_with_base_python())


def _make_gateway(
    workspace: Path,
    config_path: Path,
    sessions: SessionManager,
    *,
    ext: RuntimeExtensionManager | None = None,
) -> GatewayServices:
    return build_gateway_services(
        config=WebSocketConfig(),
        bus=MessageBus(),
        session_manager=sessions,
        static_dist_path=None,
        workspace_path=workspace,
        config_path=config_path,
        default_restrict_to_workspace=True,
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
        runtime_extensions=ext,
    )


def test_webui_and_runtime_manifest_validation_open_world_evolution_and_bounds(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    (tmp_path / "outside.html").write_text("<h1>escape</h1>", encoding="utf-8")

    # Open-world additive fields on webui/view/runtime load cleanly without breaking older hosts.
    install_wit_plugin(
        workspace,
        "v1-open-world",
        views=[{"id": "board", "title": "Board", "path": "./ui/board.html", "icon": "kanban"}],
        extra_webui_fields={"api": "nanobot:webui/bridge@1.0.0", "futureFlag": True},
        exports=[EXP_CTX, "nanobot:plugin/future-canvas@1.0.0"],
        extra_runtime_fields={"minHostVersion": "0.5.0"},
    )
    # Unsupported major or higher minor webui bridge API fails closed.
    for bad_name, api_str in (
        ("webui-major2", "nanobot:webui/bridge@2.0.0"),
        ("webui-minor1", "nanobot:webui/bridge@1.1.0"),
        ("webui-other-iface", "nanobot:webui/other@1.0.0"),
    ):
        install_wit_plugin(
            workspace,
            bad_name,
            webui_raw={"api": api_str, "views": [{"id": "board", "title": "B", "path": "./ui/board.html"}]},
        )
    # Invalid runtime interface syntax or empty exports fails closed.
    install_wit_plugin(
        workspace,
        "rt-bad-spec",
        runtime_raw={"command": "python3", "exports": ["context.provide"]},
    )
    install_wit_plugin(
        workspace,
        "rt-empty-exports",
        runtime_raw={"command": "python3", "exports": []},
    )
    install_wit_plugin(
        workspace,
        "dup-view",
        views=[
            {"id": "board", "title": "One", "path": "./ui/board.html"},
            {"id": "board", "title": "Two", "path": "./ui/board.html"},
        ],
    )
    install_wit_plugin(workspace, "escape-path", views=[{"id": "board", "title": "Escape", "path": "./../../outside.html"}])
    install_wit_plugin(
        workspace,
        "non-html",
        views=[{"id": "board", "title": "Script", "path": "./ui/board.js"}],
        html_files={"ui/board.js": "alert(1)"},
    )

    by_name = {plugin.name: plugin for plugin in discover_agent_plugins(workspace)}
    assert by_name["v1-open-world"].webui is not None
    assert [v.id for v in by_name["v1-open-world"].webui.views] == ["board"]
    assert by_name["v1-open-world"].runtime is not None
    for bad in ("webui-major2", "webui-minor1", "webui-other-iface", "dup-view", "escape-path", "non-html"):
        assert by_name[bad].webui is None
    assert by_name["rt-bad-spec"].runtime is None
    assert by_name["rt-empty-exports"].runtime is None


async def test_pure_ui_separate_grant_byte_verification_tamper_revocation_and_no_path_leak(tmp_path: Path) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"
    plugin_root, fp = install_wit_plugin(
        workspace,
        "pure-ui",
        views=[{"id": "notes", "title": "Notes Pad", "path": "./ui/notes.html"}],
        html_files={"ui/notes.html": "<!doctype html><html><body>Pure UI v1</body></html>"},
    )

    sessions = SessionManager(workspace)
    gateway = _make_gateway(workspace, config_path, sessions)
    token = gateway.tokens.issue_api_token(120)
    try:
        assert (await http_get_json(gateway, "/api/settings/mcp-presets", token=None))[0] == 401
        assert (await http_get_json(gateway, "/api/webui/plugin-views/pure-ui/notes", token=None))[0] == 401
        assert (await http_get_json(gateway, "/api/webui/plugin-views", token=token))[0] == 404

        set_agent_plugin_enabled(workspace, "pure-ui", True)
        st_before, _, err_before = await http_get_json(gateway, "/api/webui/plugin-views/pure-ui/notes", token=token)
        assert st_before == 403 and err_before["code"] == "view_not_authorized"

        st_presets, _, presets_http = await http_get_json(gateway, "/api/settings/mcp-presets", token=token)
        assert st_presets == 200
        serialized = json.dumps(presets_http)
        assert str(workspace) not in serialized and str(plugin_root) not in serialized
        row = next(item for item in presets_http["presets"] if item["name"] == "plugin-pure-ui")
        assert row["plugin_fingerprint"] == fp
        assert row["enabled"] is True and row["webui_authorized"] is False
        assert row["webui_views"] == [{"id": "notes", "title": "Notes Pad", "authorized": False}]

        wrong_mut = await gateway.http.dispatch_webui_mutation(
            Mock(), "plugin_views.authorize", {"plugin": "pure-ui", "enabled": True, "fingerprint": "0" * 64, "views": ["notes"]}
        )
        assert wrong_mut.status_code == 409

        grant_mut = await gateway.http.dispatch_webui_mutation(
            Mock(), "plugin_views.authorize", {"plugin": "pure-ui", "enabled": True, "fingerprint": fp, "views": ["notes"]}
        )
        assert grant_mut.status_code == 200 and grant_mut.result is not None and grant_mut.result["authorized"] is True

        st_doc, ctype_doc, doc = await http_get_json(gateway, "/api/webui/plugin-views/pure-ui/notes", token=token)
        assert st_doc == 200 and "application/json" in ctype_doc and "text/html" not in ctype_doc
        assert doc["html"] == "<!doctype html><html><body>Pure UI v1</body></html>"

        st_pure_rpc, body_pure_rpc = await http_post_view_json(
            gateway,
            "/api/webui/plugin-views/pure-ui/notes/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": doc["authorization_epoch"]},
            token=token,
        )
        assert st_pure_rpc == 403 and body_pure_rpc["error"]["code"] == "runtime_not_declared"
        assert (await http_get_json(gateway, "/api/webui/plugin-views/pure-ui/..%2Fplugin.json", token=token))[0] == 400

        (plugin_root / "ui" / "notes.html").write_text("<!doctype html><html><body>Tampered</body></html>", encoding="utf-8")
        st_mod, _, err_mod = await http_get_json(gateway, "/api/webui/plugin-views/pure-ui/notes", token=token)
        assert st_mod == 403 and err_mod["code"] == "package_modified"
        edited_row = next(r for r in mcp_presets_payload(config_path=config_path)["presets"] if r["name"] == "plugin-pure-ui")
        assert edited_row["webui_authorized"] is False and edited_row["webui_fingerprint_changed"] is True

        new_fp = agent_plugin_package_fingerprint(plugin_root)
        assert new_fp is not None and new_fp != fp
        assert (
            await gateway.http.dispatch_webui_mutation(
                Mock(), "plugin_views.authorize", {"plugin": "pure-ui", "enabled": True, "fingerprint": new_fp, "views": ["notes"]}
            )
        ).status_code == 200
        assert (
            await gateway.http.dispatch_webui_mutation(Mock(), "plugin_views.authorize", {"plugin": "pure-ui", "enabled": False})
        ).status_code == 200
        st_rev, _, err_rev = await http_get_json(gateway, "/api/webui/plugin-views/pure-ui/notes", token=token)
        assert st_rev == 403 and err_rev["code"] == "view_not_authorized"
    finally:
        await sessions.state.aclose()


async def test_dedicated_webui_rpc_two_plugin_isolation_capability_gate_and_hung_handler_containment(tmp_path: Path) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"

    root_a, fp_a = install_wit_plugin(
        workspace,
        "alpha-board",
        views=[{"id": "main", "title": "Alpha Main", "path": "./ui/board.html"}],
        exports=[EXP_VIEW],
        env={"PLUGIN_LABEL": "alpha"},
    )
    _, fp_b = install_wit_plugin(
        workspace,
        "beta-board",
        views=[{"id": "main", "title": "Beta Main", "path": "./ui/board.html"}],
        exports=[EXP_VIEW],
        env={"PLUGIN_LABEL": "beta"},
    )
    _, fp_tool_only = install_wit_plugin(
        workspace,
        "tool-only",
        views=[{"id": "main", "title": "Tool Only View", "path": "./ui/board.html"}],
        exports=[EXP_TOOLS, EXP_VIEW],
    )

    cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace)}},
        "plugins": {
            "webui": {
                "alpha-board": {"enabled": True, "fingerprint": fp_a, "views": ["main"]},
                "beta-board": {"enabled": True, "fingerprint": fp_b, "views": ["main"]},
                "tool-only": {"enabled": True, "fingerprint": fp_tool_only, "views": ["main"]},
            },
            "runtime": {
                "alpha-board": {"enabled": True, "fingerprint": fp_a, "exports": [EXP_VIEW], "webuiTimeoutMs": 1500, "maxWebuiResultBytes": 2048},
                "beta-board": {"enabled": True, "fingerprint": fp_b, "exports": [EXP_VIEW], "webuiTimeoutMs": 160, "maxWebuiResultBytes": 2048},
                "tool-only": {"enabled": True, "fingerprint": fp_tool_only, "exports": [EXP_TOOLS]},
            },
        },
    })
    save_config(cfg, config_path)

    sessions = SessionManager(workspace)
    ext = RuntimeExtensionManager.from_config(load_config(config_path), sessions=sessions, tools=ToolRegistry())
    gateway = _make_gateway(workspace, config_path, sessions, ext=ext)
    token = gateway.tokens.issue_api_token(120)
    pids: list[int] = []
    try:
        await ext.start()
        for name in ("alpha-board", "beta-board", "tool-only"):
            pid = ext.worker_pid(name)
            assert pid is not None and process_is_running(pid)
            pids.append(pid)

        epoch_tool = (await http_get_json(gateway, "/api/webui/plugin-views/tool-only/main", token=token))[2]["authorization_epoch"]
        epoch_alpha = (await http_get_json(gateway, "/api/webui/plugin-views/alpha-board/main", token=token))[2]["authorization_epoch"]
        epoch_beta = (await http_get_json(gateway, "/api/webui/plugin-views/beta-board/main", token=token))[2]["authorization_epoch"]

        assert (await http_post_view_json(gateway, "/api/webui/plugin-views/alpha-board/main/request", {"method": "items.list", "params": {}}, token=token))[0] == 400

        st_denied, body_denied = await http_post_view_json(
            gateway,
            "/api/webui/plugin-views/tool-only/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch_tool},
            token=token,
        )
        assert st_denied == 403 and body_denied["error"]["code"] == "capability_not_authorized"

        st_add, body_add = await http_post_view_json(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.add", "params": {"title": "Alpha Card 1"}, "authorizationEpoch": epoch_alpha},
            token=token,
        )
        assert st_add == 200 and body_add["ok"] is True
        assert body_add["result"]["items"] == [{"owner": "alpha", "view": "main", "title": "Alpha Card 1", "has_workspace": False}]

        st_beta, body_beta = await http_post_view_json(
            gateway,
            "/api/webui/plugin-views/beta-board/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch_beta},
            token=token,
        )
        assert st_beta == 200 and body_beta["result"] == {"owner": "beta", "items": []}

        hung_task = asyncio.create_task(
            http_post_view_json(
                gateway,
                "/api/webui/plugin-views/beta-board/main/request",
                {"method": "hang", "params": {}, "authorizationEpoch": epoch_beta},
                token=token,
            )
        )
        await asyncio.sleep(0.03)
        t0 = asyncio.get_running_loop().time()
        st_fast, body_fast = await http_post_view_json(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch_alpha},
            token=token,
        )
        assert st_fast == 200 and (asyncio.get_running_loop().time() - t0) < 0.5 and len(body_fast["result"]["items"]) == 1
        st_hung, body_hung = await hung_task
        assert st_hung == 504 and body_hung["error"]["code"] == "extension_timeout"

        st_err, body_err = await http_post_view_json(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "unknown.op", "params": {}, "authorizationEpoch": epoch_alpha},
            token=token,
        )
        assert st_err == 502 and body_err["error"]["code"] == "extension_rpc_error"
        assert "SENSITIVE_INTERNAL_PLUGIN_ERR" not in json.dumps(body_err)

        st_big, body_big = await http_post_view_json(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "oversize", "params": {}, "authorizationEpoch": epoch_alpha},
            token=token,
        )
        assert st_big == 502 and body_big["error"]["code"] == "oversize_result"

        (root_a / "ui" / "board.html").write_text("<h1>Modified</h1>", encoding="utf-8")
        st_mod, body_mod = await http_post_view_json(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch_alpha},
            token=token,
        )
        assert st_mod == 403 and body_mod["error"]["code"] == "package_modified"
    finally:
        await ext.aclose()
        await sessions.state.aclose()

    for pid in pids:
        assert not process_is_running(pid)


async def test_webui_authorization_epoch_blocks_stale_page_after_regrant_runtime_change_or_package_change(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    config_path = tmp_path / "host-config" / "config.json"

    root_a, fp_a = install_wit_plugin(
        workspace,
        "alpha-board",
        views=[{"id": "main", "title": "Alpha", "path": "./ui/board.html"}],
        exports=[EXP_VIEW],
    )
    cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace)}},
        "plugins": {"runtime": {"alpha-board": {"enabled": True, "fingerprint": fp_a, "exports": [EXP_VIEW], "webuiTimeoutMs": 1500}}},
    })
    save_config(cfg, config_path)

    sessions = SessionManager(workspace)
    ext = RuntimeExtensionManager.from_config(cfg, sessions=sessions, tools=ToolRegistry())
    gateway = _make_gateway(workspace, config_path, sessions, ext=ext)
    token = gateway.tokens.issue_api_token(300)

    await ext.start()
    try:
        assert gateway.plugin_views is not None
        assert (await gateway.plugin_views.mutate_authorization({"plugin": "alpha-board", "enabled": True, "fingerprint": fp_a, "views": ["main"]})).status_code == 200
        st_doc1, _, doc1 = await http_get_json(gateway, "/api/webui/plugin-views/alpha-board/main", token=token)
        assert st_doc1 == 200
        epoch1 = doc1["authorization_epoch"]
        assert isinstance(epoch1, str) and len(epoch1) >= 16 and epoch1 not in doc1["html"]

        st_ok, body_ok = await http_post_view_json(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.add", "params": {"title": "From Epoch 1"}, "authorizationEpoch": epoch1},
            token=token,
        )
        assert st_ok == 200 and body_ok["ok"] is True

        # Revoke and re-grant same fingerprint -> epoch1 rejected.
        assert (await gateway.plugin_views.mutate_authorization({"plugin": "alpha-board", "enabled": False})).status_code == 200
        assert (await gateway.plugin_views.mutate_authorization({"plugin": "alpha-board", "enabled": True, "fingerprint": fp_a, "views": ["main"]})).status_code == 200
        st_stale, body_stale = await http_post_view_json(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.add", "params": {"title": "Stale"}, "authorizationEpoch": epoch1},
            token=token,
        )
        assert st_stale == 403 and body_stale["error"]["code"] == "authorization_stale"

        epoch2 = (await http_get_json(gateway, "/api/webui/plugin-views/alpha-board/main", token=token))[2]["authorization_epoch"]
        assert epoch2 != epoch1

        # Live runtime disable & export removal both fail closed.
        live_cfg = load_config(config_path)
        live_cfg.plugins.runtime["alpha-board"].enabled = False
        save_config(live_cfg, config_path)
        st_off, body_off = await http_post_view_json(
            gateway, "/api/webui/plugin-views/alpha-board/main/request", {"method": "items.list", "params": {}, "authorizationEpoch": epoch2}, token=token
        )
        assert st_off == 403 and body_off["error"]["code"] == "runtime_not_authorized"

        live_cfg = load_config(config_path)
        live_cfg.plugins.runtime["alpha-board"].enabled = True
        live_cfg.plugins.runtime["alpha-board"].exports = [EXP_TOOLS]
        save_config(live_cfg, config_path)
        st_cap, body_cap = await http_post_view_json(
            gateway, "/api/webui/plugin-views/alpha-board/main/request", {"method": "items.list", "params": {}, "authorizationEpoch": epoch2}, token=token
        )
        assert st_cap == 403 and body_cap["error"]["code"] == "capability_not_authorized"

        live_cfg = load_config(config_path)
        live_cfg.plugins.runtime["alpha-board"].exports = [EXP_VIEW]
        save_config(live_cfg, config_path)
        orig_html = (root_a / "ui" / "board.html").read_text(encoding="utf-8")
        (root_a / "ui" / "board.html").write_text("<!doctype html><h1>Board v2</h1>", encoding="utf-8")
        st_mod, body_mod = await http_post_view_json(
            gateway, "/api/webui/plugin-views/alpha-board/main/request", {"method": "items.list", "params": {}, "authorizationEpoch": epoch2}, token=token
        )
        assert st_mod == 403 and body_mod["error"]["code"] == "package_modified"

        (root_a / "ui" / "board.html").write_text(orig_html, encoding="utf-8")
        assert (await gateway.plugin_views.mutate_authorization({"plugin": "alpha-board", "enabled": True, "fingerprint": fp_a, "views": ["main"]})).status_code == 200
        st_stale2, body_stale2 = await http_post_view_json(
            gateway, "/api/webui/plugin-views/alpha-board/main/request", {"method": "items.list", "params": {}, "authorizationEpoch": epoch2}, token=token
        )
        assert st_stale2 == 403 and body_stale2["error"]["code"] == "authorization_stale"
    finally:
        await ext.aclose()
        await sessions.state.aclose()


async def test_plugin_prefix_package_name_does_not_collide_with_unprefixed_sibling(tmp_path: Path) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"
    _, fp_foo = install_wit_plugin(workspace, "foo", views=[{"id": "main", "title": "Foo View", "path": "./ui/main.html"}], html_files={"ui/main.html": "<h1>FOO_PAGE</h1>"})
    _, fp_pref = install_wit_plugin(workspace, "plugin-foo", views=[{"id": "main", "title": "Plugin Foo", "path": "./ui/main.html"}], html_files={"ui/main.html": "<h1>PLUGIN_FOO_PAGE</h1>"})
    save_config(Config.model_validate({"agents": {"defaults": {"workspace": str(workspace)}}}), config_path)

    sessions = SessionManager(workspace)
    gateway = _make_gateway(workspace, config_path, sessions)
    token = gateway.tokens.issue_api_token(300)
    try:
        assert gateway.plugin_views is not None
        by_preset = {p["name"]: p for p in (await http_get_json(gateway, "/api/settings/mcp-presets", token=token))[2]["presets"]}
        assert "plugin-foo" in by_preset and "plugin-plugin-foo" in by_preset

        assert (await gateway.plugin_views.mutate_authorization({"plugin": "plugin-foo", "enabled": True, "fingerprint": fp_pref, "views": ["main"]})).status_code == 200
        assert "PLUGIN_FOO_PAGE" in (await http_get_json(gateway, "/api/webui/plugin-views/plugin-foo/main", token=token))[2]["html"]
        assert (await http_get_json(gateway, "/api/webui/plugin-views/foo/main", token=token))[0] == 403

        assert (await gateway.plugin_views.mutate_authorization({"plugin": "foo", "enabled": True, "fingerprint": fp_foo, "views": ["main"]})).status_code == 200
        assert (await gateway.plugin_views.mutate_authorization({"plugin": "plugin-foo", "enabled": False})).status_code == 200
        assert (await http_get_json(gateway, "/api/webui/plugin-views/plugin-foo/main", token=token))[0] == 403
        assert "FOO_PAGE" in (await http_get_json(gateway, "/api/webui/plugin-views/foo/main", token=token))[2]["html"]
    finally:
        await sessions.state.aclose()


async def test_runtime_only_plugins_report_live_gateway_status_and_ready_count_without_leaks(tmp_path: Path) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"

    root_a, fp_a = install_wit_plugin(workspace, "svc-running-a", exports=[EXP_CTX])
    _, fp_b = install_wit_plugin(workspace, "svc-running-b", exports=[EXP_EVT])
    _, fp_c = install_wit_plugin(workspace, "svc-not-started", exports=[EXP_CTX])
    install_wit_plugin(workspace, "svc-disabled", exports=[EXP_CTX])

    cfg_start = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace)}},
        "plugins": {
            "runtime": {
                "svc-running-a": {"enabled": True, "fingerprint": fp_a, "exports": [EXP_CTX]},
                "svc-running-b": {"enabled": True, "fingerprint": fp_b, "exports": [EXP_EVT]},
            }
        },
    })
    save_config(cfg_start, config_path)

    sessions = SessionManager(workspace)
    ext = RuntimeExtensionManager.from_config(cfg_start, sessions=sessions, tools=ToolRegistry())
    await ext.start()

    cfg_after = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace)}},
        "plugins": {
            "runtime": {
                "svc-running-a": {"enabled": True, "fingerprint": fp_a, "exports": [EXP_CTX]},
                "svc-running-b": {"enabled": True, "fingerprint": fp_b, "exports": [EXP_EVT]},
                "svc-not-started": {"enabled": True, "fingerprint": fp_c, "exports": [EXP_CTX]},
            }
        },
    })
    save_config(cfg_after, config_path)

    gateway = _make_gateway(workspace, config_path, sessions, ext=ext)
    token = gateway.tokens.issue_api_token(300)
    try:
        st, _, payload = await http_get_json(gateway, "/api/settings/mcp-presets", token=token)
        assert st == 200 and payload["installed_count"] == 2
        by_name = {item["name"]: item for item in payload["presets"]}

        for key in ("plugin-svc-running-a", "plugin-svc-running-b"):
            assert by_name[key]["runtime_service"] == {
                "declared": True, "authorized": True, "running": True, "fingerprint_changed": False, "status": "running"
            }
        assert by_name["plugin-svc-not-started"]["runtime_service"]["status"] == "authorized"
        assert by_name["plugin-svc-disabled"]["runtime_service"]["status"] == "disabled"
        assert str(root_a) not in json.dumps(by_name["plugin-svc-running-a"])

        set_agent_plugin_enabled(workspace, "svc-disabled", True)
        assert (await http_get_json(gateway, "/api/settings/mcp-presets", token=token))[2]["installed_count"] == 2

        worker_a = root_a / "worker.py"
        worker_a.write_text(worker_a.read_text(encoding="utf-8") + "\n# mutated\n", encoding="utf-8")
        mut_payload = (await http_get_json(gateway, "/api/settings/mcp-presets", token=token))[2]
        assert mut_payload["installed_count"] == 1
        assert next(i for i in mut_payload["presets"] if i["name"] == "plugin-svc-running-a")["runtime_service"]["status"] == "fingerprint_changed"

        cfg_rev = load_config(config_path)
        cfg_rev.plugins.runtime["svc-running-b"].enabled = False
        save_config(cfg_rev, config_path)
        rev_payload = (await http_get_json(gateway, "/api/settings/mcp-presets", token=token))[2]
        assert rev_payload["installed_count"] == 0
        assert next(i for i in rev_payload["presets"] if i["name"] == "plugin-svc-running-b")["runtime_service"]["status"] == "disabled"
    finally:
        await ext.aclose()
        await sessions.state.aclose()
