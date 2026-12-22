from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from typing import Any

import pytest

from nanobot.agent import plugins as agent_plugins
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.cli.gateway_runtime import _assemble_runtime_extensions
from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config
from nanobot.plugins.jobs import BACKGROUND_READONLY_ALLOWED_TOOLS, PluginJobError, PluginJobService
from nanobot.plugins.runtime import RuntimeExtensionManager
from nanobot.process_runtime import process_is_running
from nanobot.prompt_assembly import build_context_builder
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY
from nanobot.session.manager import SessionManager
from nanobot.webui.gateway_services import build_gateway_services
from tests.plugins._harness import (
    EXP_TOOLS,
    EXP_VIEW,
    IMP_JOBS,
    http_get_json,
    install_wit_plugin,
    path_with_base_python,
)


class _RecordingProvider(LLMProvider):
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
        user_texts = [str(m.get("content", "")) for m in messages if isinstance(m, dict) and m.get("role") == "user"]
        prompt = user_texts[-1].splitlines()[0] if user_texts else ""
        self.calls.append({"prompt": prompt, "tool_names": tool_names})
        return LLMResponse(content=f"JOB_DONE[{len(self.calls)}]:{prompt[:80]}")

    def get_default_model(self) -> str:
        return "local-job-double"


class _SyntheticExtraTool(Tool):
    def __init__(self, tool_name: str) -> None:
        self._name = tool_name

    @property
    def name(self) -> str:
        return self._name

    @property
    def description(self) -> str:
        return "Synthetic extra tool blocked by positive allowlist."

    @property
    def parameters(self) -> dict[str, Any]:
        return {"type": "object", "properties": {}, "additionalProperties": False}

    async def execute(self, **kwargs: Any) -> str:
        return "should-never-run"


class _ReadProbeProvider(LLMProvider):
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
        self.calls.append({
            "tool_names": sorted(str(t.get("function", {}).get("name") or "") for t in (tools or []) if isinstance(t, dict))
        })
        for msg in messages:
            if isinstance(msg, dict) and msg.get("role") == "tool":
                content = str(msg.get("content") or "")
                if content not in self.tool_results:
                    self.tool_results.append(content)
        if self._target_paths:
            return LLMResponse(
                content="",
                tool_calls=[ToolCallRequest(id=f"c_{len(self.calls)}", name="read_file", arguments={"path": self._target_paths.pop(0)})],
                finish_reason="tool_calls",
            )
        return LLMResponse(content="READ_PROBE_DONE", finish_reason="stop")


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


def _install_job_plugin(workspace: Path, name: str, *, exports: list[str], imports: list[str] | dict[str, list[str]]) -> tuple[Path, str]:
    return install_wit_plugin(
        workspace,
        name,
        views=[{"id": "main", "title": "Main", "path": "./ui/view.html"}],
        html_files={"ui/view.html": "<!doctype html><h1>View</h1>"},
        exports=exports,
        imports=imports,
    )


