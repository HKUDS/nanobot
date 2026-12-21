from __future__ import annotations

import asyncio
import json
import os
import sys
import textwrap
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, Mock

import pytest
from aiohttp.test_utils import make_mocked_request
from websockets.datastructures import Headers
from websockets.http11 import Request as WsRequest

from nanobot.agent import plugins as agent_plugins
from nanobot.agent.plugins import (
    AGENT_PLUGIN_SCHEMA,
    agent_plugin_package_fingerprint,
    discover_agent_plugins,
    set_agent_plugin_enabled,
)
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config
from nanobot.process_runtime import process_is_running
from nanobot.runtime_extensions import RuntimeExtensionManager
from nanobot.session.manager import SessionManager
from nanobot.webui.gateway_services import GatewayServices, build_gateway_services
from nanobot.webui.mcp_presets_api import mcp_presets_payload

_BASE_PYTHON = Path(getattr(sys, "_base_executable", None) or sys.executable).resolve()
_PYTHON_COMMAND = _BASE_PYTHON.name
_PYTHON_BIN_DIR = str(_BASE_PYTHON.parent)


@pytest.fixture(autouse=True)
def _isolate_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    config_path.parent.mkdir(parents=True, exist_ok=True)
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    config_path.write_text(
        json.dumps({"agents": {"defaults": {"workspace": str(workspace)}}}),
        encoding="utf-8",
    )
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: config_path)
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    existing_path = os.environ.get("PATH", "")
    monkeypatch.setenv(
        "PATH",
        f"{_PYTHON_BIN_DIR}{os.pathsep}{existing_path}" if existing_path else _PYTHON_BIN_DIR,
    )


def _write_plugin(
    workspace: Path,
    name: str,
    *,
    views: list[dict[str, Any]] | None = None,
    webui_raw: Any = None,
    html_files: dict[str, str] | None = None,
    runtime_caps: list[str] | None = None,
    runtime_raw: Any = None,
    worker_script: str | None = None,
) -> tuple[Path, str | None]:
    root = workspace / "plugins" / name
    root.mkdir(parents=True, exist_ok=True)
    for rel, content in (html_files or {"ui/board.html": "<!doctype html><h1>Board</h1>"}).items():
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")

    nanobot_ext: dict[str, Any] = {"displayName": f"Plugin {name}"}
    if webui_raw is not None:
        nanobot_ext["webui"] = webui_raw
    elif views is not None:
        nanobot_ext["webui"] = {
            "protocolVersion": 1,
            "contributes": {"views": views},
        }
    if runtime_raw is not None:
        nanobot_ext["runtime"] = runtime_raw
    elif runtime_caps is not None:
        assert worker_script is not None
        (root / "worker.py").write_text(worker_script, encoding="utf-8")
        nanobot_ext["runtime"] = {
            "protocolVersion": 1,
            "command": _PYTHON_COMMAND,
            "args": ["-B", "${PLUGIN_ROOT}/worker.py"],
            "cwd": "${PLUGIN_DATA}",
            "capabilities": runtime_caps,
        }

    manifest = {
        "$schema": AGENT_PLUGIN_SCHEMA,
        "name": name,
        "version": "0.1.0",
        "description": f"Test package {name}.",
        "extensions": {"dev.nanobot": nanobot_ext},
    }
    (root / "plugin.json").write_text(json.dumps(manifest), encoding="utf-8")
    return root, agent_plugin_package_fingerprint(root)


async def _http_get(
    gateway: GatewayServices,
    path: str,
    *,
    token: str | None,
) -> tuple[int, str, dict[str, Any]]:
    hdrs = Headers()
    if token is not None:
        hdrs["Authorization"] = f"Bearer {token}"
    req = WsRequest(path, hdrs)
    conn = Mock(remote_address=("127.0.0.1", 54321))
    resp = await gateway.http.dispatch(conn, req)
    ctype = resp.headers.get("Content-Type", "")
    body = bytes(resp.body).decode("utf-8") if resp.body else "{}"
    data = json.loads(body) if body.startswith("{") else {"raw": body}
    return resp.status_code, ctype, data


async def _http_post_view(
    gateway: GatewayServices,
    path: str,
    payload_obj: object,
    *,
    token: str | None,
) -> tuple[int, dict[str, Any]]:
    body = json.dumps(payload_obj).encode("utf-8")
    headers: dict[str, str] = {
        "Content-Type": "application/json",
        "Content-Length": str(len(body)),
    }
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    stream = AsyncMock()
    stream.readexactly.return_value = body
    transport = Mock(is_closing=lambda: False)
    request = make_mocked_request(
        "POST",
        path,
        headers=headers,
        payload=stream,
        transport=transport,
    )
    resp = await gateway.handle_body_request(request)
    assert resp.headers.get("Cache-Control") == "no-store"
    assert resp.headers.get("X-Content-Type-Options") == "nosniff"
    return resp.status, json.loads(resp.body)


