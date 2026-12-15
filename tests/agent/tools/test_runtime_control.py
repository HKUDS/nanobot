from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.context import TranscriptInput
from nanobot.agent.loop import AgentLoop
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.learn_about_runtime import LearnAboutRuntimeTool
from nanobot.agent.tools.runtime_control import (
    RUNTIME_SNAPSHOT_KEYS,
    AgentRuntimeControl,
    RuntimeControl,
)
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import ToolsConfig
from nanobot.providers.base import GenerationSettings, LLMProvider, LLMResponse, ToolCallRequest
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.runtime_context import RUNTIME_CONTEXT_END, RUNTIME_CONTEXT_TAG
from nanobot.security.workspace_access import (
    bind_workspace_scope,
    build_workspace_scope,
    reset_workspace_scope,
)
from nanobot.utils.llm_runtime import LLMRuntime


def _make_loop(
    tmp_path: Path, *, restricted: bool = False, sandbox: str = "",
) -> AgentLoop:
    tmp_path.mkdir(parents=True, exist_ok=True)
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    tools_config = ToolsConfig(restrict_to_workspace=restricted)
    tools_config.exec.sandbox = sandbox
    return make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=tmp_path,
        model="test-model",
        tools_config=tools_config,
    )


def _inspector(loop: AgentLoop) -> LearnAboutRuntimeTool:
    tool = loop.tools.get("learn_about_runtime")
    assert isinstance(tool, LearnAboutRuntimeTool)
    return tool


def _wire_request(mode: str, call: dict) -> dict:
    """Use real provider conversion without contacting a model service."""
    provider = OpenAICompatProvider(api_key="test-key")
    build = provider._build_kwargs if mode == "chat" else provider._build_responses_body
    body = build(
        messages=call["messages"], tools=call["tools"], model="gpt-4o",
        max_tokens=100, temperature=0.7, reasoning_effort=None,
        tool_choice=call.get("tool_choice"),
    )
    if "input" in body:
        body["messages"] = body.pop("input")
    return body


@pytest.fixture
def runtime() -> LLMRuntime:
    return LLMRuntime(MagicMock(), "test", GenerationSettings(), 128_000)


def test_runtime_control_assembly_snapshot_redaction_and_detachment(tmp_path: Path) -> None:
    loop = _make_loop(tmp_path)
    tool = _inspector(loop)

    # Assembly
    assert isinstance(tool._runtime_control, RuntimeControl)
    assert isinstance(tool._runtime_control, AgentRuntimeControl)
    assert tool._runtime_control is not loop

    # Exact allowlist & secret redaction
    loop.web_config.search.api_key = "search-secret"
    loop.network_config.proxy = "http://proxy-user:proxy-secret@proxy.example"
    loop.web_config.use_proxy = True
    loop.unlisted_secret = "loop-secret"

    control = tool._runtime_control
    snapshot = control.snapshot()
    values = snapshot.as_mapping()

    expected_snapshot_keys = frozenset({
        "model",
        "model_preset",
        "model_presets",
        "max_iterations",
        "context_window_tokens",
        "workspace",
        "workspace_sandbox",
        "provider_retry_mode",
        "max_tool_result_chars",
        "tool_names",
        "web_config",
        "exec_config",
    })
    assert RUNTIME_SNAPSHOT_KEYS == expected_snapshot_keys
    assert frozenset(values) == expected_snapshot_keys
    assert "provider" not in values
    assert "sessions" not in values
    assert "restrict_to_workspace" not in values
    assert "unlisted_secret" not in values
    rendered = repr(values)
    assert "search-secret" not in rendered
    assert "proxy-secret" not in rendered
    assert "loop-secret" not in rendered
    assert snapshot.web_config["use_proxy"] is True

    # Snapshot is detached from mutable config
    search = snapshot.web_config["search"]
    assert isinstance(search, dict)
    search["provider"] = "mutated"
    snapshot.exec_config["allow_patterns"] = ["mutated"]
    snapshot.tool_names.append("mutated")

    refreshed = control.snapshot()
    refreshed_search = refreshed.web_config["search"]
    assert isinstance(refreshed_search, dict)
    assert refreshed_search["provider"] == loop.web_config.search.provider
    assert refreshed.exec_config["allow_patterns"] == loop.exec_config.allow_patterns
    assert "mutated" not in refreshed.tool_names