async def test_plugin_jobs_end_to_end_approval_denial_isolation_delay_revoke_and_restart(tmp_path: Path) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"

    root_a, fp_a = _install_job_plugin(workspace, "alpha-jobs", exports=[EXP_VIEW, EXP_TOOLS], imports=[IMP_JOBS])
    _, fp_b = _install_job_plugin(workspace, "beta-jobs", exports=[EXP_VIEW], imports=[IMP_JOBS])
    _, fp_no_cap = _install_job_plugin(workspace, "no-job-cap", exports=[EXP_VIEW], imports=[])

    cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace), "maxToolIterations": 2}},
        "plugins": {
            "runtime": {
                "alpha-jobs": {"enabled": True, "fingerprint": fp_a, "exports": [EXP_VIEW, EXP_TOOLS], "imports": [IMP_JOBS]},
                "beta-jobs": {"enabled": True, "fingerprint": fp_b, "exports": [EXP_VIEW], "imports": [IMP_JOBS]},
                "no-job-cap": {"enabled": True, "fingerprint": fp_no_cap, "exports": [EXP_VIEW], "imports": []},
            },
            "webui": {},
        },
    })
    save_config(cfg, config_path)

    bus = MessageBus()
    sessions = SessionManager(workspace)
    provider = _RecordingProvider()
    tools = ToolRegistry()
    agent = AgentLoop.from_config(cfg, bus, provider=provider, session_manager=sessions, tool_registry=tools, context_builder=build_context_builder(cfg))
    jobs = PluginJobService(
        workspace=workspace,
        sessions=sessions,
        subagents=agent.subagents,
        config_path=config_path,
        registered_tool_names=lambda: frozenset(tools.tool_names),
        default_restrict_to_workspace=True,
    )
    ext = _assemble_runtime_extensions(load_config(config_path), agent, sessions=sessions, job_service=jobs)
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

    ordinary_key = "websocket:chat-ordinary-1"
    s = sessions.get_or_create(ordinary_key)
    s.metadata.update({"title": "Daily Ops", "webui": True})
    sessions.save(s)

    agent_task = asyncio.create_task(agent.run())
    pids: list[int] = []
    try:
        await jobs.start()
        await ext.start()
        assert gateway.plugin_jobs is not None
        for name in ("alpha-jobs", "beta-jobs", "no-job-cap"):
            pid = ext.worker_pid(name)
            assert pid is not None and process_is_running(pid)
            pids.append(pid)

        assert "ext_alpha-jobs_lookup" in ext.registered_tool_names
        assert not jobs.db_path.is_relative_to(workspace / "plugins") and "plugin-data" not in jobs.db_path.parts
        assert (await http_get_json(gateway, "/api/webui/plugin-jobs", token=None))[0] == 401

        no_cap = await ext.request_webui(
            "no-job-cap", view_id="main", expected_fingerprint=fp_no_cap, method="propose",
            params={"idempotencyKey": "k-no-cap", "title": "Nope", "instructions": "Should fail"},
        )
        assert no_cap["rpc_error"]["data"]["code"] == "capability_not_authorized"

        approve_try = await ext.request_webui(
            "alpha-jobs", view_id="main", expected_fingerprint=fp_a, method="try_approve",
            params={"jobId": "job_000000000000000000000000"},
        )
        assert approve_try["rpc_error"]["data"]["code"] == "method_not_found"

        bad_scope = await ext.request_webui(
            "alpha-jobs", view_id="main", expected_fingerprint=fp_a, method="propose",
            params={"idempotencyKey": "k-bad", "title": "Bad", "instructions": "Escape", "sessionKey": "telegram:999"},
        )
        assert bad_scope["rpc_error"]["data"]["code"] == "invalid_params"

        p1 = await ext.request_webui(
            "alpha-jobs", view_id="main", expected_fingerprint=fp_a, method="propose",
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
        assert job1["status"] == "pending_approval" and "deduplicated" not in job1

        p1_dup = await ext.request_webui(
            "alpha-jobs", view_id="main", expected_fingerprint=fp_a, method="propose",
            params={
                "idempotencyKey": "idem-run-1",
                "title": "Summarize sprint",
                "instructions": "Summarize sprint status cleanly.",
                "delaySeconds": 0,
                "shareResult": True,
                "requiresSession": True,
            },
        )
        assert p1_dup["rpc_result"]["jobId"] == job1["jobId"] and p1_dup["rpc_result"]["deduplicated"] is True

        p1_conf = await ext.request_webui(
            "alpha-jobs", view_id="main", expected_fingerprint=fp_a, method="propose",
            params={"idempotencyKey": "idem-run-1", "title": "Other", "instructions": "Different"},
        )
        assert p1_conf["rpc_error"]["data"]["code"] == "idempotency_conflict"
        assert len(provider.calls) == 0

        beta_peek = await ext.request_webui(
            "beta-jobs", view_id="main", expected_fingerprint=fp_b, method="get", params={"jobId": job1["jobId"]}
        )
        assert beta_peek["rpc_error"]["data"]["code"] == "not_found"

        assert (await gateway.plugin_jobs.mutate_approve({"jobId": job1["jobId"]})).status_code == 400
        assert (await gateway.plugin_jobs.mutate_approve({"jobId": job1["jobId"], "sessionKey": "subagent:internal"})).status_code in {400, 404}

        r_a, r_b = await asyncio.gather(
            gateway.plugin_jobs.mutate_approve({"jobId": job1["jobId"], "sessionKey": ordinary_key}),
            gateway.plugin_jobs.mutate_approve({"jobId": job1["jobId"], "sessionKey": ordinary_key}),
        )
        assert sorted([r_a.status_code, r_b.status_code]) == [200, 409]

        deadline = time.monotonic() + 8.0
        job1_done: dict[str, Any] | None = None
        while time.monotonic() < deadline:
            snap = (await ext.request_webui("alpha-jobs", view_id="main", expected_fingerprint=fp_a, method="get", params={"jobId": job1["jobId"]}))["rpc_result"]
            if snap["status"] == "completed":
                job1_done = snap
                break
            await asyncio.sleep(0.05)
        assert job1_done is not None and len(provider.calls) == 1
        assert job1_done["result"] == "JOB_DONE[1]:Summarize sprint status cleanly."
        child_tools = set(provider.calls[0]["tool_names"])
        assert child_tools <= BACKGROUND_READONLY_ALLOWED_TOOLS
        assert {"read_file", "list_dir"} <= child_tools
        assert not (child_tools & {"ext_alpha-jobs_lookup", "exec", "rg", "write_file", "subagent", "message", "cron"})

        p_deny = (await ext.request_webui(
            "alpha-jobs", view_id="main", expected_fingerprint=fp_a, method="propose",
            params={"idempotencyKey": "idem-deny-1", "title": "No", "instructions": "Never run."},
        ))["rpc_result"]
        assert (await gateway.plugin_jobs.mutate_deny({"jobId": p_deny["jobId"]})).status_code == 200
        assert (await gateway.plugin_jobs.mutate_approve({"jobId": p_deny["jobId"]})).status_code == 409

        p_cancel = (await ext.request_webui(
            "alpha-jobs", view_id="main", expected_fingerprint=fp_a, method="propose",
            params={"idempotencyKey": "idem-cancel", "title": "Cancel", "instructions": "Skip", "delaySeconds": 5},
        ))["rpc_result"]
        assert (await gateway.plugin_jobs.mutate_approve({"jobId": p_cancel["jobId"]})).status_code == 200
        assert (await gateway.plugin_jobs.mutate_cancel({"jobId": p_cancel["jobId"]})).result["job"]["status"] == "cancelled"

        p_revoke = (await ext.request_webui(
            "alpha-jobs", view_id="main", expected_fingerprint=fp_a, method="propose",
            params={"idempotencyKey": "idem-revoke", "title": "Revoke", "instructions": "Tamper", "delaySeconds": 1},
        ))["rpc_result"]
        assert (await gateway.plugin_jobs.mutate_approve({"jobId": p_revoke["jobId"]})).status_code == 200
        (root_a / "ui" / "view.html").write_text("<!doctype html><h1>Tampered</h1>", encoding="utf-8")

        deadline = time.monotonic() + 4.0
        rev_status = ""
        while time.monotonic() < deadline:
            _, _, payload = await http_get_json(gateway, "/api/webui/plugin-jobs", token=token)
            rev_status = next(j["status"] for j in payload["jobs"] if j["job_id"] == p_revoke["jobId"])
            if rev_status == "revoked":
                break
            await asyncio.sleep(0.05)
        assert rev_status == "revoked" and len(provider.calls) == 1

        redacted = (await ext.request_webui("alpha-jobs", view_id="main", expected_fingerprint=fp_a, method="get", params={"jobId": job1["jobId"]}))["rpc_result"]
        assert redacted["status"] == "completed" and redacted["result"] is None

        # Restart recovery: dispatching row becomes interrupted without replay.
        await jobs.aclose()
        conn = sqlite3.connect(str(jobs.db_path))
        try:
            now = time.time()
            conn.execute(
                """
                INSERT INTO plugin_jobs (
                    job_id, plugin_name, display_name, package_fingerprint, idempotency_key, payload_hash,
                    title, instructions, delay_seconds, share_result, approved_share_result, requires_session,
                    status, created_at, expires_at, decided_at, run_at, dispatch_started_at, dispatch_attempt_id
                ) VALUES (
                    'job_aaaaaaaaaaaaaaaaaaaaaaaa', 'beta-jobs', 'Plugin beta-jobs', ?, 'idem-crash-1', 'h',
                    'Crashed', 'Never replay', 0, 1, 1, 0, 'dispatching', ?, ?, ?, ?, ?, 'att-1'
                )
                """,
                (fp_b, now - 5, now + 300, now - 4, now - 4, now - 3),
            )
            conn.commit()
        finally:
            conn.close()

        restarted = PluginJobService(
            workspace=workspace, sessions=sessions, subagents=agent.subagents, config_path=config_path,
            registered_tool_names=lambda: frozenset(tools.tool_names), default_restrict_to_workspace=True,
        )
        await restarted.start()
        try:
            by_id = {j["job_id"]: j for j in (await restarted.list_for_host())["jobs"]}
            assert by_id["job_aaaaaaaaaaaaaaaaaaaaaaaa"]["status"] == "interrupted"
            assert by_id[job1["jobId"]]["status"] == "completed"
            await asyncio.sleep(0.15)
            assert len(provider.calls) == 1
        finally:
            await restarted.aclose()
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


async def test_plugin_jobs_delayed_run_session_generation_change_expiry_and_quota(tmp_path: Path) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"
    _, fp_a = _install_job_plugin(workspace, "alpha-jobs", exports=[EXP_VIEW], imports=[IMP_JOBS])
    cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace), "maxToolIterations": 2}},
        "plugins": {"runtime": {"alpha-jobs": {"enabled": True, "fingerprint": fp_a, "exports": [EXP_VIEW], "imports": [IMP_JOBS]}}},
    })
    save_config(cfg, config_path)

    sessions = SessionManager(workspace)
    provider = _RecordingProvider()
    tools = ToolRegistry()
    agent = AgentLoop.from_config(cfg, MessageBus(), provider=provider, session_manager=sessions, tool_registry=tools, context_builder=build_context_builder(cfg))
    jobs = PluginJobService(
        workspace=workspace, sessions=sessions, subagents=agent.subagents, config_path=config_path,
        registered_tool_names=lambda: frozenset(tools.tool_names), default_restrict_to_workspace=True,
    )
    ext = _assemble_runtime_extensions(load_config(config_path), agent, sessions=sessions, job_service=jobs)

    target_key = "websocket:chat-gen-test"
    s1 = sessions.get_or_create(target_key)
    s1.metadata.update({"title": "Original Chat", "webui": True})
    sessions.save(s1)

    agent_task = asyncio.create_task(agent.run())
    try:
        await jobs.start()
        await ext.start()

        p_delay = await jobs.propose(
            plugin_name="alpha-jobs", plugin_fingerprint=fp_a,
            params={"idempotencyKey": "delay-exec-1", "title": "Run after 1s", "instructions": "Execute delayed task once.", "delaySeconds": 1, "shareResult": True},
        )
        assert (await jobs.approve(job_id=p_delay["jobId"]))["status"] == "scheduled"
        assert len(provider.calls) == 0
        deadline = time.monotonic() + 6.0
        snap: dict[str, Any] = {}
        while time.monotonic() < deadline:
            snap = await jobs.get_for_plugin(plugin_name="alpha-jobs", plugin_fingerprint=fp_a, job_id=p_delay["jobId"])
            if snap["status"] == "completed":
                break
            await asyncio.sleep(0.05)
        assert snap["status"] == "completed" and len(provider.calls) == 1

        p_gen = await jobs.propose(
            plugin_name="alpha-jobs", plugin_fingerprint=fp_a,
            params={"idempotencyKey": "gen-check-1", "title": "Bound", "instructions": "Abort on delete", "delaySeconds": 1, "requiresSession": True},
        )
        await jobs.approve(job_id=p_gen["jobId"], session_key=target_key)
        await sessions.state.delete(target_key)
        deadline = time.monotonic() + 4.0
        while time.monotonic() < deadline:
            snap = await jobs.get_for_plugin(plugin_name="alpha-jobs", plugin_fingerprint=fp_a, job_id=p_gen["jobId"])
            if snap["status"] == "revoked":
                break
            await asyncio.sleep(0.05)
        assert snap["status"] == "revoked" and len(provider.calls) == 1

        p_exp = await jobs.propose(
            plugin_name="alpha-jobs", plugin_fingerprint=fp_a,
            params={"idempotencyKey": "exp-1", "title": "Expire", "instructions": "Expire before approval."},
        )
        conn = sqlite3.connect(str(jobs.db_path))
        try:
            conn.execute("UPDATE plugin_jobs SET expires_at = ? WHERE job_id = ?", (time.time() - 5.0, p_exp["jobId"]))
            conn.commit()
        finally:
            conn.close()
        with pytest.raises(PluginJobError) as exc:
            await jobs.approve(job_id=p_exp["jobId"])
        assert exc.value.code == "already_decided"

        for idx in range(16):
            await jobs.propose(
                plugin_name="alpha-jobs", plugin_fingerprint=fp_a,
                params={"idempotencyKey": f"quota-{idx}", "title": f"Q {idx}", "instructions": "Item."},
            )
        with pytest.raises(PluginJobError) as q_exc:
            await jobs.propose(
                plugin_name="alpha-jobs", plugin_fingerprint=fp_a,
                params={"idempotencyKey": "quota-overflow", "title": "Overflow", "instructions": "Reject."},
            )
        assert q_exc.value.code == "quota_exceeded"
    finally:
        agent.stop()
        agent_task.cancel()
        await asyncio.gather(agent_task, return_exceptions=True)
        await jobs.aclose()
        await ext.aclose()
        await agent.aclose()
        await sessions.state.aclose()