def test_webui_manifest_validation_rejects_escaping_duplicate_or_bad_version(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    (tmp_path / "outside.html").write_text("<h1>escape</h1>", encoding="utf-8")

    # Unified table covering webui & runtime protocolVersion strictness (only explicit int 1).
    version_cases: dict[str, dict[str, object]] = {
        "v1-ok": {"protocolVersion": 1},
        "v2-bad": {"protocolVersion": 2},
        "missing-ver": {},
        "snake-alias": {"protocol_version": 1},
        "both-keys": {"protocolVersion": 1, "protocol_version": 1},
        "bool-ver": {"protocolVersion": True},
        "str-ver": {"protocolVersion": "1"},
    }
    for name, ver_fields in version_cases.items():
        _write_plugin(
            workspace,
            name,
            webui_raw={
                **ver_fields,
                "contributes": {"views": [{"id": "board", "title": "Board", "path": "./ui/board.html"}]},
            },
            runtime_raw={
                **ver_fields,
                "command": "python3",
                "args": ["-c", "pass"],
                "capabilities": ["context.provide"],
            },
        )
    _write_plugin(
        workspace,
        "dup-view",
        views=[
            {"id": "board", "title": "One", "path": "./ui/board.html"},
            {"id": "board", "title": "Two", "path": "./ui/board.html"},
        ],
    )
    _write_plugin(
        workspace,
        "escape-path",
        views=[{"id": "board", "title": "Escape", "path": "./../../outside.html"}],
    )
    _write_plugin(
        workspace,
        "non-html",
        views=[{"id": "board", "title": "Script", "path": "./ui/board.js"}],
        html_files={"ui/board.js": "alert(1)"},
    )

    by_name = {plugin.name: plugin for plugin in discover_agent_plugins(workspace)}
    assert by_name["v1-ok"].webui is not None
    assert [v.id for v in by_name["v1-ok"].webui.views] == ["board"]
    assert by_name["v1-ok"].runtime is not None
    for bad in ("v2-bad", "missing-ver", "snake-alias", "both-keys", "bool-ver", "str-ver"):
        assert by_name[bad].webui is None
        assert by_name[bad].runtime is None
    assert by_name["dup-view"].webui is None
    assert by_name["escape-path"].webui is None
    assert by_name["non-html"].webui is None


async def test_pure_ui_separate_grant_byte_verification_tamper_revocation_and_no_path_leak(
    tmp_path: Path,
) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"
    plugin_root, fp = _write_plugin(
        workspace,
        "pure-ui",
        views=[{"id": "notes", "title": "Notes Pad", "path": "./ui/notes.html"}],
        html_files={"ui/notes.html": "<!doctype html><html><body>Pure UI v1</body></html>"},
    )
    assert fp is not None

    sessions = SessionManager(workspace)
    gateway = build_gateway_services(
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
    )
    token = gateway.tokens.issue_api_token(120)
    try:
        # 1. Unauthenticated discovery and document requests fail closed; standalone list route is removed.
        status_presets_unauth, _, _ = await _http_get(gateway, "/api/settings/mcp-presets", token=None)
        assert status_presets_unauth == 401
        status_doc_unauth, _, _ = await _http_get(
            gateway,
            "/api/webui/plugin-views/pure-ui/notes",
            token=None,
        )
        assert status_doc_unauth == 401
        status_removed_list, _, _ = await _http_get(gateway, "/api/webui/plugin-views", token=token)
        assert status_removed_list == 404

        # 2. Default-off, and enabling Skills/MCP must NOT grant WebUI views.
        set_agent_plugin_enabled(workspace, "pure-ui", True)
        status_before, _, err_before = await _http_get(
            gateway,
            "/api/webui/plugin-views/pure-ui/notes",
            token=token,
        )
        assert status_before == 403
        assert err_before["code"] == "view_not_authorized"

        # 3. Real Apps discovery (mcp-presets) exposes fingerprint + view metadata with zero filesystem paths.
        status_presets, _, presets_http = await _http_get(gateway, "/api/settings/mcp-presets", token=token)
        assert status_presets == 200
        serialized_presets = json.dumps(presets_http)
        assert str(workspace) not in serialized_presets
        assert str(plugin_root) not in serialized_presets
        plugin_row = next(row for row in presets_http["presets"] if row["name"] == "plugin-pure-ui")
        assert plugin_row["plugin_fingerprint"] == fp
        assert plugin_row["enabled"] is True  # Skills/MCP marker
        assert plugin_row["webui_authorized"] is False  # Separate WebUI view authority!
        assert plugin_row["webui_views"] == [{"id": "notes", "title": "Notes Pad", "authorized": False}]

        # 4. Wrong fingerprint is rejected with 409; matching reviewed fingerprint grants only the view.
        wrong_mut = await gateway.http.dispatch_webui_mutation(
            Mock(),
            "plugin_views.authorize",
            {"plugin": "pure-ui", "enabled": True, "fingerprint": "0" * 64, "views": ["notes"]},
        )
        assert wrong_mut.status_code == 409

        grant_mut = await gateway.http.dispatch_webui_mutation(
            Mock(),
            "plugin_views.authorize",
            {"plugin": "pure-ui", "enabled": True, "fingerprint": fp, "views": ["notes"]},
        )
        assert grant_mut.status_code == 200
        assert grant_mut.result is not None and grant_mut.result["authorized"] is True

        # 5. Document route serves JSON (never executable text/html on Gateway origin) with exact bytes.
        status_doc, ctype_doc, doc = await _http_get(
            gateway,
            "/api/webui/plugin-views/pure-ui/notes",
            token=token,
        )
        assert status_doc == 200
        assert "application/json" in ctype_doc
        assert "text/html" not in ctype_doc
        assert doc["html"] == "<!doctype html><html><body>Pure UI v1</body></html>"
        # Pure UI has no runtime worker: backend request fails closed with zero worker processes.
        status_pure_rpc, body_pure_rpc = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/pure-ui/notes/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": doc["authorization_epoch"]},
            token=token,
        )
        assert status_pure_rpc == 403
        assert body_pure_rpc["error"]["code"] == "runtime_not_declared"

        # Arbitrary path traversal routes fail closed.
        status_trav, _, _ = await _http_get(
            gateway,
            "/api/webui/plugin-views/pure-ui/..%2Fplugin.json",
            token=token,
        )
        assert status_trav == 400

        # 6. Editing installed bytes invalidates prior authority immediately.
        (plugin_root / "ui" / "notes.html").write_text(
            "<!doctype html><html><body>Tampered</body></html>",
            encoding="utf-8",
        )
        status_tampered, _, err_tampered = await _http_get(
            gateway,
            "/api/webui/plugin-views/pure-ui/notes",
            token=token,
        )
        assert status_tampered == 403
        assert err_tampered["code"] == "package_modified"

        presets_after_edit = mcp_presets_payload(config_path=config_path)
        edited_row = next(row for row in presets_after_edit["presets"] if row["name"] == "plugin-pure-ui")
        assert edited_row["webui_authorized"] is False
        assert edited_row["webui_fingerprint_changed"] is True

        # 7. Re-granting new fingerprint works, and revoking immediately blocks access.
        new_fp = agent_plugin_package_fingerprint(plugin_root)
        assert new_fp is not None and new_fp != fp
        regrant = await gateway.http.dispatch_webui_mutation(
            Mock(),
            "plugin_views.authorize",
            {"plugin": "pure-ui", "enabled": True, "fingerprint": new_fp, "views": ["notes"]},
        )
        assert regrant.status_code == 200

        revoke = await gateway.http.dispatch_webui_mutation(
            Mock(),
            "plugin_views.authorize",
            {"plugin": "pure-ui", "enabled": False},
        )
        assert revoke.status_code == 200
        status_revoked, _, err_revoked = await _http_get(
            gateway,
            "/api/webui/plugin-views/pure-ui/notes",
            token=token,
        )
        assert status_revoked == 403
        assert err_revoked["code"] == "view_not_authorized"
    finally:
        await sessions.state.aclose()