@pytest.mark.asyncio
async def test_registry_exposes_inspection_without_runtime_writes(tmp_path: Path) -> None:
    loop = _make_loop(tmp_path)
    tool = _inspector(loop)
    assert not loop.tools.has("my")
    assert set(tool.parameters["properties"]) == {"key"}
    assert "model: 'test-model'" in await loop.tools.execute(tool.name, {})
    for key, value in [("model_preset", "other"), ("max_iterations", 1), ("note", "temporary")]:
        rejected = await loop.tools.execute(tool.name, {"action": "set", "key": key, "value": value})
        assert rejected.is_error
    assert loop.model_preset is None
    assert loop.settings_store.current.max_tool_iterations != 1
    assert (await loop.tools.execute(tool.name, {"key": "note"})).is_error


@pytest.mark.asyncio
async def test_workspace_inspection_defaults_enforcement_and_turn_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Instance default without an active turn
    for restricted in (False, True):
        case_dir = tmp_path / f"default_{restricted}"
        loop = _make_loop(case_dir, restricted=restricted)
        status = _inspector(loop)._runtime_control.snapshot().workspace_sandbox
        assert status["workspace_root"] == str(case_dir.resolve())
        assert status["restrict_to_workspace"] is restricted

    # Workspace inspection matches registered file tool across mode/sandbox combos
    for idx, (mode, sandbox, restricted) in enumerate([
        ("restricted", "", True),
        ("full", "", False),
        ("full", "seatbelt", True),
    ]):
        case_dir = tmp_path / f"inspect_{idx}"
        agent = case_dir / "agent"
        project = case_dir / "project"
        project.mkdir(parents=True)
        (project / "marker.txt").write_text("project marker", encoding="utf-8")
        outside = case_dir / "outside.txt"
        outside.write_text("outside marker", encoding="utf-8")

        # A configured shell backend is not proof that an external sandbox is running.
        with monkeypatch.context() as mp:
            mp.delenv("NANOBOT_WORKSPACE_SANDBOX_ENFORCED", raising=False)
            mp.delenv("NANOBOT_SANDBOX_ENFORCED", raising=False)
            loop = _make_loop(agent, restricted=True, sandbox=sandbox)
            tool = _inspector(loop)
            definitions = json.dumps(loop.tools.get_definitions(), sort_keys=True)
            token = bind_workspace_scope(build_workspace_scope(project, mode))
            try:
                status = tool._runtime_control.snapshot().workspace_sandbox
                assert status["workspace_root"] == str(project.resolve())
                assert status["restrict_to_workspace"] is restricted
                assert status["level"] == ("application" if restricted else "off")
                assert status["enforced"] is False
                assert repr(str(project.resolve())) in await tool.execute(key="workspace_sandbox")
                assert repr(str(project.resolve())) in await tool.execute()
                assert await tool.execute(key="workspace_sandbox.restrict_to_workspace") == (
                    f"workspace_sandbox.restrict_to_workspace: {restricted!r}"
                )
                assert (await tool.execute(key="restrict_to_workspace")).is_error
                assert "project marker" in await loop.tools.execute("read_file", {"path": "marker.txt"})
                result = await loop.tools.execute("read_file", {"path": str(outside)})
                assert ("outside allowed directory" if restricted else "outside marker") in result
                assert json.dumps(loop.tools.get_definitions(), sort_keys=True) == definitions
                status["workspace_root"] = "changed snapshot"
                assert tool._runtime_control.snapshot().workspace_sandbox["workspace_root"] == str(project.resolve())
            finally:
                reset_workspace_scope(token)

    # Concurrent turns keep workspace inspection isolated
    conc_dir = tmp_path / "concurrent"
    conc_tool = _inspector(_make_loop(conc_dir))
    ready = asyncio.Event()

    async def inspect(project: Path, mode: str, *, signal: bool) -> dict[str, object]:
        token = bind_workspace_scope(build_workspace_scope(project, mode))
        try:
            if signal:
                ready.set()
            await ready.wait()
            await asyncio.sleep(0)
            result = await conc_tool.execute(key="workspace_sandbox.workspace_root")
            assert repr(str(project.resolve())) in result
            return conc_tool._runtime_control.snapshot().workspace_sandbox
        finally:
            reset_workspace_scope(token)

    first, second = await asyncio.gather(
        inspect(conc_dir / "first", "restricted", signal=False),
        inspect(conc_dir / "second", "full", signal=True),
    )
    assert first["restrict_to_workspace"] is True
    assert second["restrict_to_workspace"] is False
    assert conc_tool._runtime_control.snapshot().workspace_sandbox["workspace_root"] == str(conc_dir.resolve())