async def test_plugin_jobs_strict_readonly_allowlist_workspace_boundary_and_reasoning_only_fallback(tmp_path: Path) -> None:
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

    _, fp_a = _install_job_plugin(workspace, "scope-plugin", exports=[EXP_VIEW], imports=[IMP_JOBS])
    cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace), "maxToolIterations": 6}},
        "tools": {"restrictToWorkspace": True},
        "plugins": {"runtime": {"scope-plugin": {"enabled": True, "fingerprint": fp_a, "exports": [EXP_VIEW], "imports": [IMP_JOBS]}}},
    })
    save_config(cfg, config_path)

    sessions = SessionManager(workspace)
    provider = _ReadProbeProvider([str(subproj / "allowed.txt"), str(workspace / "parent_secret.txt"), str(workspace / "memory" / "history.jsonl")])
    tools = ToolRegistry()
    agent = AgentLoop.from_config(cfg, MessageBus(), provider=provider, session_manager=sessions, tool_registry=tools, context_builder=build_context_builder(cfg))
    tools.register(_SyntheticExtraTool("future_mystery_tool"))
    tools.register(_SyntheticExtraTool("mcp_demo_tool"))

    jobs = PluginJobService(
        workspace=workspace, sessions=sessions, subagents=agent.subagents, config_path=config_path,
        registered_tool_names=lambda: frozenset(tools.tool_names), default_restrict_to_workspace=True,
    )

    sub_key, out_key = "websocket:subproj-chat", "websocket:outside-chat"
    for key, title, path, mode in (
        (sub_key, "Subproject Chat", subproj, "full"),
        (out_key, "Outside Chat", outside, "restricted"),
    ):
        sess = sessions.get_or_create(key)
        sess.metadata.update({"title": title, "webui": True, WORKSPACE_SCOPE_METADATA_KEY: {"project_path": str(path), "access_mode": mode}})
        sessions.save(sess)

    agent_task = asyncio.create_task(agent.run())
    try:
        await jobs.start()
        smap = {item["key"]: item for item in (await jobs.list_for_host())["sessions"]}
        assert sub_key in smap and smap[sub_key]["workspace_label"] == "subproj" and out_key not in smap

        p_out = await jobs.propose(
            plugin_name="scope-plugin", plugin_fingerprint=fp_a,
            params={"idempotencyKey": "scope-out-1", "title": "Out", "instructions": "Fail.", "requiresSession": True},
        )
        with pytest.raises(PluginJobError) as out_exc:
            await jobs.approve(job_id=p_out["jobId"], session_key=out_key)
        assert out_exc.value.code == "workspace_scope_denied"

        p_sub = await jobs.propose(
            plugin_name="scope-plugin", plugin_fingerprint=fp_a,
            params={"idempotencyKey": "scope-sub-1", "title": "Read sub", "instructions": "Inspect.", "requiresSession": True, "shareResult": True},
        )
        approved_sub = await jobs.approve(job_id=p_sub["jobId"], session_key=sub_key)
        assert approved_sub["workspace_label"] == "subproj"
        assert set(approved_sub["allowed_tools"]) <= BACKGROUND_READONLY_ALLOWED_TOOLS
        assert "future_mystery_tool" not in approved_sub["allowed_tools"]

        deadline = time.monotonic() + 8.0
        snap: dict[str, Any] = {}
        while time.monotonic() < deadline:
            snap = await jobs.get_for_plugin(plugin_name="scope-plugin", plugin_fingerprint=fp_a, job_id=p_sub["jobId"])
            if snap["status"] == "completed":
                break
            await asyncio.sleep(0.05)
        assert snap["status"] == "completed"
        joined = "\n".join(provider.tool_results)
        assert "SUBPROJ_OK_SECRET" in joined and "PARENT_MUST_NOT_READ" not in joined and "AMBIENT_HISTORY_SECRET" not in joined

        # Reasoning-only fallback when file tools are disabled.
        cfg_no_files = Config.model_validate({
            "agents": {"defaults": {"workspace": str(workspace), "maxToolIterations": 2}},
            "tools": {"restrictToWorkspace": True, "file": {"enable": False}},
            "plugins": {"runtime": {"scope-plugin": {"enabled": True, "fingerprint": fp_a, "exports": [EXP_VIEW], "imports": [IMP_JOBS]}}},
        })
        save_config(cfg_no_files, config_path)
        provider2 = _RecordingProvider()
        tools2 = ToolRegistry()
        agent2 = AgentLoop.from_config(cfg_no_files, MessageBus(), provider=provider2, session_manager=sessions, tool_registry=tools2, context_builder=build_context_builder(cfg_no_files))
        jobs2 = PluginJobService(
            workspace=workspace, sessions=sessions, subagents=agent2.subagents, config_path=config_path,
            registered_tool_names=lambda: frozenset(tools2.tool_names), default_restrict_to_workspace=True,
        )
        agent2_task = asyncio.create_task(agent2.run())
        try:
            await jobs2.start()
            p_reason = await jobs2.propose(
                plugin_name="scope-plugin", plugin_fingerprint=fp_a,
                params={"idempotencyKey": "reasoning-only-1", "title": "Reason", "instructions": "Think."},
            )
            assert (await jobs2.approve(job_id=p_reason["jobId"]))["allowed_tools"] == []
            deadline2 = time.monotonic() + 8.0
            snap2: dict[str, Any] = {}
            while time.monotonic() < deadline2:
                snap2 = await jobs2.get_for_plugin(plugin_name="scope-plugin", plugin_fingerprint=fp_a, job_id=p_reason["jobId"])
                if snap2["status"] == "completed":
                    break
                await asyncio.sleep(0.05)
            assert snap2["status"] == "completed" and provider2.calls[0]["tool_names"] == []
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


