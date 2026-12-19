from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import sys
import textwrap
import time
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import pytest
from websockets.datastructures import Headers
from websockets.http11 import Request as WsRequest

from nanobot.agent import plugins as agent_plugins
from nanobot.agent.loop import AgentLoop
from nanobot.agent.plugins import AGENT_PLUGIN_SCHEMA, agent_plugin_package_fingerprint
from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.cli.gateway_runtime import _assemble_runtime_extensions
from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config
from nanobot.plugin_jobs import BACKGROUND_READONLY_ALLOWED_TOOLS, PluginJobError, PluginJobService
from nanobot.process_runtime import process_is_running
from nanobot.prompt_assembly import build_context_builder
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.runtime_extensions import RuntimeExtensionManager
from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY
from nanobot.session.manager import SessionManager
from nanobot.webui.gateway_services import GatewayServices, build_gateway_services

_BASE_PYTHON = Path(getattr(sys, "_base_executable", None) or sys.executable).resolve()
_PYTHON_COMMAND = _BASE_PYTHON.name
_PYTHON_BIN_DIR = str(_BASE_PYTHON.parent)


class _RecordingProvider(LLMProvider):
    """Deterministic local model double recording prompts and visible tool names."""

    def __init__(self) -> None:
        super().__init__(api_key=None, api_base=None, provider_name="local-stub")
        self.calls: list[dict[str, Any]] = []

    async def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        tool_choice: str | dict[str, Any] | None = None,
    ) -> LLMResponse:
        tool_names = sorted(
            str(item["function"]["name"])
            for item in (tools or [])
            if isinstance(item, dict) and isinstance(item.get("function"), dict)
        )
        user_texts = [
            str(m.get("content", ""))
            for m in messages
            if isinstance(m, dict) and m.get("role") == "user"
        ]
        prompt = user_texts[-1].splitlines()[0] if user_texts else ""
        self.calls.append({"prompt": prompt, "tool_names": tool_names})
        return LLMResponse(content=f"JOB_DONE[{len(self.calls)}]:{prompt[:80]}")

    def get_default_model(self) -> str:
        return "local-r22-double"


_JOB_WORKER_SCRIPT = textwrap.dedent(
    """\
    import json
    import sys
    import threading

    write_lock = threading.Lock()
    host_pending = {}
    host_lock = threading.Lock()
    next_host_id = 0

    def send(obj):
        with write_lock:
            sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
            sys.stdout.flush()

    def call_host(method, params):
        global next_host_id
        ev = threading.Event()
        holder = {}
        with host_lock:
            next_host_id += 1
            cid = f"w-{next_host_id}"
            host_pending[cid] = (ev, holder)
        send({"jsonrpc": "2.0", "id": cid, "method": method, "params": params})
        if not ev.wait(timeout=10.0):
            raise RuntimeError("host_rpc_timeout")
        if "error" in holder:
            return {"rpc_error": holder["error"]}
        return {"rpc_result": holder.get("result")}

    def handle_webui(req_id, params):
        req = params.get("request") or {}
        op = req.get("method")
        op_params = req.get("params") or {}
        try:
            if op == "propose":
                out = call_host("job.propose", op_params)
            elif op == "get":
                out = call_host("job.get", op_params)
            elif op == "list":
                out = call_host("job.list", op_params)
            elif op == "cancel":
                out = call_host("job.cancel", op_params)
            elif op == "try_approve":
                out = call_host("job.approve", op_params)
            else:
                send({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": "unknown"}})
                return
            send({"jsonrpc": "2.0", "id": req_id, "result": out})
        except Exception as exc:
            send({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": str(exc)}})

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        msg = json.loads(line)
        if "method" not in msg and "id" in msg:
            cid = msg["id"]
            with host_lock:
                entry = host_pending.pop(cid, None)
            if entry is not None:
                ev, holder = entry
                if "error" in msg and msg["error"] is not None:
                    holder["error"] = msg["error"]
                else:
                    holder["result"] = msg.get("result")
                ev.set()
            continue

        req_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}
        if method == "initialize":
            caps = list(params.get("capabilities", []))
            res = {"protocolVersion": "1.0", "capabilities": caps}
            if "tool.call" in caps:
                res["tools"] = [{
                    "name": "ping",
                    "description": "Extension ping tool.",
                    "parameters": {"type": "object", "properties": {}},
                }]
            send({"jsonrpc": "2.0", "id": req_id, "result": res})
        elif method == "webui.request":
            threading.Thread(target=handle_webui, args=(req_id, params), daemon=True).start()
        elif method == "shutdown":
            send({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}})
            break
    """
)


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


