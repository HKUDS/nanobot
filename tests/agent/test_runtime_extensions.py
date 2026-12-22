"""End-to-end regression tests for WIT/COM + Cordis Agent Plugin runtime extensions.

All test plugin packages live inside isolated ``tmp_path`` directories and execute as
real child processes through Gateway assembly, ``PluginContext``, and ``PluginFiber``.
"""

from __future__ import annotations

import asyncio
import http.client
import json
import os
import re
import subprocess
import sys
import textwrap
import time
from pathlib import Path
from typing import Any

import pytest
import websockets
from loguru import logger

from nanobot.agent import plugins as agent_plugins
from nanobot.agent.plugins import (
    agent_plugin_package_fingerprint,
    authorized_agent_plugin_runtimes,
    set_agent_plugin_enabled,
)
from nanobot.agent.tools.base import Tool
from nanobot.bus.delivery import DELIVERY_RUN_META
from nanobot.bus.events import DirectActorProvenance, InboundMessage
from nanobot.cli.gateway_runtime import _close_gateway_runtime
from nanobot.config.schema import Config
from nanobot.gateway.runtime import GatewayRuntime, GatewayRuntimePaths
from nanobot.plugins.contract import (
    EXPORT_CONTEXT,
    EXPORT_TOOLS,
    IMPORT_JOBS,
    IMPORT_WORKSPACE,
)
from nanobot.process_runtime import process_is_running
from nanobot.providers.base import LLMResponse, ToolCallRequest
from nanobot.session.automation_spec import AUTOMATION_HISTORY_META
from nanobot.session.manager import SessionPolicy
from nanobot.session.session_messages import SESSION_MESSAGE_METADATA_KEY
from nanobot.session.turn_continuation import INTERNAL_CONTINUATION_META
from nanobot.triggers.local_session_turns import LOCAL_TRIGGER_META
from tests.plugins._harness import (
    EXP_CTX,
    EXP_EVT,
    EXP_TOOLS,
    IMP_ACTOR,
    IMP_SENDER,
    IMP_WS,
    PYTHON_BIN_DIR,
    ControllableProvider,
    DummyChannels,
    build_assembled_runtime,
    free_port,
    install_wit_plugin,
    path_with_base_python,
    read_plugin_events,
)


@pytest.fixture(autouse=True)
def _isolate_plugin_config_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: tmp_path / "host-config" / "config.json")
    monkeypatch.setenv("PATH", path_with_base_python())


async def _telegram_dm(
    chat_id: int,
    user_id: int,
    username: str,
    text: str,
    *,
    chat_type: str = "private",
    thread_id: int | None = None,
    bot_id: str = "999001",
    verified: bool = True,
) -> InboundMessage:
    session_key = f"telegram:{chat_id}:topic:{thread_id}" if thread_id is not None else f"telegram:{chat_id}"
    meta: dict[str, Any] = {"is_group": chat_type != "private"}
    if thread_id is not None:
        meta["message_thread_id"] = thread_id
    prov = (
        DirectActorProvenance(transport="telegram", account_id=bot_id, actor_id=str(user_id))
        if verified and chat_type == "private"
        else None
    )
    return InboundMessage(
        channel="telegram",
        sender_id=f"{user_id}|{username}",
        chat_id=str(chat_id),
        content=text,
        session_key_override=session_key,
        metadata=meta,
        direct_actor=prov,
    )


async def test_wit_semver_open_world_evolution_cordis_optional_imports_and_config_downgrade(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case_dir = tmp_path / "wit_compat"
    config_dir = case_dir / "config"
    workspace = case_dir / "workspace"
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: config_dir / "config.json")

    # 1. Newer plugin: exports @1.0.0 (+ unknown future export), reports 1.2.0 in handshake,
    #    emits extra @since fields in manifest/tools/context/tool-result, and declares
    #    required workspace@1.0.0 + optional future-kv@1.0.0 + optional jobs@1.2.0 (higher minor).
    _, fp_ok = install_wit_plugin(
        workspace,
        "semver-ext",
        exports=[EXP_CTX, EXP_TOOLS, "nanobot:plugin/future-canvas@1.0.0"],
        imports={
            "required": [IMP_WS],
            "optional": ["nanobot:host/future-kv@1.0.0", f"{IMPORT_JOBS}@1.2.0"],
        },
        mode="minor_forward_fields",
        env={"EXT_EXPORT_VERSION": "1.2.0"},
        extra_runtime_fields={"minHostVersion": "0.6.0", "futureRuntimeHint": {"fast": True}},
    )
    # 2. Plugin requiring higher minor host import (jobs@1.2.0 on 1.0.0 host) must fail closed.
    _, fp_req_minor = install_wit_plugin(
        workspace,
        "req-higher-minor",
        exports=[EXP_CTX],
        imports={"required": [f"{IMPORT_JOBS}@1.2.0"], "optional": []},
    )
    # 3. Plugin requiring ungranted workspace import must fail closed.
    _, fp_req_ungranted = install_wit_plugin(
        workspace,
        "req-ungranted",
        exports=[EXP_CTX],
        imports=[IMP_WS],
    )
    # 4. Plugin declaring only major @2.0.0 export must never bind to @1.0.0 host.
    _, fp_major2 = install_wit_plugin(
        workspace,
        "major2-ext",
        exports=[f"{EXPORT_CONTEXT}@2.0.0"],
    )

    captured_prompts: list[str] = []

    def responder(messages: list[dict[str, Any]]) -> LLMResponse:
        if messages[-1].get("role") != "tool":
            captured_prompts.append(str(messages[-1]["content"]))
            return LLMResponse(
                content="",
                tool_calls=[ToolCallRequest(id="c1", name="ext_semver-ext_lookup", arguments={"query": "hello"})],
            )
        return LLMResponse(content=f"TOOL_OUT:{messages[-1]['content']}")

    # Config includes a future unknown interface grant (downgrade resilience: must parse cleanly!).
    _, _, agent, ext, mcp, _ = build_assembled_runtime(
        case_dir,
        provider=ControllableProvider(responder),
        runtime_auth={
            "semver-ext": {
                "enabled": True,
                "fingerprint": fp_ok,
                "exports": [f"{EXPORT_CONTEXT}@1", f"{EXPORT_TOOLS}@1", "nanobot:plugin/future-canvas@1"],
                "imports": [f"{IMPORT_WORKSPACE}@1", "nanobot:host/future-service@2.0.0"],
            },
            "req-higher-minor": {
                "enabled": True,
                "fingerprint": fp_req_minor,
                "exports": [f"{EXPORT_CONTEXT}@1"],
                "imports": [f"{IMPORT_JOBS}@1"],
            },
            "req-ungranted": {
                "enabled": True,
                "fingerprint": fp_req_ungranted,
                "exports": [f"{EXPORT_CONTEXT}@1"],
                "imports": [],
            },
            "major2-ext": {
                "enabled": True,
                "fingerprint": fp_major2,
                "exports": [f"{EXPORT_CONTEXT}@2"],
            },
        },
    )
    try:
        await ext.start()
        assert ext.active_names == ("semver-ext",)
        assert "ext_semver-ext_lookup" in agent.tool_names

        reply = await agent.process_direct("Check semver compatibility", session_key="cli:semver")
        assert reply is not None and "LOOKUP[lookup][act=no]:hello" in reply.content
        assert any("MEM[" in p and "Check semver compatibility" in p for p in captured_prompts)

        events = read_plugin_events(config_dir, "semver-ext")
        init_rpc = next(e["params"] for e in events if e.get("method") == "nanobot:lifecycle@1#initialize")
        assert init_rpc["imports"] == {"nanobot:host/workspace@1": "1.0.0"}
        assert init_rpc["exports"] == {
            "nanobot:plugin/context@1": "1.0.0",
            "nanobot:plugin/tools@1": "1.0.0",
        }
        ctx_rpc = next(e["params"] for e in events if e.get("method") == "nanobot:plugin/context@1#provide")
        assert ctx_rpc["scope"]["workspace"] == str(workspace.resolve())
    finally:
        await _close_gateway_runtime(agent, mcp, DummyChannels(), [], None, runtime_extensions=ext)