_WEBUI_WORKER_SCRIPT = textwrap.dedent(
    """\
    import json
    import os
    import sys
    import time
    from pathlib import Path

    data_dir = Path(os.environ["PLUGIN_DATA"])
    store = data_dir / "records.json"
    plugin_label = os.environ.get("PLUGIN_LABEL", "worker")

    def read_items():
        if not store.exists():
            return []
        return json.loads(store.read_text(encoding="utf-8"))

    def write_items(items):
        tmp = store.with_suffix(".tmp")
        tmp.write_text(json.dumps(items, ensure_ascii=False), encoding="utf-8")
        tmp.replace(store)

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        msg = json.loads(line)
        req_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}

        if method == "initialize":
            caps = list(params.get("capabilities") or [])
            res = {"protocolVersion": "1.0", "capabilities": caps}
            if "tool.call" in caps:
                res["tools"] = [{
                    "name": "secret_tool",
                    "description": "Chat-only tool.",
                    "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
                }]
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": res}) + "\\n")
            sys.stdout.flush()
        elif method == "webui.request":
            req = params.get("request") or {}
            op = req.get("method")
            op_params = req.get("params") or {}
            if op == "hang":
                time.sleep(5.0)
                res = {"hung": True}
            elif op == "oversize":
                res = {"blob": "X" * 5000}
            elif op == "items.add":
                items = read_items()
                items.append({
                    "owner": plugin_label,
                    "view": (params.get("view") or {}).get("id"),
                    "title": str(op_params.get("title", "")),
                    "has_workspace": "workspace" in (params.get("context") or {}),
                })
                write_items(items)
                res = {"owner": plugin_label, "items": items}
            elif op == "items.list":
                res = {"owner": plugin_label, "items": read_items()}
            else:
                sys.stdout.write(json.dumps({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32601, "message": "SENSITIVE_INTERNAL_PLUGIN_ERR"},
                }) + "\\n")
                sys.stdout.flush()
                continue
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": res}) + "\\n")
            sys.stdout.flush()
        elif method == "shutdown":
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}}) + "\\n")
            sys.stdout.flush()
            break
    """
)