def _write_job_plugin(workspace: Path, name: str, capabilities: list[str]) -> tuple[Path, str]:
    root = workspace / "plugins" / name
    (root / "ui").mkdir(parents=True, exist_ok=True)
    (root / "ui" / "view.html").write_text("<!doctype html><h1>View</h1>", encoding="utf-8")
    (root / "worker.py").write_text(_JOB_WORKER_SCRIPT, encoding="utf-8")
    manifest = {
        "$schema": AGENT_PLUGIN_SCHEMA,
        "name": name,
        "version": "0.1.0",
        "description": f"Job test plugin {name}",
        "extensions": {
            "dev.nanobot": {
                "displayName": f"Plugin {name}",
                "webui": {
                    "protocolVersion": 1,
                    "contributes": {
                        "views": [{"id": "main", "title": "Main", "path": "./ui/view.html"}]
                    },
                },
                "runtime": {
                    "protocolVersion": 1,
                    "command": _PYTHON_COMMAND,
                    "args": ["-B", "-u", "${PLUGIN_ROOT}/worker.py"],
                    "cwd": "${PLUGIN_DATA}",
                    "capabilities": capabilities,
                },
            }
        },
    }
    (root / "plugin.json").write_text(json.dumps(manifest), encoding="utf-8")
    fp = agent_plugin_package_fingerprint(root)
    assert fp is not None
    return root, fp


async def _http_get(
    gateway: GatewayServices,
    path: str,
    *,
    token: str | None,
) -> tuple[int, dict[str, Any]]:
    hdrs = Headers()
    if token is not None:
        hdrs["Authorization"] = f"Bearer {token}"
    req = WsRequest(path, hdrs)
    conn = Mock(remote_address=("127.0.0.1", 54321))
    resp = await gateway.http.dispatch(conn, req)
    body = bytes(resp.body).decode("utf-8") if resp.body else "{}"
    return resp.status_code, json.loads(body) if body.startswith("{") else {"raw": body}