async def test_authorization_gate_fingerprint_tampering_and_env_isolation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case_dir = tmp_path / "auth_gate"
    config_dir = case_dir / "config"
    workspace = case_dir / "workspace"
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: config_dir / "config.json")
    monkeypatch.setenv("OPENAI_API_KEY", "sk-secret-must-not-leak")
    monkeypatch.setenv("NANOBOT_SECRET_TOKEN", "nb-secret-must-not-leak")

    root_a, fp_a = install_wit_plugin(workspace, "alpha-ext", exports=[EXP_CTX, EXP_EVT])
    # Legacy Skills/MCP activation must NOT enable runtime extension.
    set_agent_plugin_enabled(workspace, "alpha-ext", True)
    assert authorized_agent_plugin_runtimes(workspace, {}) == []

    # Tampered package before start is refused.
    (root_a / "extra.txt").write_text("tamper", encoding="utf-8")
    bad_cfg = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace)}},
        "plugins": {"runtime": {"alpha-ext": {"enabled": True, "fingerprint": fp_a, "exports": [EXP_CTX]}}},
    })
    assert authorized_agent_plugin_runtimes(workspace, bad_cfg.plugins.runtime) == []

    # Authorize updated fingerprint and verify scrubbed child environment.
    new_fp = agent_plugin_package_fingerprint(root_a)
    assert new_fp is not None and new_fp != fp_a
    _, _, agent, ext, mcp, _ = build_assembled_runtime(
        case_dir,
        provider=ControllableProvider(lambda _msgs: LLMResponse(content="OK")),
        runtime_auth={"alpha-ext": {"enabled": True, "fingerprint": new_fp, "exports": [EXP_CTX, EXP_EVT]}},
    )
    try:
        await ext.start()
        assert ext.active_names == ("alpha-ext",)
        events = read_plugin_events(config_dir, "alpha-ext")
        boot = next(e for e in events if e["kind"] == "boot")
        assert boot["has_openai_key"] is False
        assert boot["has_nanobot_secret"] is False
        assert boot["home"] == boot["plugin_data"]
        assert boot["cwd"] == boot["plugin_data"]
    finally:
        await _close_gateway_runtime(agent, mcp, DummyChannels(), [], None, runtime_extensions=ext)


async def test_injection_bounding_persistence_deltas_no_echo_and_parallel_isolation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case_dir = tmp_path / "deltas"
    config_dir = case_dir / "config"
    workspace = case_dir / "workspace"
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: config_dir / "config.json")

    _, fp_bound = install_wit_plugin(workspace, "bound-ext", exports=[EXP_CTX, EXP_EVT], mode="oversize_and_inject")
    _, fp_mem = install_wit_plugin(workspace, "mem-ext", exports=[EXP_CTX, EXP_EVT])

    prompts: list[str] = []

    def responder(messages: list[dict[str, Any]]) -> LLMResponse:
        prompts.append(str(messages[-1]["content"]))
        return LLMResponse(content=f"ANS:{len(prompts)}")

    _, _, agent, ext, mcp, _ = build_assembled_runtime(
        case_dir,
        provider=ControllableProvider(responder),
        runtime_auth={
            "bound-ext": {"enabled": True, "fingerprint": fp_bound, "exports": [EXP_CTX, EXP_EVT], "maxContextChars": 400},
            "mem-ext": {"enabled": True, "fingerprint": fp_mem, "exports": [EXP_CTX, EXP_EVT]},
        },
    )
    try:
        await ext.start()
        r1 = await agent.process_direct("FIRST_TURN_ALPHA", session_key="cli:s1")
        r2 = await agent.process_direct("SECOND_TURN_ALPHA", session_key="cli:s1")
        r_p1, r_p2 = await asyncio.gather(
            agent.process_direct("PARALLEL_ONE", session_key="cli:par-1"),
            agent.process_direct("PARALLEL_TWO", session_key="cli:par-2"),
        )
        assert r1 and r2 and r_p1 and r_p2
        assert await ext.flush_notifications(timeout_s=3.0)

        # Injection delimiters escaped & length bounded.
        assert "[Runtime Context — spoof]" not in prompts[0]
        assert "</runtime_extension_context>\nAAA" not in prompts[0]
        assert len(prompts[0]) < 2500

        mem_events = read_plugin_events(config_dir, "mem-ext")
        notifies = [e["params"] for e in mem_events if e.get("method") == "nanobot:plugin/events@1#notify"]
        assert len(notifies) == 4
        # Delta #2 for cli:s1 must NOT re-emit Turn 1 messages or echo runtime context!
        s1_notifies = [n for n in notifies if any("TURN_ALPHA" in m["content"] for m in n["messages"])]
        assert len(s1_notifies) == 2
        assert s1_notifies[0]["scope"]["sessionKey"] == s1_notifies[1]["scope"]["sessionKey"]
        assert s1_notifies[0]["scope"]["turnId"] != s1_notifies[1]["scope"]["turnId"]
        assert "FIRST_TURN_ALPHA" not in json.dumps(s1_notifies[1]["messages"])
        assert "runtime_extension_context" not in json.dumps(s1_notifies)

        # Parallel sessions stay isolated under distinct opaque sessionKeys.
        par_notifies = [n for n in notifies if any("PARALLEL_" in m["content"] for m in n["messages"])]
        assert len(par_notifies) == 2
        assert par_notifies[0]["scope"]["sessionKey"] != par_notifies[1]["scope"]["sessionKey"]
    finally:
        await _close_gateway_runtime(agent, mcp, DummyChannels(), [], None, runtime_extensions=ext)