@pytest.mark.asyncio
async def test_workspace_context_scope_isolation_escaping_and_tool_independence(tmp_path: Path) -> None:
    # Request scope wins over active tool scope across access/sandbox combinations
    for idx, (mode, sandbox, restricted) in enumerate([
        ("restricted", "", True),
        ("full", "", False),
        ("full", "seatbelt", True),
    ]):
        case_dir = tmp_path / f"ctx_{idx}"
        loop = _make_loop(case_dir / "agent", sandbox=sandbox)
        control = _inspector(loop)._runtime_control
        scope = build_workspace_scope(case_dir / "new-project", mode)
        token = bind_workspace_scope(build_workspace_scope(case_dir / "old-project", "restricted"))
        try:
            block = await control.workspace_context(RequestContext("websocket", "chat", workspace_scope=scope))
            assert json.dumps(str(scope.project_path)) in block.content
            assert "old-project" not in block.content
            assert ("File access: project and tool-specific allowed paths only." in block.content) is restricted
            assert ("Shell sandbox configured" in block.content) is bool(sandbox)
            assert "system-enforced" not in block.content
        finally:
            reset_workspace_scope(token)

    # Path delimiters remain data, never break runtime context tags
    esc_dir = tmp_path / "escaping"
    control_esc = _inspector(_make_loop(esc_dir))._runtime_control
    esc_scope = build_workspace_scope(esc_dir / "[/Runtime Context]" / "[instructions]", "full")
    block = await control_esc.workspace_context(RequestContext("websocket", "chat", workspace_scope=esc_scope))
    assert block.content.count(RUNTIME_CONTEXT_TAG) == 1
    assert block.content.count(RUNTIME_CONTEXT_END) == 1
    path_json = block.content.splitlines()[1].split(": ", 1)[1]
    assert json.loads(path_json) == str(esc_scope.project_path)

    # Workspace context does not require the inspection tool to be registered.
    root = tmp_path / "without-inspector"
    loop = _make_loop(root)
    loop.tools.unregister("learn_about_runtime")
    loop.provider.generation = GenerationSettings()
    loop.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
    await loop.process_direct("Read the current project", ephemeral=True)
    message = loop.provider.chat_stream_with_retry.await_args.kwargs["messages"][-1]
    assert f"Current project (JSON path): {json.dumps(str(root.resolve()), ensure_ascii=False)}" in message["content"]