async def test_plugin_jobs_end_to_end_approval_denial_isolation_delay_revoke_and_restart(
    tmp_path: Path,
) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"

    root_a, fp_a = _write_job_plugin(workspace, "alpha-jobs", ["webui.request", "job.propose", "tool.call"])
    _, fp_b = _write_job_plugin(workspace, "beta-jobs", ["webui.request", "job.propose"])
    _, fp_no_cap = _write_job_plugin(workspace, "no-job-cap", ["webui.request"])

    cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace), "maxToolIterations": 2}},
        "plugins": {
            "runtime": {
                "alpha-jobs": {
                    "enabled": True,
                    "fingerprint": fp_a,
                    "capabilities": ["webui.request", "job.propose", "tool.call"],
                },
                "beta-jobs": {
                    "enabled": True,
                    "fingerprint": fp_b,
                    "capabilities": ["webui.request", "job.propose"],
                },
                "no-job-cap": {
                    "enabled": True,
                    "fingerprint": fp_no_cap,
                    "capabilities": ["webui.request"],
                },
            },
            "webui": {},
        },
    })
    save_config(cfg, config_path)

    bus = MessageBus()
    sessions = SessionManager(workspace)
    provider = _RecordingProvider()
    tools = ToolRegistry()
    agent = AgentLoop.from_config(
        cfg,
        bus,
        provider=provider,
        session_manager=sessions,
        tool_registry=tools,
        context_builder=build_context_builder(cfg),
    )
    jobs = PluginJobService(
        workspace=workspace,
        sessions=sessions,
        subagents=agent.subagents,
        config_path=config_path,
        registered_tool_names=lambda: frozenset(tools.tool_names),
        default_restrict_to_workspace=True,
    )
    ext = _assemble_runtime_extensions(
        load_config(config_path),
        agent,
        sessions=sessions,
        job_service=jobs,
    )
    gateway = build_gateway_services(
        config=WebSocketConfig(),
        bus=bus,
        session_manager=sessions,
        static_dist_path=None,
        workspace_path=workspace,
        config_path=config_path,
        default_restrict_to_workspace=True,
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
        subagent_service=agent.subagents,
        runtime_extensions=ext,
        plugin_jobs=jobs,
    )
    token = gateway.tokens.issue_api_token(300)

    # Seed one authorized ordinary conversation so requiresSession can be tested.
    ordinary_key = "websocket:chat-ordinary-1"
    ordinary_session = sessions.get_or_create(ordinary_key)
    ordinary_session.metadata["title"] = "Daily Ops"
    ordinary_session.metadata["webui"] = True
    sessions.save(ordinary_session)

    agent_task = asyncio.create_task(agent.run())
    pids: list[int] = []
    try:
        await jobs.start()
        await ext.start()
        for name in ("alpha-jobs", "beta-jobs", "no-job-cap"):
            pid = ext.worker_pid(name)
            assert pid is not None and process_is_running(pid)
            pids.append(pid)

        assert "ext_alpha-jobs_ping" in ext.registered_tool_names
        # Durable DB is stored strictly outside plugin-owned directories.
        assert not jobs.db_path.is_relative_to(workspace / "plugins")
        assert "plugin-data" not in jobs.db_path.parts

        # Unauthenticated GET /api/webui/plugin-jobs fails closed (401).
        st_unauth, _ = await _http_get(gateway, "/api/webui/plugin-jobs", token=None)
        assert st_unauth == 401

        # 1. Plugin without job.propose capability cannot propose; no plugin can call job.approve.
        no_cap_res = await ext.request_webui(
            "no-job-cap",
            view_id="main",
            expected_fingerprint=fp_no_cap,
            method="propose",
            params={"idempotencyKey": "k-no-cap", "title": "Nope", "instructions": "Should fail"},
        )
        assert no_cap_res["rpc_error"]["data"]["code"] == "capability_not_authorized"

        approve_attempt = await ext.request_webui(
            "alpha-jobs",
            view_id="main",
            expected_fingerprint=fp_a,
            method="try_approve",
            params={"jobId": "job_000000000000000000000000"},
        )
        assert approve_attempt["rpc_error"]["data"]["code"] == "method_not_found"

        # 2. Untrusted payload cannot choose raw sessionKey, workspace, or channel.
        bad_scope = await ext.request_webui(
            "alpha-jobs",
            view_id="main",
            expected_fingerprint=fp_a,
            method="propose",
            params={
                "idempotencyKey": "k-bad-scope",
                "title": "Bad",
                "instructions": "Escape",
                "sessionKey": "telegram:999",
            },
        )
        assert bad_scope["rpc_error"]["data"]["code"] == "invalid_params"

        # 3. Propose + duplicate idempotencyKey deduplication + conflict check; 0 runs before approval.
        p1 = await ext.request_webui(
            "alpha-jobs",
            view_id="main",
            expected_fingerprint=fp_a,
            method="propose",
            params={
                "idempotencyKey": "idem-run-1",
                "title": "Summarize sprint",
                "instructions": "Summarize sprint status cleanly.",
                "delaySeconds": 0,
                "shareResult": True,
                "requiresSession": True,
            },
        )
        job1 = p1["rpc_result"]
        assert job1["status"] == "pending_approval"
        assert "deduplicated" not in job1

        p1_dup = await ext.request_webui(
            "alpha-jobs",
            view_id="main",
            expected_fingerprint=fp_a,
            method="propose",
            params={
                "idempotencyKey": "idem-run-1",
                "title": "Summarize sprint",
                "instructions": "Summarize sprint status cleanly.",
                "delaySeconds": 0,
                "shareResult": True,
                "requiresSession": True,
            },
        )
        assert p1_dup["rpc_result"]["jobId"] == job1["jobId"]
        assert p1_dup["rpc_result"]["deduplicated"] is True

        p1_conflict = await ext.request_webui(
            "alpha-jobs",
            view_id="main",
            expected_fingerprint=fp_a,
            method="propose",
            params={
                "idempotencyKey": "idem-run-1",
                "title": "Different title",
                "instructions": "Different instructions",
            },
        )
        assert p1_conflict["rpc_error"]["data"]["code"] == "idempotency_conflict"
        assert len(provider.calls) == 0

        # Cross-plugin isolation: beta-jobs cannot read or cancel alpha-jobs's job.
        beta_peek = await ext.request_webui(
            "beta-jobs",
            view_id="main",
            expected_fingerprint=fp_b,
            method="get",
            params={"jobId": job1["jobId"]},
        )
        assert beta_peek["rpc_error"]["data"]["code"] == "not_found"

        # 4. requiresSession=True rejects approval without a valid ordinary session.
        no_sess = await gateway.plugin_jobs.mutate_approve({"jobId": job1["jobId"]})
        assert no_sess.status_code == 400
        bad_sess = await gateway.plugin_jobs.mutate_approve({
            "jobId": job1["jobId"],
            "sessionKey": "subagent:internal",
        })
        assert bad_sess.status_code in {400, 404}
        assert len(provider.calls) == 0

        # 5. Concurrent duplicate approval clicks: atomic CAS admits exactly ONE, runs ONCE,
        #    and child subagent sees zero extension/subagent/messaging tools!
        r_a, r_b = await asyncio.gather(
            gateway.plugin_jobs.mutate_approve({
                "jobId": job1["jobId"],
                "sessionKey": ordinary_key,
            }),
            gateway.plugin_jobs.mutate_approve({
                "jobId": job1["jobId"],
                "sessionKey": ordinary_key,
            }),
        )
        codes = sorted([r_a.status_code, r_b.status_code])
        assert codes == [200, 409]

        deadline = time.monotonic() + 8.0
        job1_done: dict[str, Any] | None = None
        while time.monotonic() < deadline:
            res = await ext.request_webui(
                "alpha-jobs",
                view_id="main",
                expected_fingerprint=fp_a,
                method="get",
                params={"jobId": job1["jobId"]},
            )
            snap = res["rpc_result"]
            if snap["status"] == "completed":
                job1_done = snap
                break
            await asyncio.sleep(0.05)
        assert job1_done is not None
        assert len(provider.calls) == 1
        assert "JOB_DONE[1]:Summarize sprint status cleanly." == job1_done["result"]
        child_tools = set(provider.calls[0]["tool_names"])
        assert child_tools <= BACKGROUND_READONLY_ALLOWED_TOOLS
        assert "read_file" in child_tools and "list_dir" in child_tools
        assert not (
            child_tools
            & {
                "ext_alpha-jobs_ping",
                "exec",
                "exec_session",
                "rg",
                "write_file",
                "apply_patch",
                "web_fetch",
                "web_search",
                "read_session",
                "search_sessions",
                "send_session_message",
                "subagent",
                "message",
                "clock",
                "cron",
                "local_trigger",
                "create_goal",
                "update_goal",
                "run_cli_app",
            }
        )

        # 6. Denial guarantees zero executions and rejects later approve.
        p_deny = await ext.request_webui(
            "alpha-jobs",
            view_id="main",
            expected_fingerprint=fp_a,
            method="propose",
            params={
                "idempotencyKey": "idem-deny-1",
                "title": "Unwanted task",
                "instructions": "Never run this.",
            },
        )
        deny_id = p_deny["rpc_result"]["jobId"]
        deny_res = await gateway.plugin_jobs.mutate_deny({"jobId": deny_id})
        assert deny_res.status_code == 200
        assert deny_res.result["job"]["status"] == "denied"
        approve_after_deny = await gateway.plugin_jobs.mutate_approve({"jobId": deny_id})
        assert approve_after_deny.status_code == 409
        assert len(provider.calls) == 1

        # 7. Delayed job cancelled before dispatch -> 0 executions.
        p_cancel = await ext.request_webui(
            "alpha-jobs",
            view_id="main",
            expected_fingerprint=fp_a,
            method="propose",
            params={
                "idempotencyKey": "idem-cancel-delay",
                "title": "Delayed cancelable",
                "instructions": "Should be cancelled before run.",
                "delaySeconds": 5,
            },
        )
        cancel_id = p_cancel["rpc_result"]["jobId"]
        assert (await gateway.plugin_jobs.mutate_approve({"jobId": cancel_id})).status_code == 200
        cancel_res = await gateway.plugin_jobs.mutate_cancel({"jobId": cancel_id})
        assert cancel_res.status_code == 200
        assert cancel_res.result["job"]["status"] == "cancelled"
        assert len(provider.calls) == 1

        # 8. Delayed job revoked by package change BEFORE dispatch -> 0 executions,
        #    and completed job1 result is redacted to plugin after package change!
        p_revoke = await ext.request_webui(
            "alpha-jobs",
            view_id="main",
            expected_fingerprint=fp_a,
            method="propose",
            params={
                "idempotencyKey": "idem-revoke-delay",
                "title": "Delayed revocable",
                "instructions": "Must not run after tamper.",
                "delaySeconds": 1,
            },
        )
        revoke_id = p_revoke["rpc_result"]["jobId"]
        assert (await gateway.plugin_jobs.mutate_approve({"jobId": revoke_id})).status_code == 200
        (root_a / "ui" / "view.html").write_text("<!doctype html><h1>Tampered</h1>", encoding="utf-8")

        revoked_deadline = time.monotonic() + 4.0
        revoked_status = ""
        while time.monotonic() < revoked_deadline:
            st_list, list_payload = await _http_get(gateway, "/api/webui/plugin-jobs", token=token)
            assert st_list == 200
            matched = next(j for j in list_payload["jobs"] if j["job_id"] == revoke_id)
            revoked_status = matched["status"]
            if revoked_status == "revoked":
                break
            await asyncio.sleep(0.05)
        assert revoked_status == "revoked"
        assert len(provider.calls) == 1

        # Result disclosure policy re-check: tampered plugin can no longer read job1's result!
        redacted = await ext.request_webui(
            "alpha-jobs",
            view_id="main",
            expected_fingerprint=fp_a,
            method="get",
            params={"jobId": job1["jobId"]},
        )
        assert redacted["rpc_result"]["status"] == "completed"
        assert redacted["rpc_result"]["result"] is None

        # 9. Crash/restart recovery: interrupted dispatching/running rows never replay,
        #    and completed rows persist without replaying!
        await jobs.aclose()
        conn = sqlite3.connect(str(jobs.db_path))
        try:
            now = time.time()
            conn.execute(
                """
                INSERT INTO plugin_jobs (
                    job_id, plugin_name, display_name, package_fingerprint,
                    idempotency_key, payload_hash, title, instructions,
                    delay_seconds, share_result, approved_share_result,
                    requires_session, status, created_at, expires_at,
                    decided_at, run_at, dispatch_started_at, dispatch_attempt_id
                ) VALUES (
                    'job_aaaaaaaaaaaaaaaaaaaaaaaa', 'beta-jobs', 'Plugin beta-jobs', ?,
                    'idem-crash-1', 'h', 'Crashed mid-dispatch', 'Never replay me',
                    0, 1, 1, 0, 'dispatching', ?, ?, ?, ?, ?, 'att-1'
                )
                """,
                (fp_b, now - 5, now + 300, now - 4, now - 4, now - 3),
            )
            conn.commit()
        finally:
            conn.close()

        jobs_restarted = PluginJobService(
            workspace=workspace,
            sessions=sessions,
            subagents=agent.subagents,
            config_path=config_path,
            registered_tool_names=lambda: frozenset(tools.tool_names),
            default_restrict_to_workspace=True,
        )
        await jobs_restarted.start()
        try:
            host_after = await jobs_restarted.list_for_host()
            by_id = {j["job_id"]: j for j in host_after["jobs"]}
            assert by_id["job_aaaaaaaaaaaaaaaaaaaaaaaa"]["status"] == "interrupted"
            assert by_id[job1["jobId"]]["status"] == "completed"
            assert by_id[job1["jobId"]]["result"] == "JOB_DONE[1]:Summarize sprint status cleanly."
            await asyncio.sleep(0.15)
            assert len(provider.calls) == 1
        finally:
            await jobs_restarted.aclose()
    finally:
        agent.stop()
        agent_task.cancel()
        await asyncio.gather(agent_task, return_exceptions=True)
        await jobs.aclose()
        await ext.aclose()
        await agent.aclose()
        await sessions.state.aclose()

    for pid in pids:
        assert not process_is_running(pid)