async def test_dedicated_webui_rpc_two_plugin_isolation_capability_gate_and_hung_handler_containment(
    tmp_path: Path,
) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"

    root_a, fp_a = _write_plugin(
        workspace,
        "alpha-board",
        views=[{"id": "main", "title": "Alpha Main", "path": "./ui/board.html"}],
        runtime_caps=["webui.request"],
        worker_script=_WEBUI_WORKER_SCRIPT,
    )
    root_b, fp_b = _write_plugin(
        workspace,
        "beta-board",
        views=[{"id": "main", "title": "Beta Main", "path": "./ui/board.html"}],
        runtime_caps=["webui.request"],
        worker_script=_WEBUI_WORKER_SCRIPT,
    )
    _, fp_tool_only = _write_plugin(
        workspace,
        "tool-only",
        views=[{"id": "main", "title": "Tool Only View", "path": "./ui/board.html"}],
        runtime_caps=["tool.call", "webui.request"],
        worker_script=_WEBUI_WORKER_SCRIPT,
    )
    assert fp_a and fp_b and fp_tool_only

    # Embed distinct labels in manifest env so we verify zero cross-plugin routing or storage sharing.
    for root, label in ((root_a, "alpha"), (root_b, "beta")):
        manifest = json.loads((root / "plugin.json").read_text(encoding="utf-8"))
        manifest["extensions"]["dev.nanobot"]["runtime"]["env"] = {"PLUGIN_LABEL": label}
        (root / "plugin.json").write_text(json.dumps(manifest), encoding="utf-8")
    fp_a = agent_plugin_package_fingerprint(root_a)
    fp_b = agent_plugin_package_fingerprint(root_b)
    assert fp_a and fp_b

    cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace)}},
        "plugins": {
            "webui": {
                "alpha-board": {"enabled": True, "fingerprint": fp_a, "views": ["main"]},
                "beta-board": {"enabled": True, "fingerprint": fp_b, "views": ["main"]},
                "tool-only": {"enabled": True, "fingerprint": fp_tool_only, "views": ["main"]},
            },
            "runtime": {
                "alpha-board": {
                    "enabled": True,
                    "fingerprint": fp_a,
                    "capabilities": ["webui.request"],
                    "webuiTimeoutMs": 1500,
                    "maxWebuiResultBytes": 2048,
                },
                "beta-board": {
                    "enabled": True,
                    "fingerprint": fp_b,
                    "capabilities": ["webui.request"],
                    "webuiTimeoutMs": 160,
                    "maxWebuiResultBytes": 2048,
                },
                "tool-only": {
                    "enabled": True,
                    "fingerprint": fp_tool_only,
                    "capabilities": ["tool.call"],  # Deliberately NOT granting webui.request!
                },
            },
        },
    })
    save_config(cfg, config_path)

    sessions = SessionManager(workspace)
    tools = ToolRegistry()
    ext = RuntimeExtensionManager.from_config(load_config(config_path), sessions=sessions, tools=tools)
    gateway = build_gateway_services(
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
    token = gateway.tokens.issue_api_token(120)
    pids: list[int] = []
    try:
        await ext.start()
        for name in ("alpha-board", "beta-board", "tool-only"):
            pid = ext.worker_pid(name)
            assert pid is not None and process_is_running(pid)
            pids.append(pid)

        _, _, doc_tool = await _http_get(gateway, "/api/webui/plugin-views/tool-only/main", token=token)
        _, _, doc_alpha = await _http_get(gateway, "/api/webui/plugin-views/alpha-board/main", token=token)
        _, _, doc_beta = await _http_get(gateway, "/api/webui/plugin-views/beta-board/main", token=token)
        epoch_tool = doc_tool["authorization_epoch"]
        epoch_alpha = doc_alpha["authorization_epoch"]
        epoch_beta = doc_beta["authorization_epoch"]

        # 0. Missing authorizationEpoch fails closed with 400 (no legacy fallback).
        st_no_epoch, _ = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.list", "params": {}},
            token=token,
        )
        assert st_no_epoch == 400

        # 1. Separate runtime grant required: tool.call grant does NOT authorize webui.request.
        st_denied, body_denied = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/tool-only/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch_tool},
            token=token,
        )
        assert st_denied == 403
        assert body_denied["error"]["code"] == "capability_not_authorized"

        # 2. Alpha writes to its own PLUGIN_DATA with projected view.id and no implicit workspace.path.
        st_add, body_add = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.add", "params": {"title": "Alpha Card 1"}, "authorizationEpoch": epoch_alpha},
            token=token,
        )
        assert st_add == 200
        assert body_add["ok"] is True
        assert body_add["result"]["owner"] == "alpha"
        assert body_add["result"]["items"] == [{
            "owner": "alpha",
            "view": "main",
            "title": "Alpha Card 1",
            "has_workspace": False,
        }]

        # 3. Beta's storage and worker are completely isolated from Alpha.
        st_beta, body_beta = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/beta-board/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch_beta},
            token=token,
        )
        assert st_beta == 200
        assert body_beta["result"] == {"owner": "beta", "items": []}

        # 4. Hung handler on Beta times out cleanly without stalling concurrent requests to Alpha!
        hung_task = asyncio.create_task(
            _http_post_view(
                gateway,
                "/api/webui/plugin-views/beta-board/main/request",
                {"method": "hang", "params": {}, "authorizationEpoch": epoch_beta},
                token=token,
            )
        )
        await asyncio.sleep(0.03)
        t0 = asyncio.get_running_loop().time()
        st_alpha_fast, body_alpha_fast = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch_alpha},
            token=token,
        )
        alpha_elapsed = asyncio.get_running_loop().time() - t0
        assert st_alpha_fast == 200
        assert alpha_elapsed < 0.5
        assert len(body_alpha_fast["result"]["items"]) == 1

        st_hung, body_hung = await hung_task
        assert st_hung == 504
        assert body_hung["error"]["code"] == "extension_timeout"

        # 5. Sanitized RPC errors and bounded result sizes.
        st_rpc_err, body_rpc_err = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "unknown.op", "params": {}, "authorizationEpoch": epoch_alpha},
            token=token,
        )
        assert st_rpc_err == 502
        assert body_rpc_err["error"]["code"] == "extension_rpc_error"
        assert "SENSITIVE_INTERNAL_PLUGIN_ERR" not in json.dumps(body_rpc_err)

        st_big, body_big = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "oversize", "params": {}, "authorizationEpoch": epoch_alpha},
            token=token,
        )
        assert st_big == 502
        assert body_big["error"]["code"] == "oversize_result"

        # 6. Modifying Alpha's HTML on disk immediately blocks RPC without hitting the running worker.
        (root_a / "ui" / "board.html").write_text("<h1>Modified</h1>", encoding="utf-8")
        st_mod, body_mod = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch_alpha},
            token=token,
        )
        assert st_mod == 403
        assert body_mod["error"]["code"] == "package_modified"
    finally:
        await ext.aclose()
        await sessions.state.aclose()

    for pid in pids:
        assert not process_is_running(pid)