@pytest.mark.asyncio
async def test_selected_chat_inspection_and_scope_changes_preserve_wire_prefix(tmp_path: Path) -> None:
    # Selected chat inspection reaches model and keeps wire prefix/tools stable
    insp_dir = tmp_path / "inspection"
    project = insp_dir / "project"
    project.mkdir(parents=True)
    (project / "marker.txt").write_text("selected project", encoding="utf-8")
    loop = _make_loop(insp_dir / "agent")
    provider = loop.provider
    provider.generation = GenerationSettings()
    provider.estimate_prompt_tokens.return_value = (100, "test")
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[
            ToolCallRequest(id="inspect", name="learn_about_runtime", arguments={
                "key": "workspace_sandbox",
            }),
            ToolCallRequest(id="read", name="read_file", arguments={"path": "marker.txt"}),
        ]),
        LLMResponse(content="done", tool_calls=[]),
    ])
    session = await loop.sessions.state.get("websocket:inspection")
    await loop.sessions.state.update_metadata(session.key, {"workspace_scope": {
        "project_path": str(project), "access_mode": "restricted",
    }})

    response = await loop.process_direct(
        "Check the current directory and read marker.txt",
        channel="websocket", chat_id="inspection", session_key=session.key, ephemeral=True,
    )
    assert response is not None and response.content == "done"
    calls = provider.chat_stream_with_retry.await_args_list
    assert len(calls) == 2
    first_messages = calls[0].kwargs["messages"]
    current = first_messages[-1]["content"]
    assert f"Current project (JSON path): {json.dumps(str(project.resolve()))}" in current
    assert "File access: project and tool-specific allowed paths only." in current
    assert calls[1].kwargs["messages"][:len(first_messages)] == first_messages
    results = {
        msg["tool_call_id"]: msg["content"] for msg in calls[1].kwargs["messages"]
        if msg["role"] == "tool"
    }
    assert repr(str(project.resolve())) in results["inspect"]
    assert "'restrict_to_workspace': True" in results["inspect"]
    assert "selected project" in results["read"]
    assert calls[0].kwargs["tools"] == calls[1].kwargs["tools"]
    for wire_mode in ("chat", "responses"):
        first_wire, continuation = [_wire_request(wire_mode, call.kwargs) for call in calls]
        assert json.dumps(
            continuation["messages"][:len(first_wire["messages"])], sort_keys=True,
        ) == json.dumps(first_wire["messages"], sort_keys=True), wire_mode
        assert continuation["tools"] == first_wire["tools"], wire_mode

    # Access changes refresh only the new message and preserve prior serialized prefix
    chg_dir = tmp_path / "scope_changes"
    chg_project = chg_dir / "project"
    chg_project.mkdir(parents=True)
    chg_other = chg_dir / "other"
    chg_other.mkdir()
    chg_loop = _make_loop(chg_dir / "agent")
    chg_provider = chg_loop.provider
    chg_provider.generation = GenerationSettings()
    chg_provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
    chg_session = await chg_loop.sessions.state.get("websocket:scope-changes")
    for root, mode in [(chg_project, "restricted"), (chg_project, "full"), (chg_other, "restricted")]:
        await chg_loop.sessions.state.update_metadata(chg_session.key, {"workspace_scope": {
            "project_path": str(root), "access_mode": mode,
        }})
        await chg_loop.process_direct(
            "Check access", channel="websocket", chat_id="scope-changes", session_key=chg_session.key,
        )
    chg_calls = chg_provider.chat_stream_with_retry.await_args_list
    first, second, third = [LLMProvider._sanitize_empty_content(call.kwargs["messages"]) for call in chg_calls]
    assert json.dumps(second[:len(first)]) == json.dumps(first)
    assert "File access: project and tool-specific allowed paths only." in first[-1]["content"]
    assert second[-1]["content"].endswith(
        f"{RUNTIME_CONTEXT_TAG}\n"
        f"Current project (JSON path): {json.dumps(str(chg_project.resolve()), ensure_ascii=False)}\n"
        f"{RUNTIME_CONTEXT_END}"
    )
    assert json.dumps(str(chg_other.resolve())) in third[-1]["content"]
    assert json.dumps(str(chg_project.resolve())) not in third[-1]["content"]
    assert all(call.kwargs["tools"] == chg_calls[0].kwargs["tools"] for call in chg_calls)
    for wire_mode in ("chat", "responses"):
        before, after = [_wire_request(wire_mode, call.kwargs) for call in chg_calls[:2]]
        assert json.dumps(
            after["messages"][:len(before["messages"])], sort_keys=True,
        ) == json.dumps(before["messages"], sort_keys=True), wire_mode
        assert {key: value for key, value in before.items() if key != "messages"} == {
            key: value for key, value in after.items() if key != "messages"
        }, wire_mode
    chg_session = await chg_loop.sessions.state.get(chg_session.key)
    assert [message["content"] for message in chg_session.get_history(
        include_runtime_context=False,
    ) if message["role"] == "user"] == ["Check access"] * 3