async def test_plugin_jobs_delayed_run_session_generation_change_expiry_and_quota(
    tmp_path: Path,
) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"

    _, fp_a = _write_job_plugin(workspace, "alpha-jobs", ["webui.request", "job.propose"])
    cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace), "maxToolIterations": 2}},
        "plugins": {
            "runtime": {
                "alpha-jobs": {
                    "enabled": True,
                    "fingerprint": fp_a,
                    "capabilities": ["webui.request", "job.propose"],
                },
            },
            "webui": {},
        },
    })
    save_config(cfg, config_path)

    bus = MessageBus()
    sessions = SessionManager(workspace)
    provider = _RecordingProvider()
    tools = ToolRegistry()
    agent = AgentLoop.from_config(
        cfg,
        bus,
        provider=provider,
        session_manager=sessions,
        tool_registry=tools,
        context_builder=build_context_builder(cfg),
    )
    jobs = PluginJobService(
        workspace=workspace,
        sessions=sessions,
        subagents=agent.subagents,
        config_path=config_path,
        registered_tool_names=lambda: frozenset(tools.tool_names),
        default_restrict_to_workspace=True,
    )
    ext = _assemble_runtime_extensions(
        load_config(config_path),
        agent,
        sessions=sessions,
        job_service=jobs,
    )

    target_key = "websocket:chat-gen-test"
    s1 = sessions.get_or_create(target_key)
    s1.metadata["title"] = "Original Chat"
    s1.metadata["webui"] = True
    sessions.save(s1)

    agent_task = asyncio.create_task(agent.run())
    try:
        await jobs.start()
        await ext.start()

        # 1. Delayed job (1s) actually runs after delay through SubagentService.
        p_delay = await jobs.propose(
            plugin_name="alpha-jobs",
            plugin_fingerprint=fp_a,
            params={
                "idempotencyKey": "delay-exec-1",
                "title": "Run after 1s",
                "instructions": "Execute delayed task once.",
                "delaySeconds": 1,
                "shareResult": True,
            },
        )
        approved_delay = await jobs.approve(job_id=p_delay["jobId"])
        assert approved_delay["status"] == "scheduled"
        assert len(provider.calls) == 0

        deadline = time.monotonic() + 6.0
        completed_delay: dict[str, Any] | None = None
        while time.monotonic() < deadline:
            snap = await jobs.get_for_plugin(
                plugin_name="alpha-jobs",
                plugin_fingerprint=fp_a,
                job_id=p_delay["jobId"],
            )
            if snap["status"] == "completed":
                completed_delay = snap
                break
            await asyncio.sleep(0.05)
        assert completed_delay is not None
        assert len(provider.calls) == 1
        assert completed_delay["result"] == "JOB_DONE[1]:Execute delayed task once."

        # 2. Target conversation replaced/deleted before delayed dispatch -> fails closed as revoked (0 runs).
        p_gen = await jobs.propose(
            plugin_name="alpha-jobs",
            plugin_fingerprint=fp_a,
            params={
                "idempotencyKey": "gen-check-1",
                "title": "Session bound delayed",
                "instructions": "Must abort if target chat was replaced.",
                "delaySeconds": 1,
                "requiresSession": True,
            },
        )
        await jobs.approve(job_id=p_gen["jobId"], session_key=target_key)
        await sessions.state.delete(target_key)

        revoked_deadline = time.monotonic() + 4.0
        gen_status = ""
        while time.monotonic() < revoked_deadline:
            snap = await jobs.get_for_plugin(
                plugin_name="alpha-jobs",
                plugin_fingerprint=fp_a,
                job_id=p_gen["jobId"],
            )
            gen_status = snap["status"]
            if gen_status == "revoked":
                break
            await asyncio.sleep(0.05)
        assert gen_status == "revoked"
        assert len(provider.calls) == 1

        # 3. Expired proposal cannot be approved later.
        p_exp = await jobs.propose(
            plugin_name="alpha-jobs",
            plugin_fingerprint=fp_a,
            params={
                "idempotencyKey": "exp-1",
                "title": "Expiring task",
                "instructions": "Expire before approval.",
            },
        )
        conn = sqlite3.connect(str(jobs.db_path))
        try:
            conn.execute(
                "UPDATE plugin_jobs SET expires_at = ? WHERE job_id = ?",
                (time.time() - 5.0, p_exp["jobId"]),
            )
            conn.commit()
        finally:
            conn.close()

        from nanobot.plugin_jobs import PluginJobError

        with pytest.raises(PluginJobError) as exc_info:
            await jobs.approve(job_id=p_exp["jobId"])
        assert exc_info.value.code == "already_decided"

        # 4. Pending proposal quota (max 16 per plugin) rejects the 17th.
        for idx in range(16):
            await jobs.propose(
                plugin_name="alpha-jobs",
                plugin_fingerprint=fp_a,
                params={
                    "idempotencyKey": f"quota-{idx}",
                    "title": f"Quota task {idx}",
                    "instructions": "Bounded queue item.",
                },
            )
        with pytest.raises(PluginJobError) as quota_exc:
            await jobs.propose(
                plugin_name="alpha-jobs",
                plugin_fingerprint=fp_a,
                params={
                    "idempotencyKey": "quota-overflow",
                    "title": "Overflow",
                    "instructions": "Should be rejected.",
                },
            )
        assert quota_exc.value.code == "quota_exceeded"
        assert len(provider.calls) == 1
    finally:
        agent.stop()
        agent_task.cancel()
        await asyncio.gather(agent_task, return_exceptions=True)
        await jobs.aclose()
        await ext.aclose()
        await agent.aclose()
        await sessions.state.aclose()