async def test_webui_authorization_epoch_blocks_stale_page_after_regrant_runtime_change_or_package_change(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    config_path = tmp_path / "host-config" / "config.json"

    root_a, fp_a = _write_plugin(
        workspace,
        "alpha-board",
        views=[{"id": "main", "title": "Alpha", "path": "./ui/board.html"}],
        runtime_caps=["webui.request"],
        worker_script=_WEBUI_WORKER_SCRIPT,
    )
    assert fp_a is not None

    cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace)}},
        "plugins": {
            "runtime": {
                "alpha-board": {
                    "enabled": True,
                    "fingerprint": fp_a,
                    "capabilities": ["webui.request"],
                    "webuiTimeoutMs": 1500,
                },
            },
        },
    })
    save_config(cfg, config_path)

    sessions = SessionManager(workspace)
    ext = RuntimeExtensionManager.from_config(cfg, sessions=sessions, tools=ToolRegistry())
    gateway = build_gateway_services(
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
    token = gateway.tokens.issue_api_token(300)

    await ext.start()
    try:
        # 1. Grant alpha-board and load document -> must include opaque authorization_epoch not in HTML.
        grant1 = await gateway.plugin_views.mutate_authorization({
            "plugin": "alpha-board",
            "enabled": True,
            "fingerprint": fp_a,
            "views": ["main"],
        })
        assert grant1.status_code == 200

        st_doc1, _, doc1 = await _http_get(
            gateway,
            "/api/webui/plugin-views/alpha-board/main",
            token=token,
        )
        assert st_doc1 == 200
        epoch1 = doc1.get("authorization_epoch")
        assert isinstance(epoch1, str) and len(epoch1) >= 16
        assert epoch1 not in doc1["html"]

        # Valid request with epoch1 succeeds.
        st_ok, body_ok = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.add", "params": {"title": "From Epoch 1"}, "authorizationEpoch": epoch1},
            token=token,
        )
        assert st_ok == 200 and body_ok["ok"] is True

        # 2. Revoke and re-grant the EXACT SAME fingerprint -> epoch1 must be rejected!
        revoke_res = await gateway.plugin_views.mutate_authorization({
            "plugin": "alpha-board",
            "enabled": False,
        })
        assert revoke_res.status_code == 200
        grant2 = await gateway.plugin_views.mutate_authorization({
            "plugin": "alpha-board",
            "enabled": True,
            "fingerprint": fp_a,
            "views": ["main"],
        })
        assert grant2.status_code == 200

        st_stale, body_stale = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.add", "params": {"title": "Stale Epoch 1"}, "authorizationEpoch": epoch1},
            token=token,
        )
        assert st_stale == 403
        assert body_stale["error"]["code"] == "authorization_stale"

        # Freshly reloaded document obtains a distinct epoch2 and succeeds.
        st_doc2, _, doc2 = await _http_get(
            gateway,
            "/api/webui/plugin-views/alpha-board/main",
            token=token,
        )
        assert st_doc2 == 200
        epoch2 = doc2["authorization_epoch"]
        assert epoch2 != epoch1

        st_ok2, body_ok2 = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch2},
            token=token,
        )
        assert st_ok2 == 200
        assert [item["title"] for item in body_ok2["result"]["items"]] == ["From Epoch 1"]

        # 3. Live runtime authorization revocation in config.json must reject even with epoch2!
        live_cfg = load_config(config_path)
        live_cfg.plugins.runtime["alpha-board"].enabled = False
        save_config(live_cfg, config_path)
        st_rt_off, body_rt_off = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch2},
            token=token,
        )
        assert st_rt_off == 403
        assert body_rt_off["error"]["code"] == "runtime_not_authorized"

        # Removing webui.request capability from runtime config also fails closed.
        live_cfg = load_config(config_path)
        live_cfg.plugins.runtime["alpha-board"].enabled = True
        live_cfg.plugins.runtime["alpha-board"].capabilities = ["tool.call"]
        save_config(live_cfg, config_path)
        st_rt_cap, body_rt_cap = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch2},
            token=token,
        )
        assert st_rt_cap == 403
        assert body_rt_cap["error"]["code"] == "capability_not_authorized"

        # Restore runtime authorization, then mutate package bytes and re-grant -> old epoch2 rejected!
        live_cfg = load_config(config_path)
        live_cfg.plugins.runtime["alpha-board"].capabilities = ["webui.request"]
        save_config(live_cfg, config_path)

        original_html = (root_a / "ui" / "board.html").read_text(encoding="utf-8")
        (root_a / "ui" / "board.html").write_text("<!doctype html><h1>Board v2</h1>", encoding="utf-8")
        st_mod, body_mod = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch2},
            token=token,
        )
        assert st_mod == 403
        assert body_mod["error"]["code"] == "package_modified"

        # Even if package bytes are restored and re-granted, epoch2 must remain permanently rejected.
        (root_a / "ui" / "board.html").write_text(original_html, encoding="utf-8")
        grant3 = await gateway.plugin_views.mutate_authorization({
            "plugin": "alpha-board",
            "enabled": True,
            "fingerprint": fp_a,
            "views": ["main"],
        })
        assert grant3.status_code == 200
        st_stale2, body_stale2 = await _http_post_view(
            gateway,
            "/api/webui/plugin-views/alpha-board/main/request",
            {"method": "items.list", "params": {}, "authorizationEpoch": epoch2},
            token=token,
        )
        assert st_stale2 == 403
        assert body_stale2["error"]["code"] == "authorization_stale"
    finally:
        await ext.aclose()
        await sessions.state.aclose()