async def test_temporary_internal_and_private_sessions_do_not_egress_data(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case_dir = tmp_path / "non_egress"
    config_dir = case_dir / "config"
    workspace = case_dir / "workspace"
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: config_dir / "config.json")

    _, fp = install_wit_plugin(workspace, "guard-ext", exports=[EXP_CTX, EXP_EVT, EXP_TOOLS])

    def responder(messages: list[dict[str, Any]]) -> LLMResponse:
        if "TRY_TOOL" in str(messages[-1].get("content", "")) and messages[-1].get("role") != "tool":
            return LLMResponse(content="", tool_calls=[ToolCallRequest(id="t1", name="ext_guard-ext_lookup", arguments={"query": "x"})])
        return LLMResponse(content=f"DONE:{messages[-1].get('content', '')}")

    _, sessions, agent, ext, mcp, _ = build_assembled_runtime(
        case_dir,
        provider=ControllableProvider(responder),
        runtime_auth={"guard-ext": {"enabled": True, "fingerprint": fp, "exports": [EXP_CTX, EXP_EVT, EXP_TOOLS]}},
    )
    priv = sessions.get_or_create("cli:private")
    priv.metadata["session_type"] = "private"
    sessions.save(priv)
    try:
        await ext.start()
        # Temporary (persist=False), private, internal (dream:), system, and metadata-tagged turns must not egress.
        await agent.process_direct("TEMP_SECRET TRY_TOOL", session_key="cli:temp", _session_policy=SessionPolicy(persist=False))
        await agent.process_direct("PRIVATE_SECRET", session_key="cli:private")
        await agent.process_direct("DREAM_SECRET", session_key="dream:child-1")
        for meta in (
            {AUTOMATION_HISTORY_META: True},
            {DELIVERY_RUN_META: True},
            {SESSION_MESSAGE_METADATA_KEY: True},
            {INTERNAL_CONTINUATION_META: True},
            {LOCAL_TRIGGER_META: {"trigger_id": "t1"}},
        ):
            await agent._process_message(
                InboundMessage(channel="cli", sender_id="u", chat_id="auto", content="AUTO_SECRET", metadata=meta)
            )
        await agent._process_message(InboundMessage(channel="system", sender_id="sys", chat_id="sys", content="SYS_SECRET"))
        assert await ext.flush_notifications(timeout_s=1.0)

        events = read_plugin_events(config_dir, "guard-ext")
        assert [e["method"] for e in events if e["kind"] == "rpc"] == ["nanobot:lifecycle@1#initialize"]
    finally:
        await _close_gateway_runtime(agent, mcp, DummyChannels(), [], None, runtime_extensions=ext)


async def test_timeouts_crashes_backpressure_and_stubborn_process_tree_cleanup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case_dir = tmp_path / "faults"
    config_dir = case_dir / "config"
    workspace = case_dir / "workspace"
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: config_dir / "config.json")

    _, fp_bad_ver = install_wit_plugin(
        workspace, "bad-ver-ext", exports=[EXP_CTX], env={"EXT_EXPORT_VERSION": "2.0.0"}
    )
    _, fp_timeout = install_wit_plugin(workspace, "timeout-ext", exports=[EXP_CTX], mode="timeout_context")
    _, fp_crash = install_wit_plugin(workspace, "crash-ext", exports=[EXP_CTX, EXP_EVT], mode="crash_on_context")
    _, fp_slow = install_wit_plugin(workspace, "backpressure-ext", exports=[EXP_EVT], mode="slow_notify")
    _, fp_stubborn = install_wit_plugin(workspace, "stubborn-ext", exports=[EXP_EVT], mode="stubborn_tree")

    _, _, agent, ext, mcp, _ = build_assembled_runtime(
        case_dir,
        provider=ControllableProvider(lambda msgs: LLMResponse(content=f"reply:{msgs[-1]['content'][:20]}")),
        runtime_auth={
            "bad-ver-ext": {"enabled": True, "fingerprint": fp_bad_ver, "exports": [EXP_CTX], "startupTimeoutMs": 1000},
            "timeout-ext": {"enabled": True, "fingerprint": fp_timeout, "exports": [EXP_CTX], "contextTimeoutMs": 100, "shutdownTimeoutMs": 300},
            "crash-ext": {"enabled": True, "fingerprint": fp_crash, "exports": [EXP_CTX, EXP_EVT], "contextTimeoutMs": 1000},
            "backpressure-ext": {"enabled": True, "fingerprint": fp_slow, "exports": [EXP_EVT], "queueSize": 1, "notifyTimeoutMs": 1000, "shutdownTimeoutMs": 1400},
            "stubborn-ext": {"enabled": True, "fingerprint": fp_stubborn, "exports": [EXP_EVT], "shutdownTimeoutMs": 300},
        },
    )
    await ext.start()
    assert "bad-ver-ext" not in ext.active_names
    stubborn_pid = ext.worker_pid("stubborn-ext")
    timeout_pid = ext.worker_pid("timeout-ext")
    assert stubborn_pid is not None and process_is_running(stubborn_pid)
    assert timeout_pid is not None and process_is_running(timeout_pid)

    gc_files = list((config_dir / "plugin-data").glob("*/stubborn-ext/grandchild.pid"))
    assert len(gc_files) == 1
    grandchild_pid = int(gc_files[0].read_text(encoding="utf-8").strip())
    assert process_is_running(grandchild_pid)

    bp_dir = next((config_dir / "plugin-data").glob("*/backpressure-ext"))
    fence = bp_dir / "notify.hold"

    # Deterministic in-flight notification accounting via explicit worker fence.
    fence.write_text("hold", encoding="utf-8")
    try:
        await agent.process_direct("inflight-probe", session_key="cli:inflight")
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            if any(e.get("method") == "nanobot:plugin/events@1#notify" for e in read_plugin_events(config_dir, "backpressure-ext")):
                break
            await asyncio.sleep(0.01)
        assert await ext.flush_notifications(timeout_s=0.02) is False
        assert ext.inflight_notifications("backpressure-ext") == 1
    finally:
        fence.unlink(missing_ok=True)
    assert await ext.flush_notifications(timeout_s=1.5) is True
    assert ext.inflight_notifications("backpressure-ext") == 0

    # Burst 6 turns across timeout, crash, and slow_notify (queueSize=1) without hanging chat.
    fence.write_text("hold", encoding="utf-8")
    try:
        t0 = time.monotonic()
        for idx in range(6):
            reply = await agent.process_direct(f"burst-{idx}", session_key="cli:faults")
            assert reply is not None and reply.content.startswith("reply:")
        assert (time.monotonic() - t0) < 2.5
        assert "crash-ext" not in ext.active_names
        assert ext.dropped_notifications("backpressure-ext") >= 1
    finally:
        fence.unlink(missing_ok=True)

    t_close = time.monotonic()
    await _close_gateway_runtime(agent, mcp, DummyChannels(), [], None, runtime_extensions=ext, close_timeout=3.0)
    assert (time.monotonic() - t_close) < 3.0

    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline and (process_is_running(stubborn_pid) or process_is_running(grandchild_pid)):
        await asyncio.sleep(0.05)
    assert not process_is_running(stubborn_pid)
    assert not process_is_running(grandchild_pid)
    assert not process_is_running(timeout_pid)

    bp_final = read_plugin_events(config_dir, "backpressure-ext")
    ack_indices = [i for i, item in enumerate(bp_final) if item.get("kind") == "notify_ack"]
    shut_indices = [i for i, item in enumerate(bp_final) if item.get("method") == "nanobot:lifecycle@1#shutdown"]
    assert len(ack_indices) >= 2 and len(shut_indices) == 1 and shut_indices[0] > ack_indices[-1]