async def test_plugin_jobs_stays_lazy_without_storage_or_startup_io_when_unused(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config_path = tmp_path / "host-config" / "config.json"
    workspace = tmp_path / "workspace"
    _, fp_a = _install_job_plugin(workspace, "lazy-plugin", exports=[EXP_VIEW], imports={"required": [], "optional": [IMP_JOBS]})
    save_config(Config.model_validate({"agents": {"defaults": {"workspace": str(workspace)}}, "plugins": {"runtime": {}, "webui": {}}}), config_path)

    sessions = SessionManager(workspace)
    jobs = PluginJobService(workspace=workspace, sessions=sessions, subagents=None, config_path=config_path, registered_tool_names=frozenset)
    try:
        assert not jobs.db_path.exists() and not jobs.db_path.parent.exists()

        calls = 0
        real_to_thread = asyncio.to_thread

        async def _count(fn: Any, *args: Any, **kwargs: Any) -> Any:
            nonlocal calls
            calls += 1
            return await real_to_thread(fn, *args, **kwargs)

        monkeypatch.setattr(asyncio, "to_thread", _count)
        await jobs.start()
        assert calls == 0 and not jobs.db_path.exists()
        monkeypatch.setattr(asyncio, "to_thread", real_to_thread)

        assert (await jobs.list_for_host())["jobs"] == []
        assert await jobs.list_for_plugin(plugin_name="lazy-plugin", plugin_fingerprint=fp_a) == {"jobs": []}
        fake_id = "job_0123456789abcdef01234567"
        for coro in (
            jobs.get_for_plugin(plugin_name="lazy-plugin", plugin_fingerprint=fp_a, job_id=fake_id),
            jobs.approve(job_id=fake_id),
            jobs.deny(job_id=fake_id),
            jobs.cancel(job_id=fake_id),
        ):
            with pytest.raises(PluginJobError) as exc:
                await coro
            assert exc.value.code == "not_found"
        with pytest.raises(PluginJobError) as unauth:
            await jobs.propose(plugin_name="lazy-plugin", plugin_fingerprint=fp_a, params={"idempotencyKey": "u1", "title": "No", "instructions": "No."})
        assert unauth.value.code == "runtime_revoked" and not jobs.db_path.exists()

        ext_no_jobs = RuntimeExtensionManager.from_config(load_config(config_path), sessions=sessions, tools=ToolRegistry(), job_service=None)
        await ext_no_jobs.start()
        await ext_no_jobs.aclose()
        assert not jobs.db_path.exists()

        save_config(
            Config.model_validate({
                "agents": {"defaults": {"workspace": str(workspace)}},
                "plugins": {"runtime": {"lazy-plugin": {"enabled": True, "fingerprint": fp_a, "exports": [EXP_VIEW], "imports": [IMP_JOBS]}}},
            }),
            config_path,
        )
        created = await jobs.propose(
            plugin_name="lazy-plugin", plugin_fingerprint=fp_a,
            params={"idempotencyKey": "auth-lazy-1", "title": "Auth", "instructions": "Create lazily."},
        )
        assert created["status"] == "pending_approval" and jobs.db_path.is_file()
    finally:
        await jobs.aclose()
        await sessions.state.aclose()