async def test_plugin_prefix_package_name_does_not_collide_with_unprefixed_sibling(
    tmp_path: Path,
) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"
    _, fp_foo = _write_plugin(
        workspace,
        "foo",
        views=[{"id": "main", "title": "Foo View", "path": "./ui/main.html"}],
        html_files={"ui/main.html": "<!doctype html><h1>FOO_PAGE</h1>"},
    )
    _, fp_prefixed = _write_plugin(
        workspace,
        "plugin-foo",
        views=[{"id": "main", "title": "Plugin Foo View", "path": "./ui/main.html"}],
        html_files={"ui/main.html": "<!doctype html><h1>PLUGIN_FOO_PAGE</h1>"},
    )
    cfg = Config.model_validate({"agents": {"defaults": {"workspace": str(workspace)}}})
    save_config(cfg, config_path)

    sessions = SessionManager(workspace)
    gateway = build_gateway_services(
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
    )
    token = gateway.tokens.issue_api_token(300)
    try:
        # Apps catalog preserves legacy preset IDs ("plugin-foo" and "plugin-plugin-foo").
        st_presets, _, presets_before = await _http_get(gateway, "/api/settings/mcp-presets", token=token)
        assert st_presets == 200
        by_preset = {p["name"]: p for p in presets_before["presets"]}
        assert "plugin-foo" in by_preset and "plugin-plugin-foo" in by_preset

        # Authorizing package "plugin-foo" must grant ONLY "plugin-foo", never "foo".
        grant_prefixed = await gateway.plugin_views.mutate_authorization({
            "plugin": "plugin-foo",
            "enabled": True,
            "fingerprint": fp_prefixed,
            "views": ["main"],
        })
        assert grant_prefixed.status_code == 200
        assert grant_prefixed.result["plugin"] == "plugin-foo"

        st_doc_pref, _, doc_pref = await _http_get(gateway, "/api/webui/plugin-views/plugin-foo/main", token=token)
        assert st_doc_pref == 200
        assert "PLUGIN_FOO_PAGE" in doc_pref["html"]
        st_doc_foo, _, _ = await _http_get(gateway, "/api/webui/plugin-views/foo/main", token=token)
        assert st_doc_foo == 403

        # Authorizing "foo" independently grants "foo"; revoking "plugin-foo" must leave "foo" authorized!
        grant_foo = await gateway.plugin_views.mutate_authorization({
            "plugin": "foo",
            "enabled": True,
            "fingerprint": fp_foo,
            "views": ["main"],
        })
        assert grant_foo.status_code == 200
        revoke_prefixed = await gateway.plugin_views.mutate_authorization({
            "plugin": "plugin-foo",
            "enabled": False,
        })
        assert revoke_prefixed.status_code == 200

        st_doc_pref2, _, _ = await _http_get(gateway, "/api/webui/plugin-views/plugin-foo/main", token=token)
        assert st_doc_pref2 == 403
        st_doc_foo2, _, doc_foo2 = await _http_get(gateway, "/api/webui/plugin-views/foo/main", token=token)
        assert st_doc_foo2 == 200
        assert "FOO_PAGE" in doc_foo2["html"]
    finally:
        await sessions.state.aclose()