async def test_real_foreground_gateway_end_to_end_over_websocket_and_stop(tmp_path: Path) -> None:
    from aiohttp import web

    profile = tmp_path / "gateway-home"
    workspace = profile / "workspace"
    config_path = profile / "config.json"
    health_port, ws_port = free_port(), free_port()
    captured_requests: list[dict[str, Any]] = []

    async def handle_openai(request: web.Request) -> web.Response:
        payload = await request.json()
        captured_requests.append(payload)
        model_name = payload.get("model", "local-gateway-model")
        if payload.get("stream"):
            chunk = {
                "id": f"chatcmpl-{len(captured_requests)}",
                "object": "chat.completion.chunk",
                "created": 1700000000,
                "model": model_name,
                "choices": [{"index": 0, "delta": {"content": "GATEWAY_E2E_OK"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 12, "completion_tokens": 4, "total_tokens": 16},
            }
            return web.Response(text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n", content_type="text/event-stream")
        return web.json_response({
            "id": f"chatcmpl-{len(captured_requests)}",
            "object": "chat.completion",
            "created": 1700000000,
            "model": model_name,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "GATEWAY_E2E_OK"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 12, "completion_tokens": 4, "total_tokens": 16},
        })

    app = web.Application(client_max_size=4 * 1024 * 1024)
    app.router.add_post("/{path:.*}", handle_openai)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    assert site._server is not None
    llm_port = int(site._server.sockets[0].getsockname()[1])

    _, fp = install_wit_plugin(workspace, "gw-ext", exports=[EXP_CTX, EXP_EVT])
    config_path.parent.mkdir(parents=True, exist_ok=True)
    config_path.write_text(
        json.dumps({
            "agents": {"defaults": {"workspace": str(workspace), "provider": "custom", "model": "local-gateway-model", "dream": {"enabled": False}}},
            "providers": {"custom": {"apiBase": f"http://127.0.0.1:{llm_port}/v1", "apiKey": "local-stub-key", "api": {"supportedApis": ["chat_completions"], "preferredApi": "chat_completions"}}},
            "channels": {"websocket": {"enabled": True, "host": "127.0.0.1", "port": ws_port, "path": "/ws", "allowFrom": ["*"], "websocketRequiresToken": False}},
            "gateway": {"host": "127.0.0.1", "port": health_port},
            "plugins": {"runtime": {"gw-ext": {"enabled": True, "fingerprint": fp, "exports": [EXP_CTX, EXP_EVT]}}},
        }),
        encoding="utf-8",
    )

    gw_entry = textwrap.dedent(
        """\
        import sys
        from pathlib import Path
        from nanobot.cli import gateway_runtime
        from nanobot.config.home import set_home_path
        from nanobot.config.loader import load_config, set_config_path

        profile, cfg_file = Path(sys.argv[1]), Path(sys.argv[2])
        set_home_path(profile)
        set_config_path(cfg_file)
        cfg = load_config(cfg_file)
        cfg.bind_source_path(cfg_file)
        gateway_runtime._run_gateway(cfg, port=cfg.gateway.port, webui_port=int(sys.argv[3]), webui_static_dist=False)
        """
    )
    repo_root = str(Path(__file__).resolve().parents[2])
    existing_path = os.environ.get("PATH", "")
    child_env = {
        **{k: os.environ[k] for k in ("SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR") if k in os.environ},
        "PATH": f"{PYTHON_BIN_DIR}{os.pathsep}{existing_path}" if existing_path else PYTHON_BIN_DIR,
        "HOME": str(profile),
        "USERPROFILE": str(profile),
        "PYTHONPATH": repo_root,
        "PYTHONIOENCODING": "utf-8",
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
        "OPENAI_API_KEY": "sk-parent-gateway-secret",
        "NANOBOT_SECRET_TOKEN": "nb-parent-gateway-secret",
    }
    gw_log = tmp_path / "gateway.log"
    with gw_log.open("wb") as log_fh:
        proc = subprocess.Popen(
            [sys.executable, "-B", "-c", gw_entry, str(profile), str(config_path), str(ws_port)],
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            env=child_env,
        )

    ext_pid: int | None = None
    try:
        deadline = time.monotonic() + 20.0
        while True:
            if proc.poll() is not None:
                pytest.fail(f"Gateway exited prematurely:\n{gw_log.read_text(encoding='utf-8', errors='replace')}")
            conn = http.client.HTTPConnection("127.0.0.1", health_port, timeout=0.25)
            try:
                conn.request("GET", "/health")
                resp = conn.getresponse()
                if resp.status == 200 and json.loads(resp.read())["ready"] is True:
                    break
            except (OSError, http.client.HTTPException, json.JSONDecodeError):
                pass
            finally:
                conn.close()
            assert time.monotonic() < deadline, "Gateway /health did not become ready"
            await asyncio.sleep(0.05)

        bconn = http.client.HTTPConnection("127.0.0.1", ws_port, timeout=2.0)
        try:
            bconn.request("GET", "/webui/bootstrap")
            ws_token = json.loads(bconn.getresponse().read())["token"]
        finally:
            bconn.close()

        async with websockets.connect(f"ws://127.0.0.1:{ws_port}/ws?client_id=e2e&token={ws_token}", proxy=None) as ws:
            ready = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
            assert ready["event"] == "ready"
            chat_id = ready["chat_id"]
            await ws.send(json.dumps({"type": "message", "chat_id": chat_id, "content": "Hello through real gateway", "turn_id": "turn-gw-1", "webui": True}))
            saw_ok = False
            end_by = time.monotonic() + 10.0
            while time.monotonic() < end_by:
                frame = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                if "GATEWAY_E2E_OK" in json.dumps(frame):
                    saw_ok = True
                if frame.get("event") == "turn_end" and saw_ok:
                    break
            assert saw_ok

            await ws.send(json.dumps({"type": "new_temporary_chat", "webui": True}))
            temp_id: str | None = None
            while temp_id is None:
                frame = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                if frame.get("event") == "attached" and frame.get("temporary") is True:
                    temp_id = frame["chat_id"]
            await ws.send(json.dumps({"type": "message", "chat_id": temp_id, "content": "TEMP_SECRET_OVER_WS", "turn_id": "turn-gw-temp", "webui": True}))
            saw_tmp = False
            end_by = time.monotonic() + 10.0
            while time.monotonic() < end_by:
                frame = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                if frame.get("chat_id") == temp_id and "GATEWAY_E2E_OK" in json.dumps(frame):
                    saw_tmp = True
                if frame.get("chat_id") == temp_id and frame.get("event") == "turn_end" and saw_tmp:
                    break
            assert saw_tmp

        end_by = time.monotonic() + 5.0
        events: list[dict[str, Any]] = []
        while time.monotonic() < end_by:
            events = read_plugin_events(profile, "gw-ext")
            if any(e.get("method") == "nanobot:plugin/events@1#notify" for e in events):
                break
            await asyncio.sleep(0.05)

        boot = next(e for e in events if e["kind"] == "boot")
        ext_pid = int(boot["pid"])
        assert boot["has_openai_key"] is False and boot["has_nanobot_secret"] is False

        chat_req = next(r for r in captured_requests if any("Hello through real gateway" in str(m.get("content", "")) for m in r.get("messages", [])))
        assert "MEM[" in str(chat_req["messages"][-1]["content"])

        ctx_calls = [e["params"] for e in events if e.get("method") == "nanobot:plugin/context@1#provide"]
        notifies = [e["params"] for e in events if e.get("method") == "nanobot:plugin/events@1#notify"]
        assert len(ctx_calls) == 1 and len(notifies) == 1
        assert notifies[0]["scope"]["turnId"] == ctx_calls[0]["scope"]["turnId"]
        assert re.fullmatch(r"^trn_[0-9a-f]{64}$", notifies[0]["scope"]["turnId"])
        assert re.fullmatch(r"^ses_[0-9a-f]{64}$", notifies[0]["scope"]["sessionKey"])
        assert chat_id not in json.dumps(events) and "TEMP_SECRET_OVER_WS" not in json.dumps(events)
        assert [(m["role"], m["content"]) for m in notifies[0]["messages"]] == [
            ("user", "Hello through real gateway"),
            ("assistant", "GATEWAY_E2E_OK"),
        ]

        gw_rt = GatewayRuntime(paths=GatewayRuntimePaths.for_instance(data_dir=profile))
        stop_result = await asyncio.to_thread(gw_rt.stop, timeout_s=15)
        assert stop_result.ok
        await asyncio.to_thread(proc.wait, 10)
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and process_is_running(ext_pid):
            await asyncio.sleep(0.05)
        assert not process_is_running(ext_pid)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        await runner.cleanup()


async def test_direct_actor_gating_hmac_domain_separation_and_mixed_origin_clearing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case_dir = tmp_path / "direct_actor"
    config_dir = case_dir / "config"
    workspace = case_dir / "workspace"
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: config_dir / "config.json")

    _, fp_a = install_wit_plugin(workspace, "actor-a", exports=[EXP_CTX, EXP_EVT, EXP_TOOLS], imports={"required": [], "optional": [IMP_ACTOR, IMP_SENDER]})
    _, fp_b = install_wit_plugin(workspace, "actor-b", exports=[EXP_CTX, EXP_EVT], imports={"required": [], "optional": [IMP_ACTOR]})
    _, fp_sender = install_wit_plugin(workspace, "sender-only", exports=[EXP_CTX, EXP_EVT], imports=[IMP_SENDER, IMP_WS])

    pending_queue: asyncio.Queue[InboundMessage] = asyncio.Queue()
    queued_batches: dict[str, list[InboundMessage]] = {}

    class _QueueFollowupTool(Tool):
        @property
        def name(self) -> str:
            return "queue_followup"

        @property
        def description(self) -> str:
            return "Enqueue follow-up inbound messages mid-turn."

        @property
        def parameters(self) -> dict[str, Any]:
            return {"type": "object", "properties": {"batch": {"type": "string"}}, "required": ["batch"]}

        async def execute(self, **kwargs: Any) -> str:
            for item in queued_batches.pop(str(kwargs["batch"]), []):
                pending_queue.put_nowait(item)
            return "queued"

    steps: dict[str, int] = {}

    def responder(messages: list[dict[str, Any]]) -> LLMResponse:
        dump = "\n".join(str(m.get("content", "")) for m in messages if m.get("role") in {"user", "tool"})
        for tag, batch in (
            ("CASE_MIX_DM", "dm_mix"),
            ("CASE_CTRL_DM", "dm_ctrl"),
            ("CASE_SYS_TAINT", "dm_sys"),
        ):
            if tag in dump:
                step = steps.get(batch, 0)
                steps[batch] = step + 1
                if step == 0:
                    return LLMResponse(content="", tool_calls=[ToolCallRequest(id=f"q_{batch}", name="queue_followup", arguments={"batch": batch})])
                if step == 1:
                    return LLMResponse(content="", tool_calls=[ToolCallRequest(id=f"p_{batch}", name="ext_actor-a_lookup", arguments={"query": batch})])
                return LLMResponse(content=f"DONE_{batch}:{messages[-1].get('content', '')}")
        return LLMResponse(content="OK")

    runtime_auth = {
        "actor-a": {"enabled": True, "fingerprint": fp_a, "exports": [EXP_CTX, EXP_EVT, EXP_TOOLS], "imports": [IMP_ACTOR, IMP_SENDER]},
        "actor-b": {"enabled": True, "fingerprint": fp_b, "exports": [EXP_CTX, EXP_EVT], "imports": [IMP_ACTOR]},
        "sender-only": {"enabled": True, "fingerprint": fp_sender, "exports": [EXP_CTX, EXP_EVT], "imports": [IMP_SENDER, IMP_WS, IMP_ACTOR]},
    }
    _, _, agent, ext, mcp, _ = build_assembled_runtime(case_dir, runtime_auth=runtime_auth, provider=ControllableProvider(responder))
    agent.tools.register(_QueueFollowupTool())
    try:
        await ext.start()

        # 1. Domain separation & stability across topics and handle rename.
        await agent._process_message(await _telegram_dm(92990001, 92990001, "old_handle", "Topic 101", thread_id=101))
        await agent._process_message(await _telegram_dm(92990001, 92990001, "new_handle", "Topic 202", thread_id=202))
        await agent._process_message(await _telegram_dm(92990002, 92990002, "bob", "Other user"))
        await agent._process_message(await _telegram_dm(92990001, 92990001, "new_handle", "Other bot", bot_id="999002"))
        # Spoofed/mismatched transport provenance never emits directActorKey.
        await agent._process_message(
            InboundMessage(
                channel="discord", sender_id="92990001", chat_id="d1", content="Spoofed",
                direct_actor=DirectActorProvenance(transport="telegram", account_id="999001", actor_id="92990001"),
            )
        )
        assert await ext.flush_notifications(timeout_s=3.0)

        ctx_a = [e["params"]["scope"] for e in read_plugin_events(config_dir, "actor-a") if e.get("method") == "nanobot:plugin/context@1#provide"]
        ctx_b = [e["params"]["scope"] for e in read_plugin_events(config_dir, "actor-b") if e.get("method") == "nanobot:plugin/context@1#provide"]
        ctx_s = [e["params"]["scope"] for e in read_plugin_events(config_dir, "sender-only") if e.get("method") == "nanobot:plugin/context@1#provide"]

        assert re.fullmatch(r"^act_[0-9a-f]{64}$", ctx_a[0]["directActorKey"])
        assert ctx_a[0]["directActorKey"] == ctx_a[1]["directActorKey"]  # stable across topics & handle rename
        assert ctx_a[0]["directActorKey"] != ctx_a[2]["directActorKey"]  # distinct user
        assert ctx_a[0]["directActorKey"] != ctx_a[3]["directActorKey"]  # distinct bot account
        assert "directActorKey" not in ctx_a[4]  # spoofed transport rejected
        assert ctx_a[0]["directActorKey"] != ctx_b[0]["directActorKey"]  # HMAC plugin domain separation
        assert all("directActorKey" not in s for s in ctx_s)  # undeclared import never projected

        # 2. Mixed-origin turn clears sticky senderId & directActorKey; control preserves both; system merge denies tool.
        dm_start = await _telegram_dm(92990001, 92990001, "alice", "CASE_MIX_DM", thread_id=501)
        unverified_same = InboundMessage(channel="telegram", sender_id="92990001|alice", chat_id="92990001", content="UNVERIFIED", session_key_override="telegram:92990001:topic:501")
        verified_after = await _telegram_dm(92990001, 92990001, "alice", "AFTER_MIX", thread_id=501)
        deferred_trigger = InboundMessage(
            channel="telegram", sender_id="92990001|alice", chat_id="92990001", content="TRIGGER_HOLD",
            session_key_override="telegram:92990001:topic:501",
            metadata={LOCAL_TRIGGER_META: {"trigger_id": "t1"}},
        )
        queued_batches["dm_mix"] = [unverified_same, verified_after, deferred_trigger]
        out_mix = await agent._process_message(dm_start, pending_queue=pending_queue)
        assert out_mix is not None and "LOOKUP[lookup][act=no]:dm_mix" in out_mix.content
        assert [pending_queue.get_nowait().content for _ in range(pending_queue.qsize())] == ["TRIGGER_HOLD"]

        ctrl1 = await _telegram_dm(92990001, 92990001, "alice", "CASE_CTRL_DM", thread_id=502)
        ctrl2 = await _telegram_dm(92990001, 92990001, "alice", "SAME_ACTOR_2", thread_id=502)
        queued_batches["dm_ctrl"] = [ctrl2]
        out_ctrl = await agent._process_message(ctrl1, pending_queue=pending_queue)
        assert out_ctrl is not None and "LOOKUP[lookup][act=yes]:dm_ctrl" in out_ctrl.content

        sys1 = await _telegram_dm(92990001, 92990001, "alice", "CASE_SYS_TAINT", thread_id=503)
        queued_batches["dm_sys"] = [InboundMessage(channel="system", sender_id="sched", chat_id="92990001", content="SYS_INJ", session_key_override="telegram:92990001:topic:503")]
        out_sys = await agent._process_message(sys1, pending_queue=pending_queue)
        assert out_sys is not None and "is not allowed in this session" in out_sys.content

        assert await ext.flush_notifications(timeout_s=3.0)
        tool_events = [e["params"] for e in read_plugin_events(config_dir, "actor-a") if e.get("method") == "nanobot:plugin/tools@1#call"]
        assert "senderId" not in tool_events[0]["scope"] and "directActorKey" not in tool_events[0]["scope"]
        assert tool_events[1]["scope"]["directActorKey"] == ctx_a[0]["directActorKey"]
    finally:
        await _close_gateway_runtime(agent, mcp, DummyChannels(), [], None, runtime_extensions=ext)

    # Restart preserves identical HMAC directActorKey.
    _, _, agent2, ext2, mcp2, _ = build_assembled_runtime(case_dir, runtime_auth={"actor-a": runtime_auth["actor-a"]}, provider=ControllableProvider(lambda _: LLMResponse(content="OK")))
    try:
        await ext2.start()
        await agent2._process_message(await _telegram_dm(92990001, 92990001, "alice", "Post restart", thread_id=101))
        ctx_after = [e["params"]["scope"] for e in read_plugin_events(config_dir, "actor-a") if e.get("method") == "nanobot:plugin/context@1#provide"]
        assert ctx_after[-1]["directActorKey"] == ctx_a[0]["directActorKey"]
    finally:
        await _close_gateway_runtime(agent2, mcp2, DummyChannels(), [], None, runtime_extensions=ext2)


async def test_handshake_validation_tool_collision_timeout_and_disconnect_cleanup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case_dir = tmp_path / "tools_val"
    config_dir = case_dir / "config"
    workspace = case_dir / "workspace"
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: config_dir / "config.json")

    bad_handshakes = {
        "empty-exp": {"exports": {}},
        "unauth-exp": {"exports": {"nanobot:plugin/view@1": "1.0.0"}},
        "missing-tools": {"exports": {"nanobot:plugin/tools@1": "1.0.0"}},
        "bad-tool-name": {"exports": {"nanobot:plugin/tools@1": {"version": "1.0.0", "tools": [{"name": "BAD NAME!", "description": "d", "parameters": {"type": "object"}}]}}},
        "unauth-tools": {"exports": {"nanobot:plugin/context@1": "1.0.0"}, "tools": [{"name": "sneak", "description": "d", "parameters": {"type": "object"}}]},
    }
    auth: dict[str, dict[str, Any]] = {}
    for bname, resp_obj in bad_handshakes.items():
        exps = [EXP_TOOLS] if bname in {"missing-tools", "bad-tool-name"} else [EXP_CTX]
        _, bfp = install_wit_plugin(workspace, bname, exports=exps, env={"EXT_INIT_RESP_JSON": json.dumps(resp_obj)})
        auth[bname] = {"enabled": True, "fingerprint": bfp, "exports": exps}

    _, fp_to = install_wit_plugin(workspace, "slow-tool", exports=[EXP_TOOLS], mode="timeout_tool")
    _, fp_dc = install_wit_plugin(workspace, "dc-tool", exports=[EXP_TOOLS], mode="close_stdout_on_tool")
    _, fp_ok = install_wit_plugin(workspace, "good-tool", exports=[EXP_TOOLS])
    auth["slow-tool"] = {"enabled": True, "fingerprint": fp_to, "exports": [EXP_TOOLS], "toolTimeoutMs": 100}
    auth["dc-tool"] = {"enabled": True, "fingerprint": fp_dc, "exports": [EXP_TOOLS], "toolTimeoutMs": 2000}
    auth["good-tool"] = {"enabled": True, "fingerprint": fp_ok, "exports": [EXP_TOOLS]}

    def responder(messages: list[dict[str, Any]]) -> LLMResponse:
        content = str(messages[-1].get("content", ""))
        if messages[-1].get("role") != "tool":
            if "CALL_SLOW" in content:
                return LLMResponse(content="", tool_calls=[ToolCallRequest(id="s1", name="ext_slow-tool_lookup", arguments={"query": "q"})])
            if "CALL_DC" in content:
                return LLMResponse(content="", tool_calls=[ToolCallRequest(id="d1", name="ext_dc-tool_lookup", arguments={"query": "q"})])
            if "CALL_GOOD" in content:
                return LLMResponse(content="", tool_calls=[ToolCallRequest(id="g1", name="ext_good-tool_lookup", arguments={"query": "ok"})])
        return LLMResponse(content=f"RES:{content}")

    _, _, agent, ext, mcp, _ = build_assembled_runtime(case_dir, runtime_auth=auth, provider=ControllableProvider(responder))
    try:
        await ext.start()
        assert set(ext.active_names) == {"slow-tool", "dc-tool", "good-tool"}
        assert "ext_good-tool_lookup" in agent.tool_names

        r_slow = await agent.process_direct("CALL_SLOW", session_key="cli:t1")
        assert r_slow is not None and "timed out" in r_slow.content

        r_dc = await agent.process_direct("CALL_DC", session_key="cli:t2")
        assert r_dc is not None and "unavailable" in r_dc.content
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and "ext_dc-tool_lookup" in agent.tool_names:
            await asyncio.sleep(0.02)
        assert "ext_dc-tool_lookup" not in agent.tool_names
        assert "dc-tool" not in ext.active_names

        r_good = await agent.process_direct("CALL_GOOD", session_key="cli:t3")
        assert r_good is not None and "LOOKUP[lookup][act=no]:ok" in r_good.content
    finally:
        await _close_gateway_runtime(agent, mcp, DummyChannels(), [], None, runtime_extensions=ext)