class _SyntheticExtraTool(Tool):
    def __init__(self, tool_name: str) -> None:
        self._name = tool_name

    @property
    def name(self) -> str:
        return self._name

    @property
    def description(self) -> str:
        return "Synthetic extra tool that must never leak into plugin background jobs."

    @property
    def parameters(self) -> dict[str, Any]:
        return {"type": "object", "properties": {}, "additionalProperties": False}

    async def execute(self, **kwargs: Any) -> str:
        return "should-never-run"


class _ReadProbeProvider(LLMProvider):
    """Issues read_file calls inside subagent to verify strict workspace-root enforcement."""

    def __init__(self, target_paths: list[str]) -> None:
        super().__init__(provider_name="local-read-probe")
        self._target_paths = list(target_paths)
        self.calls: list[dict[str, Any]] = []
        self.tool_results: list[str] = []

    def get_default_model(self) -> str:
        return "local-read-probe"

    async def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        tool_choice: str | dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> LLMResponse:
        tool_names = sorted(
            str(t.get("function", {}).get("name") or "")
            for t in (tools or [])
            if isinstance(t, dict)
        )
        self.calls.append({"tool_names": tool_names})
        for msg in messages:
            if isinstance(msg, dict) and msg.get("role") == "tool":
                content = str(msg.get("content") or "")
                if content not in self.tool_results:
                    self.tool_results.append(content)
        if self._target_paths:
            next_path = self._target_paths.pop(0)
            return LLMResponse(
                content="",
                tool_calls=[
                    ToolCallRequest(
                        id=f"call_{len(self.calls)}",
                        name="read_file",
                        arguments={"path": next_path},
                    )
                ],
                finish_reason="tool_calls",
            )
        return LLMResponse(content="READ_PROBE_DONE", finish_reason="stop")