async def test_runtime_only_plugins_report_live_gateway_status_and_ready_count_without_leaks(
    tmp_path: Path,
) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"

    # Install 3 runtime-only packages (no WebUI views, no Skills, no MCP servers):
    # - svc-running-a, svc-running-b: authorized and actually started in Gateway
    # - svc-not-started: authorized in config AFTER Gateway startup (so configured but NOT running)
    # - svc-disabled: installed but NOT authorized
    root_a, fp_a = _write_plugin(
        workspace,
        "svc-running-a",
        runtime_caps=["context.provide"],
        worker_script=_WEBUI_WORKER_SCRIPT,
    )
    _, fp_b = _write_plugin(
        workspace,
        "svc-running-b",
        runtime_caps=["event.notify"],
        worker_script=_WEBUI_WORKER_SCRIPT,
    )
    _, fp_c = _write_plugin(
        workspace,
        "svc-not-started",
        runtime_caps=["context.provide"],
        worker_script=_WEBUI_WORKER_SCRIPT,
    )
    _, _ = _write_plugin(
        workspace,
        "svc-disabled",
        runtime_caps=["context.provide"],
        worker_script=_WEBUI_WORKER_SCRIPT,
    )
    assert fp_a and fp_b and fp_c

    cfg_start = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace)}},
        "plugins": {
            "runtime": {
                "svc-running-a": {
                    "enabled": True,
                    "fingerprint": fp_a,
                    "capabilities": ["context.provide"],
                },
                "svc-running-b": {
                    "enabled": True,
                    "fingerprint": fp_b,
                    "capabilities": ["event.notify"],
                },
            }
        },
    })
    save_config(cfg_start, config_path)

    sessions = SessionManager(workspace)
    ext = RuntimeExtensionManager.from_config(cfg_start, sessions=sessions, tools=ToolRegistry())
    await ext.start()

    # Now add svc-not-started to config WITHOUT starting a worker for it:
    # config allowed != actually running!
    cfg_after = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace)}},
        "plugins": {
            "runtime": {
                "svc-running-a": {
                    "enabled": True,
                    "fingerprint": fp_a,
                    "capabilities": ["context.provide"],
                },
                "svc-running-b": {
                    "enabled": True,
                    "fingerprint": fp_b,
                    "capabilities": ["event.notify"],
                },
                "svc-not-started": {
                    "enabled": True,
                    "fingerprint": fp_c,
                    "capabilities": ["context.provide"],
                },
            }
        },
    })
    save_config(cfg_after, config_path)

    gateway = build_gateway_services(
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
    token = gateway.tokens.issue_api_token(300)
    try:
        st, _, payload = await _http_get(gateway, "/api/settings/mcp-presets", token=token)
        assert st == 200
        # Exactly 2 actually running services count as ready/installed (NOT 0, NOT 3).
        assert payload["installed_count"] == 2
        by_name = {item["name"]: item for item in payload["presets"]}

        for running_key in ("plugin-svc-running-a", "plugin-svc-running-b"):
            row = by_name[running_key]
            assert row["enabled"] is False
            assert row["runtime_service"] == {
                "declared": True,
                "authorized": True,
                "running": True,
                "fingerprint_changed": False,
                "status": "running",
            }
            assert row["plugin_fingerprint"]

        not_started = by_name["plugin-svc-not-started"]
        assert not_started["enabled"] is False
        assert not_started["runtime_service"] == {
            "declared": True,
            "authorized": True,
            "running": False,
            "fingerprint_changed": False,
            "status": "authorized",
        }

        disabled = by_name["plugin-svc-disabled"]
        assert disabled["enabled"] is False
        assert disabled["runtime_service"] == {
            "declared": True,
            "authorized": False,
            "running": False,
            "fingerprint_changed": False,
            "status": "disabled",
        }

        # Never leak filesystem paths, worker commands, or args in catalog JSON.
        serialized = json.dumps(by_name["plugin-svc-running-a"])
        assert str(root_a) not in serialized
        assert "worker.py" not in serialized
        assert "PLUGIN_DATA" not in serialized

        # R33-3: Legacy Skills/MCP enabled marker on a pure runtime-only plugin
        # must NOT inflate installed_count or mark the runtime service active.
        from nanobot.agent.plugins import set_agent_plugin_enabled

        set_agent_plugin_enabled(workspace, "svc-disabled", True)
        st_legacy, _, payload_legacy = await _http_get(gateway, "/api/settings/mcp-presets", token=token)
        assert st_legacy == 200
        assert payload_legacy["installed_count"] == 2
        by_name_legacy = {item["name"]: item for item in payload_legacy["presets"]}
        assert by_name_legacy["plugin-svc-disabled"]["runtime_service"]["status"] == "disabled"

        # R33-4: Mutating worker.py of a currently running runtime plugin must
        # report status="fingerprint_changed" (NOT "running") and drop it from installed_count.
        worker_a = root_a / "worker.py"
        worker_a.write_text(worker_a.read_text(encoding="utf-8") + "\n# mutated\n", encoding="utf-8")
        st_mut, _, payload_mut = await _http_get(gateway, "/api/settings/mcp-presets", token=token)
        assert st_mut == 200
        assert payload_mut["installed_count"] == 1
        by_name_mut = {item["name"]: item for item in payload_mut["presets"]}
        assert by_name_mut["plugin-svc-running-a"]["runtime_service"] == {
            "declared": True,
            "authorized": False,
            "running": True,
            "fingerprint_changed": True,
            "status": "fingerprint_changed",
        }

        # Revoking runtime authorization while old worker process is still alive
        # must report status="disabled" and drop it from installed_count too.
        cfg_revoked = load_config(config_path)
        cfg_revoked.plugins.runtime["svc-running-b"].enabled = False
        save_config(cfg_revoked, config_path)
        st_rev, _, payload_rev = await _http_get(gateway, "/api/settings/mcp-presets", token=token)
        assert st_rev == 200
        assert payload_rev["installed_count"] == 0
        by_name_rev = {item["name"]: item for item in payload_rev["presets"]}
        assert by_name_rev["plugin-svc-running-b"]["runtime_service"] == {
            "declared": True,
            "authorized": False,
            "running": True,
            "fingerprint_changed": False,
            "status": "disabled",
        }
    finally:
        await ext.aclose()
        await sessions.state.aclose()