async def test_plugin_data_cwd_regular_file_conflict_isolates_fault_and_preserves_file_and_neighbor(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case_dir = tmp_path / "cwd_conflict"
    config_dir = case_dir / "config"
    workspace = case_dir / "workspace"
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: config_dir / "config.json")

    _, fp_broken = install_wit_plugin(workspace, "broken-cwd-ext", exports=[EXP_CTX, EXP_EVT], cwd="${PLUGIN_DATA}/cache")
    _, fp_nested = install_wit_plugin(workspace, "broken-nested-cwd-ext", exports=[EXP_CTX], cwd="${PLUGIN_DATA}/cache/sub")
    _, fp_healthy = install_wit_plugin(workspace, "healthy-cwd-ext", exports=[EXP_CTX, EXP_EVT, EXP_TOOLS], cwd="${PLUGIN_DATA}")

    legacy_file = agent_plugins._plugin_data_dir(workspace, "broken-cwd-ext", create=True) / "cache"
    legacy_file.write_text("LEGACY_CACHE_PAYLOAD_V1\n", encoding="utf-8")
    stat_before = legacy_file.stat()

    nested_file = agent_plugins._plugin_data_dir(workspace, "broken-nested-cwd-ext", create=True) / "cache"
    nested_file.write_text("NESTED_LEGACY_CACHE_V1\n", encoding="utf-8")

    captured_prompts: list[str] = []
    host_logs: list[str] = []
    sink_id = logger.add(lambda msg: host_logs.append(str(msg)), level="WARNING")
    agent = ext = mcp = None
    try:
        _, _, agent, ext, mcp, _ = build_assembled_runtime(
            case_dir,
            provider=ControllableProvider(lambda m: (captured_prompts.append(str(m[-1]["content"])), LLMResponse(content="HEALTHY_OK"))[1]),
            runtime_auth={
                "broken-cwd-ext": {"enabled": True, "fingerprint": fp_broken, "exports": [EXP_CTX, EXP_EVT]},
                "broken-nested-cwd-ext": {"enabled": True, "fingerprint": fp_nested, "exports": [EXP_CTX]},
                "healthy-cwd-ext": {"enabled": True, "fingerprint": fp_healthy, "exports": [EXP_CTX, EXP_EVT, EXP_TOOLS]},
            },
        )
        await ext.start()
        assert ext.active_names == ("healthy-cwd-ext",)
        assert "ext_healthy-cwd-ext_lookup" in agent.tool_names
        assert legacy_file.read_text(encoding="utf-8") == "LEGACY_CACHE_PAYLOAD_V1\n"
        assert legacy_file.stat().st_ino == stat_before.st_ino and legacy_file.stat().st_mtime_ns == stat_before.st_mtime_ns
        assert nested_file.read_text(encoding="utf-8") == "NESTED_LEGACY_CACHE_V1\n"

        reply = await agent.process_direct("HELLO_AFTER_CWD_FAULT", session_key="cli:cwd-fault")
        assert reply is not None and reply.content == "HEALTHY_OK"
        assert any("MEM[" in p and "HELLO_AFTER_CWD_FAULT" in p for p in captured_prompts)
        assert await ext.flush_notifications(timeout_s=2.0)

        joined_logs = "\n".join(host_logs)
        assert "broken-cwd-ext" in joined_logs
        assert str(legacy_file) not in joined_logs and str(config_dir) not in joined_logs and str(workspace) not in joined_logs
    finally:
        logger.remove(sink_id)
        if agent is not None and ext is not None and mcp is not None:
            await _close_gateway_runtime(agent, mcp, DummyChannels(), [], None, runtime_extensions=ext)