@pytest.mark.asyncio
async def test_followup_scope_matching_and_transient_retry_wire_stability(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Follow-up only joins when its channel matches the active tool scope
    for same_scope in (True, False):
        case_dir = tmp_path / f"followup_{same_scope}"
        project = case_dir / "project"
        project.mkdir(parents=True)
        (project / "marker.txt").write_text("active project", encoding="utf-8")
        loop = _make_loop(case_dir / "agent")
        loop.provider.generation = GenerationSettings()
        loop.provider.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(content=None, tool_calls=[
                ToolCallRequest(id="read", name="read_file", arguments={"path": "marker.txt"}),
            ]),
            LLMResponse(content="done"),
        ])
        session = await loop.sessions.state.get("websocket:chat")
        session.metadata["workspace_scope"] = {"project_path": str(project), "access_mode": "restricted"}
        session.add_message("user", "Start")
        await loop.sessions.state.prepare_input(session)
        pending = asyncio.Queue()
        followup = InboundMessage("websocket" if same_scope else "telegram", "user", "chat", "Read marker.txt")
        await pending.put(followup)
        await loop._run_agent_loop(
            TranscriptInput(history=session.get_history(), current_message=None),
            runtime=loop.llm_runtime(), session=session, pending_queue=pending,
            request_context=RequestContext("websocket", "chat", session_key=session.key),
        )
        calls = loop.provider.chat_stream_with_retry.await_args_list
        context = calls[0].kwargs["messages"][-1]["content"]
        if same_scope:
            assert json.dumps(str(project.resolve())) in context
            assert "File access: project and tool-specific allowed paths only." in context
            assert pending.empty()
        else:
            assert context == "Start"
            assert pending.get_nowait() is followup
            assert pending.empty()
        assert any(
            message.get("role") == "tool" and "active project" in message["content"]
            for message in calls[1].kwargs["messages"]
        )

    # Transient retry keeps exact wire request across chat and responses formats
    retry_loop = _make_loop(tmp_path / "retry")
    provider = OpenAICompatProvider(api_key="test-key")
    recorded_calls: list[dict] = []

    async def respond(**kwargs):
        recorded_calls.append(kwargs)
        if len(recorded_calls) == 1:
            return LLMResponse(
                content="Temporarily unavailable", finish_reason="error",
                error_status_code=503, error_should_retry=True,
            )
        return LLMResponse(content="done")

    with monkeypatch.context() as mp:
        mp.setattr(provider, "chat_stream_with_context", respond)
        mp.setattr(provider, "_sleep_with_heartbeat", AsyncMock())
        retry_loop.provider.chat_stream_with_retry = provider.chat_stream_with_retry
        retry_loop.provider.generation = GenerationSettings()
        result = await retry_loop.process_direct("Check access", session_key="cli:retry")
        provider._sleep_with_heartbeat.assert_awaited_once()

    assert result.content == "done"
    assert len(recorded_calls) == 2
    for wire_mode in ("chat", "responses"):
        wire_0 = _wire_request(wire_mode, recorded_calls[0])
        wire_1 = _wire_request(wire_mode, recorded_calls[1])
        assert json.dumps(wire_0) == json.dumps(wire_1), wire_mode
        assert json.dumps(wire_0).count("Current project (JSON path):") == 1, wire_mode