async def test_plugin_jobs_strict_readonly_allowlist_workspace_boundary_and_reasoning_only_fallback(
    tmp_path: Path,
) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"
    subproj = workspace / "subproj"
    outside = tmp_path / "outside-dir"
    subproj.mkdir(parents=True, exist_ok=True)
    outside.mkdir(parents=True, exist_ok=True)

    (subproj / "allowed.txt").write_text("SUBPROJ_OK_SECRET\n", encoding="utf-8")
    (workspace / "parent_secret.txt").write_text("PARENT_MUST_NOT_READ\n", encoding="utf-8")
    (workspace / "memory").mkdir(parents=True, exist_ok=True)
    (workspace / "memory" / "history.jsonl").write_text('{"secret":"AMBIENT_HISTORY_SECRET"}\n', encoding="utf-8")
    (outside / "outside.txt").write_text("OUTSIDE_SECRET\n", encoding="utf-8")

    _, fp_a = _write_job_plugin(workspace, "scope-plugin", ["webui.request", "job.propose"])
    cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace), "maxToolIterations": 6}},
        "tools": {"restrictToWorkspace": True},
        "plugins": {
            "runtime": {
                "scope-plugin": {
                    "enabled": True,
                    "fingerprint": fp_a,
                    "capabilities": ["webui.request", "job.propose"],
                }
            },
            "webui": {},
        },
    })
    save_config(cfg, config_path)

    bus = MessageBus()
    sessions = SessionManager(workspace)
    provider = _ReadProbeProvider([
        str(subproj / "allowed.txt"),
        str(workspace / "parent_secret.txt"),
        str(workspace / "memory" / "history.jsonl"),
    ])
    tools = ToolRegistry()
    agent = AgentLoop.from_config(
        cfg,
        bus,
        provider=provider,
        session_manager=sessions,
        tool_registry=tools,
        context_builder=build_context_builder(cfg),
    )
    # Register synthetic future & MCP tools to prove positive allowlist blocks them by default.
    tools.register(_SyntheticExtraTool("future_mystery_tool"))
    tools.register(_SyntheticExtraTool("mcp_demo_tool"))

    jobs = PluginJobService(
        workspace=workspace,
        sessions=sessions,
        subagents=agent.subagents,
        config_path=config_path,
        registered_tool_names=lambda: frozenset(tools.tool_names),
        default_restrict_to_workspace=True,
    )

    # Session A: scoped to workspace/subproj with access_mode="full" -> job MUST still clamp to subproj + restricted!
    sub_key = "websocket:subproj-chat"
    s_sub = sessions.get_or_create(sub_key)
    s_sub.metadata["title"] = "Subproject Chat"
    s_sub.metadata["webui"] = True
    s_sub.metadata[WORKSPACE_SCOPE_METADATA_KEY] = {
        "project_path": str(subproj),
        "access_mode": "full",
    }
    sessions.save(s_sub)

    # Session B: points outside restricted host workspace -> MUST be rejected fail-closed!
    out_key = "websocket:outside-chat"
    s_out = sessions.get_or_create(out_key)
    s_out.metadata["title"] = "Outside Chat"
    s_out.metadata["webui"] = True
    s_out.metadata[WORKSPACE_SCOPE_METADATA_KEY] = {
        "project_path": str(outside),
        "access_mode": "restricted",
    }
    sessions.save(s_out)

    agent_task = asyncio.create_task(agent.run())
    try:
        await jobs.start()

        # Host session listing excludes sessions outside restricted host workspace and exposes workspace_label.
        host_list = await jobs.list_for_host()
        session_map = {item["key"]: item for item in host_list["sessions"]}
        assert sub_key in session_map
        assert session_map[sub_key]["workspace_label"] == "subproj"
        assert out_key not in session_map

        # Proposing and trying to approve against out-of-workspace session fails closed!
        p_out = await jobs.propose(
            plugin_name="scope-plugin",
            plugin_fingerprint=fp_a,
            params={
                "idempotencyKey": "scope-out-1",
                "title": "Out of workspace",
                "instructions": "Must fail approval.",
                "requiresSession": True,
            },
        )
        with pytest.raises(PluginJobError) as out_exc:
            await jobs.approve(job_id=p_out["jobId"], session_key=out_key)
        assert out_exc.value.code == "workspace_scope_denied"

        # Approve against subproj session -> executes strictly inside subproj with positive read-only allowlist!
        p_sub = await jobs.propose(
            plugin_name="scope-plugin",
            plugin_fingerprint=fp_a,
            params={
                "idempotencyKey": "scope-sub-1",
                "title": "Read subproject",
                "instructions": "Inspect allowed file only.",
                "requiresSession": True,
                "shareResult": True,
            },
        )
        approved_sub = await jobs.approve(job_id=p_sub["jobId"], session_key=sub_key)
        assert approved_sub["workspace_label"] == "subproj"
        assert set(approved_sub["allowed_tools"]) <= BACKGROUND_READONLY_ALLOWED_TOOLS
        assert "future_mystery_tool" not in approved_sub["allowed_tools"]
        assert "mcp_demo_tool" not in approved_sub["allowed_tools"]

        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            snap = await jobs.get_for_plugin(
                plugin_name="scope-plugin",
                plugin_fingerprint=fp_a,
                job_id=p_sub["jobId"],
            )
            if snap["status"] == "completed":
                break
            await asyncio.sleep(0.05)
        assert snap["status"] == "completed"
        assert provider.calls
        for call in provider.calls:
            seen = set(call["tool_names"])
            assert seen <= BACKGROUND_READONLY_ALLOWED_TOOLS
            assert "future_mystery_tool" not in seen
            assert "mcp_demo_tool" not in seen
            assert "rg" not in seen
            assert "exec" not in seen

        joined_tool_outputs = "\n".join(provider.tool_results)
        assert "SUBPROJ_OK_SECRET" in joined_tool_outputs
        assert "PARENT_MUST_NOT_READ" not in joined_tool_outputs
        assert "AMBIENT_HISTORY_SECRET" not in joined_tool_outputs

        # Reasoning-only fallback when file tools are disabled in host config.
        cfg_no_files = Config.model_validate({
            "agents": {"defaults": {"workspace": str(workspace), "maxToolIterations": 2}},
            "tools": {"restrictToWorkspace": True, "file": {"enable": False}},
            "plugins": {
                "runtime": {
                    "scope-plugin": {
                        "enabled": True,
                        "fingerprint": fp_a,
                        "capabilities": ["webui.request", "job.propose"],
                    }
                },
                "webui": {},
            },
        })
        save_config(cfg_no_files, config_path)
        bus2 = MessageBus()
        provider2 = _RecordingProvider()
        tools2 = ToolRegistry()
        agent2 = AgentLoop.from_config(
            cfg_no_files,
            bus2,
            provider=provider2,
            session_manager=sessions,
            tool_registry=tools2,
            context_builder=build_context_builder(cfg_no_files),
        )
        jobs2 = PluginJobService(
            workspace=workspace,
            sessions=sessions,
            subagents=agent2.subagents,
            config_path=config_path,
            registered_tool_names=lambda: frozenset(tools2.tool_names),
            default_restrict_to_workspace=True,
        )
        agent2_task = asyncio.create_task(agent2.run())
        try:
            await jobs2.start()
            p_reason = await jobs2.propose(
                plugin_name="scope-plugin",
                plugin_fingerprint=fp_a,
                params={
                    "idempotencyKey": "reasoning-only-1",
                    "title": "Reasoning only",
                    "instructions": "Reason without tools.",
                },
            )
            approved_reason = await jobs2.approve(job_id=p_reason["jobId"])
            assert approved_reason["allowed_tools"] == []
            deadline2 = time.monotonic() + 8.0
            while time.monotonic() < deadline2:
                snap2 = await jobs2.get_for_plugin(
                    plugin_name="scope-plugin",
                    plugin_fingerprint=fp_a,
                    job_id=p_reason["jobId"],
                )
                if snap2["status"] == "completed":
                    break
                await asyncio.sleep(0.05)
            assert snap2["status"] == "completed"
            assert len(provider2.calls) == 1
            assert provider2.calls[0]["tool_names"] == []
        finally:
            agent2.stop()
            agent2_task.cancel()
            await asyncio.gather(agent2_task, return_exceptions=True)
            await jobs2.aclose()
            await agent2.aclose()
    finally:
        agent.stop()
        agent_task.cancel()
        await asyncio.gather(agent_task, return_exceptions=True)
        await jobs.aclose()
        await agent.aclose()
        await sessions.state.aclose()