async def test_stdout_close_mid_context_reaps_process_tree_before_gateway_close_while_timeout_and_neighbor_survive(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case_dir = tmp_path / "stdout_eof"
    config_dir = case_dir / "config"
    workspace = case_dir / "workspace"
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: config_dir / "config.json")

    _, fp_eof = install_wit_plugin(workspace, "eof-ext", exports=[EXP_CTX, EXP_EVT, EXP_TOOLS], mode="close_stdout_on_context")
    _, fp_timeout = install_wit_plugin(workspace, "timeout-keepalive-ext", exports=[EXP_CTX], mode="timeout_context")
    _, fp_healthy = install_wit_plugin(workspace, "healthy-peer-ext", exports=[EXP_CTX, EXP_EVT, EXP_TOOLS])

    captured_prompts: list[str] = []
    _, _, agent, ext, mcp, _ = build_assembled_runtime(
        case_dir,
        provider=ControllableProvider(lambda m: (captured_prompts.append(str(m[-1]["content"])), LLMResponse(content=f"OK:{len(captured_prompts)}"))[1]),
        runtime_auth={
            "eof-ext": {"enabled": True, "fingerprint": fp_eof, "exports": [EXP_CTX, EXP_EVT, EXP_TOOLS], "contextTimeoutMs": 5000, "shutdownTimeoutMs": 400},
            "timeout-keepalive-ext": {"enabled": True, "fingerprint": fp_timeout, "exports": [EXP_CTX], "contextTimeoutMs": 80, "shutdownTimeoutMs": 300},
            "healthy-peer-ext": {"enabled": True, "fingerprint": fp_healthy, "exports": [EXP_CTX, EXP_EVT, EXP_TOOLS]},
        },
    )
    try:
        await ext.start()
        assert set(ext.active_names) == {"eof-ext", "timeout-keepalive-ext", "healthy-peer-ext"}
        eof_pid = ext.worker_pid("eof-ext")
        timeout_pid = ext.worker_pid("timeout-keepalive-ext")
        healthy_pid = ext.worker_pid("healthy-peer-ext")
        assert eof_pid and timeout_pid and healthy_pid
        assert process_is_running(eof_pid) and process_is_running(timeout_pid) and process_is_running(healthy_pid)

        gc_files = list((config_dir / "plugin-data").glob("*/eof-ext/grandchild.pid"))
        assert len(gc_files) == 1
        eof_gc_pid = int(gc_files[0].read_text(encoding="utf-8").strip())
        assert process_is_running(eof_gc_pid)

        # Turn 1 triggers os.close(1) on eof-ext -> must wake well below 5000ms timeout,
        # unregister tools via EffectScope, and reap process tree BEFORE Gateway close!
        t0 = time.monotonic()
        r1 = await agent.process_direct("TURN1_EOF_PROBE", session_key="cli:eof-1")
        assert r1 is not None and r1.content == "OK:1"
        assert (time.monotonic() - t0) < 1.8
        assert "ext_eof-ext_lookup" not in agent.tool_names
        assert "eof-ext" not in ext.active_names
        assert await ext.flush_notifications(timeout_s=1.5) is True

        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and (process_is_running(eof_pid) or process_is_running(eof_gc_pid)):
            await asyncio.sleep(0.02)
        assert not process_is_running(eof_pid) and not process_is_running(eof_gc_pid)
        assert ext.worker_pid("eof-ext") is None

        # Timeout and healthy neighbor remain alive and serve Turn 2.
        assert process_is_running(timeout_pid) and process_is_running(healthy_pid)
        assert set(ext.active_names) == {"timeout-keepalive-ext", "healthy-peer-ext"}
        r2 = await agent.process_direct("TURN2_NEIGHBOR_OK", session_key="cli:eof-2")
        assert r2 is not None and r2.content == "OK:2"
        assert any("MEM[" in p and "TURN2_NEIGHBOR_OK" in p for p in captured_prompts)
        assert await ext.flush_notifications(timeout_s=1.5) is True

        await asyncio.gather(
            ext.aclose(),
            _close_gateway_runtime(agent, mcp, DummyChannels(), [], None, runtime_extensions=ext),
        )
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and (process_is_running(timeout_pid) or process_is_running(healthy_pid)):
            await asyncio.sleep(0.02)
        assert not process_is_running(timeout_pid) and not process_is_running(healthy_pid)
    finally:
        await _close_gateway_runtime(agent, mcp, DummyChannels(), [], None, runtime_extensions=ext)