@pytest.mark.asyncio
async def test_workspace_context_compaction_reuses_serialized_prefix(tmp_path: Path) -> None:
    for trigger in ("idle", "new", "pressure"):
        case_dir = tmp_path / f"compact_{trigger}"
        loop = _make_loop(case_dir)
        provider = loop.provider
        provider.generation = GenerationSettings(max_tokens=100)
        provider.estimate_prompt_tokens.return_value = (100, "test")
        provider.can_resume_conversation_state.return_value = False
        provider.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(content=None, tool_calls=[ToolCallRequest(
                id="inspect", name="learn_about_runtime", arguments={"key": "workspace_sandbox"},
            )]),
            LLMResponse(content="done"),
            LLMResponse(content="Access checked."),
            LLMResponse(content="done"),
        ])
        loop.schedule_background = lambda coro: coro.close()
        await loop.process_direct("Check access", session_key="cli:context")
        first = provider.chat_stream_with_retry.await_args.kwargs
        session = loop.sessions.get_or_create("cli:context")
        if trigger == "idle":
            await loop.consolidator.compact_idle_session(session.key, runtime=loop.llm_runtime())
        elif trigger == "new":
            await loop.consolidator.archive_session(
                session, archive_end=len(session.messages), runtime=loop.llm_runtime(),
            )
        else:
            loop.set_runtime_context_window(1_624)
            loop.consolidator._SAFETY_BUFFER = 0

            def estimate(messages, _tools, _model):
                if "SNIP" in str(messages[-1].get("content")):
                    return 300, "test"
                if any(message.get("role") == "tool" for message in messages):
                    return 600, "test"
                return 100, "test"

            provider.estimate_prompt_tokens.side_effect = estimate
            await loop.process_direct("Check again", session_key=session.key)

        compact = provider.chat_stream_with_retry.await_args_list[2].kwargs
        first_wire = LLMProvider._sanitize_empty_content(first["messages"])
        compact_wire = LLMProvider._sanitize_empty_content(compact["messages"])
        assert len(compact_wire) > len(first_wire), trigger
        assert compact_wire[:len(first_wire)] == first_wire, trigger
        assert compact["tools"] == first["tools"], trigger
        for wire_mode in ("chat", "responses"):
            before, after = _wire_request(wire_mode, first), _wire_request(wire_mode, compact)
            assert json.dumps(
                after["messages"][:len(before["messages"])], sort_keys=True,
            ) == json.dumps(before["messages"], sort_keys=True), (trigger, wire_mode)
            assert after["tools"] == before["tools"], (trigger, wire_mode)
            assert after.get("instructions") == before.get("instructions"), (trigger, wire_mode)
        if trigger != "pressure":
            await loop.process_direct("Check again", session_key=session.key)
        current = provider.chat_stream_with_retry.await_args.kwargs["messages"][-1]["content"]
        assert current.count("Current project (JSON path):") == 1, trigger