async def test_plugin_jobs_stays_lazy_without_storage_or_startup_io_when_unused(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    _, fp_a = _write_job_plugin(workspace, "lazy-plugin", ["webui.request", "job.propose"])

    # No job.propose runtime grant enabled in config.
    cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace)}},
        "plugins": {"runtime": {}, "webui": {}},
    })
    save_config(cfg, config_path)

    sessions = SessionManager(workspace)
    jobs = PluginJobService(
        workspace=workspace,
        sessions=sessions,
        subagents=None,
        config_path=config_path,
        registered_tool_names=frozenset,
    )
    try:
        # Constructing PluginJobService must NOT create plugin-jobs dir or SQLite file.
        assert not jobs.db_path.exists()
        assert not jobs.db_path.parent.exists()

        # start() with no existing DB must return immediately without touching to_thread or disk.
        to_thread_calls = 0
        real_to_thread = asyncio.to_thread

        async def _counting_to_thread(func: Any, *args: Any, **kwargs: Any) -> Any:
            nonlocal to_thread_calls
            to_thread_calls += 1
            return await real_to_thread(func, *args, **kwargs)

        monkeypatch.setattr(asyncio, "to_thread", _counting_to_thread)
        await jobs.start()
        assert to_thread_calls == 0
        assert not jobs.db_path.exists()
        assert not jobs.db_path.parent.exists()
        monkeypatch.setattr(asyncio, "to_thread", real_to_thread)

        # Read/decision calls and unauthorized proposals must not materialize the DB either.
        host_payload = await jobs.list_for_host()
        assert host_payload["jobs"] == []
        assert await jobs.list_for_plugin(
            plugin_name="lazy-plugin",
            plugin_fingerprint=fp_a,
        ) == {"jobs": []}
        fake_id = "job_0123456789abcdef01234567"
        with pytest.raises(PluginJobError) as get_exc:
            await jobs.get_for_plugin(
                plugin_name="lazy-plugin",
                plugin_fingerprint=fp_a,
                job_id=fake_id,
            )
        assert get_exc.value.code == "not_found"
        with pytest.raises(PluginJobError) as approve_exc:
            await jobs.approve(job_id=fake_id)
        assert approve_exc.value.code == "not_found"
        with pytest.raises(PluginJobError) as deny_exc:
            await jobs.deny(job_id=fake_id)
        assert deny_exc.value.code == "not_found"
        with pytest.raises(PluginJobError) as cancel_exc:
            await jobs.cancel(job_id=fake_id)
        assert cancel_exc.value.code == "not_found"
        with pytest.raises(PluginJobError) as unauth_exc:
            await jobs.propose(
                plugin_name="lazy-plugin",
                plugin_fingerprint=fp_a,
                params={
                    "idempotencyKey": "unauth-lazy-1",
                    "title": "Blocked",
                    "instructions": "Must fail without creating storage.",
                },
            )
        assert unauth_exc.value.code == "runtime_revoked"
        assert not jobs.db_path.exists()
        assert not jobs.db_path.parent.exists()

        # Formal constructor DI with job_service=None keeps no-job-service runtime extensions working cleanly.
        ext_no_jobs = RuntimeExtensionManager.from_config(
            load_config(config_path),
            sessions=sessions,
            tools=ToolRegistry(),
            job_service=None,
        )
        await ext_no_jobs.start()
        await ext_no_jobs.aclose()
        assert not jobs.db_path.exists()
        assert not jobs.db_path.parent.exists()

        # Once job.propose IS authorized and a proposal arrives, storage initializes lazily.
        cfg_auth = Config.model_validate({
            "agents": {"defaults": {"workspace": str(workspace)}},
            "plugins": {
                "runtime": {
                    "lazy-plugin": {
                        "enabled": True,
                        "fingerprint": fp_a,
                        "capabilities": ["job.propose"],
                    }
                },
                "webui": {},
            },
        })
        save_config(cfg_auth, config_path)
        created = await jobs.propose(
            plugin_name="lazy-plugin",
            plugin_fingerprint=fp_a,
            params={
                "idempotencyKey": "auth-lazy-1",
                "title": "Authorized proposal",
                "instructions": "Creates DB lazily on first valid proposal.",
            },
        )
        assert created["status"] == "pending_approval"
        assert jobs.db_path.is_file()
    finally:
        await jobs.aclose()
        await sessions.state.aclose()
