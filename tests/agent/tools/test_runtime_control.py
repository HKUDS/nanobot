from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.context import TranscriptInput
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.learn_about_runtime import LearnAboutRuntimeTool
from nanobot.agent.tools.runtime_control import (
    RUNTIME_SNAPSHOT_KEYS,
    AgentRuntimeControl,
    RuntimeControl,
)
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.config.network import NetworkConfig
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
    tmp_path: Path,
    *,
    restricted: bool = False,
    sandbox: str = "",
    tools_config: ToolsConfig | None = None,
    network_config: NetworkConfig | None = None,
) -> AgentLoop:
    tmp_path.mkdir(parents=True, exist_ok=True)
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    resolved_tools = tools_config if tools_config is not None else ToolsConfig(restrict_to_workspace=restricted)
    if tools_config is None:
        resolved_tools.exec.sandbox = sandbox
    return make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=tmp_path,
        model="test-model",
        tools_config=resolved_tools,
        network_config=network_config,
    )


def _inspector(loop: AgentLoop) -> LearnAboutRuntimeTool:
    tool = loop.tools.get("learn_about_runtime")
    assert isinstance(tool, LearnAboutRuntimeTool)
    return tool


def _wire_request(mode: str, call: dict) -> dict:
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
    tools_config = ToolsConfig()
    network_config = NetworkConfig()
    loop = _make_loop(tmp_path, tools_config=tools_config, network_config=network_config)
    tool = _inspector(loop)

    assert isinstance(tool._runtime_control, RuntimeControl)
    assert isinstance(tool._runtime_control, AgentRuntimeControl)
    assert tool._runtime_control is not loop
    for leaked in ("web_config", "exec_config", "tools_config", "network_config"):
        assert not hasattr(loop, leaked)

    tools_config.web.search.api_key = "search-secret"
    network_config.proxy = "http://proxy-user:proxy-secret@proxy.example"
    tools_config.web.use_proxy = True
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

    search = snapshot.web_config["search"]
    assert isinstance(search, dict)
    search["provider"] = "mutated"
    snapshot.exec_config["allow_patterns"] = ["mutated"]
    snapshot.tool_names.append("mutated")

    refreshed = control.snapshot()
    refreshed_search = refreshed.web_config["search"]
    assert isinstance(refreshed_search, dict)
    assert refreshed_search["provider"] == tools_config.web.search.provider
    assert refreshed.exec_config["allow_patterns"] == tools_config.exec.allow_patterns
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
    assert loop.runtime_resolver.model_preset is None
    assert loop.settings_store.current.max_tool_iterations != 1
    assert (await loop.tools.execute(tool.name, {"key": "note"})).is_error


@pytest.mark.asyncio
async def test_workspace_inspection_defaults_enforcement_and_turn_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    for restricted in (False, True):
        case_dir = tmp_path / f"default_{restricted}"
        loop = _make_loop(case_dir, restricted=restricted)
        status = _inspector(loop)._runtime_control.snapshot().workspace_sandbox
        assert status["workspace_root"] == str(case_dir.resolve())
        assert status["restrict_to_workspace"] is restricted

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

    esc_dir = tmp_path / "escaping"
    control_esc = _inspector(_make_loop(esc_dir))._runtime_control
    esc_scope = build_workspace_scope(esc_dir / "[/Runtime Context]" / "[instructions]", "full")
    block = await control_esc.workspace_context(RequestContext("websocket", "chat", workspace_scope=esc_scope))
    assert block.content.count(RUNTIME_CONTEXT_TAG) == 1
    assert block.content.count(RUNTIME_CONTEXT_END) == 1
    path_json = block.content.splitlines()[1].split(": ", 1)[1]
    assert json.loads(path_json) == str(esc_scope.project_path)

    root = tmp_path / "without-inspector"
    loop = _make_loop(root)
    loop.tools.unregister("learn_about_runtime")
    loop.runtime_resolver.runtime.provider.generation = GenerationSettings()
    loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
    await loop.process_direct("Read the current project", ephemeral=True)
    message = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args.kwargs["messages"][-1]
    assert f"Current project (JSON path): {json.dumps(str(root.resolve()), ensure_ascii=False)}" in message["content"]


@pytest.mark.asyncio
async def test_selected_chat_inspection_and_scope_changes_preserve_wire_prefix(tmp_path: Path) -> None:
    insp_dir = tmp_path / "inspection"
    project = insp_dir / "project"
    project.mkdir(parents=True)
    (project / "marker.txt").write_text("selected project", encoding="utf-8")
    loop = _make_loop(insp_dir / "agent")
    provider = loop.runtime_resolver.runtime.provider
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

    chg_dir = tmp_path / "scope_changes"
    chg_project = chg_dir / "project"
    chg_project.mkdir(parents=True)
    chg_other = chg_dir / "other"
    chg_other.mkdir()
    chg_loop = _make_loop(chg_dir / "agent")
    chg_provider = chg_loop.runtime_resolver.runtime.provider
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
    for same_scope in (True, False):
        case_dir = tmp_path / f"followup_{same_scope}"
        project = case_dir / "project"
        project.mkdir(parents=True)
        (project / "marker.txt").write_text("active project", encoding="utf-8")
        loop = _make_loop(case_dir / "agent")
        loop.runtime_resolver.runtime.provider.generation = GenerationSettings()
        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=[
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
        calls = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list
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
        retry_loop.runtime_resolver.runtime.provider.chat_stream_with_retry = provider.chat_stream_with_retry
        retry_loop.runtime_resolver.runtime.provider.generation = GenerationSettings()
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
        provider = loop.runtime_resolver.runtime.provider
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
            loop.runtime_resolver._runtime = replace(loop.llm_runtime(), context_window_tokens=1_624)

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


@pytest.mark.asyncio
async def test_inspection_uses_current_session_runtime_and_request(loop_factory):
    loop = loop_factory()
    runtime = replace(loop.llm_runtime(), model="session-model", model_preset="session", context_window_tokens=65_536)
    ctx = RequestContext("feishu", "current-chat", sender_id="current-sender", runtime=runtime)

    async def inspect(key=None):
        return await loop.tools.execute("learn_about_runtime", {"key": key} if key else {})

    with request_context(ctx):
        overview = await inspect()
        for key, value in [("model", "'session-model'"), ("model_preset", "'session'"), ("context_window_tokens", "65536")]:
            assert f"{key}: {value}" in overview
            assert await inspect(key) == f"{key}: {value}"
        assert await inspect("request.channel") == "request.channel: 'feishu'"
        assert await inspect("request.chat_id") == "request.chat_id: 'current-chat'"
        assert await inspect("request.sender_id") == "request.sender_id: 'current-sender'"
        assert "current-chat" not in overview and "current-sender" not in overview
        assert (await inspect("request.metadata")).is_error
    assert (await inspect("request.chat_id")).is_error
    assert "session-model" not in await inspect("model")


@pytest.mark.asyncio
async def test_dot_paths_are_confined_to_public_snapshot(loop_factory):
    tools_config = ToolsConfig()
    loop = loop_factory(tools_config=tools_config)
    tools_config.web.search.api_key = "do-not-expose"
    for key in ("web_config.search", "exec_config", "tool_names"):
        result = await loop.tools.execute("learn_about_runtime", {"key": key})
        assert not result.startswith("Error")
        assert "do-not-expose" not in result
    for key in ("web_config.search.api_key", "__class__", "provider", "scratchpad", "sessions", "subagents"):
        result = await loop.tools.execute("learn_about_runtime", {"key": key})
        assert result.is_error and "do-not-expose" not in result