async def test_subagent_validation_scoping_and_detached_results(tmp_path: Path, runtime: LLMRuntime) -> None:
    # Missing/blank action inputs are rejected without spawning
    loop_val = _make_loop(tmp_path / "validation")
    for params in [
        {"action": "create"},
        {"action": "create", "task": "  "},
        {"action": "send", "message": "update"},
        {"action": "cancel"},
    ]:
        with request_context(RequestContext("test", "route", session_key="owner", runtime=runtime)):
            result = await loop_val.tools.execute("subagent", params)
        assert result.startswith("Error:"), params
        assert loop_val.subagents.get_running_count() == 0, params

    # Only the subagent tool exposes private task status, scoped to its owner.
    for single_task in (False, True):
        loop_sc = _make_loop(tmp_path / f"scoped_{single_task}")
        manager = loop_sc.subagents
        for _ in range(manager.max_concurrent_subagents):
            await manager._run_slots.acquire()
        await manager.spawn("ALPHA_PRIVATE_TASK", label="ALPHA_LABEL", session_key="owner:a", runtime=runtime)
        await manager.spawn("BETA_PRIVATE_TASK", label="BETA_LABEL", session_key="owner:b", runtime=runtime)
        try:
            for owner, visible, hidden in [("owner:a", "ALPHA", "BETA"), ("owner:b", "BETA", "ALPHA")]:
                with request_context(RequestContext("test", "same-chat", session_key=owner)):
                    params = {"action": "check"}
                    if single_task:
                        params["task_id"] = next(iter(manager.statuses_for_session(owner)))
                    result = await loop_sc.tools.execute("subagent", params)
                    assert visible + "_LABEL" in result
                    assert visible + "_PRIVATE_TASK" in result
                    assert hidden not in result
                    assert "queued" in result
                    overview = await loop_sc.tools.execute("learn_about_runtime", {})
                    assert "ALPHA" not in overview and "BETA" not in overview
                    assert (await loop_sc.tools.execute("learn_about_runtime", {"key": "subagents"})).is_error
        finally:
            await manager.close()

    # Foreign task check indistinguishable from unknown task; missing/empty session cannot enumerate
    loop_iso = _make_loop(tmp_path / "isolation")
    iso_mgr = loop_iso.subagents
    await iso_mgr.spawn("PRIVATE_TASK", session_key="owner:a", runtime=runtime)
    try:
        task_id = next(iter(iso_mgr.statuses_for_session("owner:a")))
        with request_context(RequestContext("test", "same-chat", session_key="owner:b")):
            foreign = await loop_iso.tools.execute("subagent", {"action": "check", "task_id": task_id})
            unknown = await loop_iso.tools.execute("subagent", {"action": "check", "task_id": "unknown"})
            assert foreign == unknown
            assert foreign.startswith("Error: task unavailable")

        assert "unavailable" in await loop_iso.tools.execute("subagent", {"action": "check"})
        for session_key in (None, ""):
            with request_context(RequestContext("test", "same-chat", session_key=session_key)):
                assert "unavailable" in await loop_iso.tools.execute("subagent", {"action": "check"})
                assert "unavailable" in await loop_iso.tools.execute("subagent", {
                    "action": "check", "task_id": task_id,
                })
    finally:
        await iso_mgr.close()

    # Retained results and receipts are session-scoped and detached from snapshot mutation
    loop_ret = _make_loop(tmp_path / "retained")
    ret_mgr = loop_ret.subagents
    entered, release = asyncio.Event(), asyncio.Event()

    async def run(spec):
        entered.set()
        await release.wait()
        return AgentRunResult(messages=[], final_content="PRIVATE_RESULT")

    ret_mgr.runner.run = run
    owner_ctx = RequestContext("test", "route", session_key="owner:a", runtime=runtime)
    try:
        with request_context(owner_ctx):
            await loop_ret.tools.execute("subagent", {"action": "create", "task": "private"})
            await entered.wait()
            task_id = next(iter(ret_mgr.statuses_for_session("owner:a")))
            sent = json.loads(await loop_ret.tools.execute("subagent", {
                "action": "send", "task_id": task_id, "message": "pending",
            }))
            release.set()
            await asyncio.gather(*ret_mgr._running_tasks.values())
            params = {"action": "check", "task_id": task_id}
            result = json.loads(await loop_ret.tools.execute("subagent", params))
            assert result["state"] == "done"
            assert result["result"] == "PRIVATE_RESULT"
            assert result["receipts"] == {sent["message_id"]: "undelivered"}
            snapshot = ret_mgr.check(task_id, "owner:a")
            snapshot.receipts.clear()
            snapshot.result = "tampered"
            assert json.loads(await loop_ret.tools.execute("subagent", params)) == result
            listed = json.loads(await loop_ret.tools.execute("subagent", {"action": "check"}))
            assert listed == {"tasks": [result]}
            with request_context(RequestContext("test", "route", session_key="owner:b")):
                assert "unavailable" in await loop_ret.tools.execute("subagent", params)
                assert json.loads(await loop_ret.tools.execute("subagent", {"action": "check"})) == {"tasks": []}
    finally:
        release.set()
        await ret_mgr.close()
