import asyncio
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.tools.cli_apps import CliAppsTool
from nanobot.agent.tools.cli_apps_config import CliAppsToolConfig
from nanobot.agent.tools.file_state import bind_file_states, reset_file_states
from nanobot.agent.tools.filesystem import FileToolsConfig
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import ToolsConfig
from nanobot.context_sources import (
    PromptSource,
    capture_sources,
    record_source,
    system_source_scope,
)
from nanobot.llm_usage.context import llm_usage_source
from nanobot.providers.base import GenerationSettings, LLMProvider, LLMResponse, ToolCallRequest
from nanobot.security.workspace_access import (
    bind_workspace_scope,
    build_workspace_scope,
    reset_workspace_scope,
)
from nanobot.session.manager import SessionPolicy
from nanobot.utils.llm_runtime import LLMRuntime


def _provider() -> MagicMock:
    provider = MagicMock(spec=LLMProvider)
    provider.provider_name = "test"
    provider.get_default_model.return_value = "test"
    provider.generation = GenerationSettings()
    return provider


def _runtime(provider: LLMProvider) -> LLMRuntime:
    provider.generation = GenerationSettings()
    return LLMRuntime.capture(provider, "test", context_window_tokens=128_000)


@pytest.mark.asyncio
async def test_subagent_tool_building_isolation_and_config_toggles(tmp_path, monkeypatch):
    # AgentLoop subagent tool scope registers file tools and excludes parent-only orchestration tools.
    default_dir = tmp_path / "default"
    default_dir.mkdir()
    loop_default = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=default_dir, model="test")
    try:
        tools = loop_default._subagent_tools()
        assert tools.has("read_file")
        assert tools.has("write_file")
        for excluded in ("message", "spawn", "subagent", "send_session_message", "read_session", "learn_about_runtime"):
            assert not tools.has(excluded), excluded
    finally:
        await loop_default.aclose()

    # Separate sessions isolate file-read state.
    iso_dir = tmp_path / "iso"
    iso_dir.mkdir()
    (iso_dir / "note.txt").write_text("hello\n", encoding="utf-8")
    loop_iso = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=iso_dir, model="test")
    try:
        read_tool = loop_iso._subagent_tools().get("read_file")
        t1 = bind_file_states(loop_iso._file_state_store.for_session("subagent:one"))
        try:
            assert (await read_tool.execute(path="note.txt")).startswith("1| hello")
        finally:
            reset_file_states(t1)
        t2 = bind_file_states(loop_iso._file_state_store.for_session("subagent:two"))
        try:
            second_result = await read_tool.execute(path="note.txt")
            assert second_result.startswith("1| hello")
            assert "File unchanged" not in second_result
        finally:
            reset_file_states(t2)
    finally:
        await loop_iso.aclose()

    # File tool toggle disables all file tools.
    loop_no_files = make_agent_loop(
        bus=MessageBus(), provider=_provider(), workspace=tmp_path, model="test",
        tools_config=ToolsConfig(file=FileToolsConfig(enable=False)),
    )
    try:
        file_tools = {"apply_patch", "find_files", "grep", "list_dir", "read_file", "write_file"}
        assert file_tools.isdisjoint(loop_no_files._subagent_tools().tool_names)
    finally:
        await loop_no_files.aclose()

    # CLI app runtime settings are inherited.
    loop_cli = make_agent_loop(
        bus=MessageBus(), provider=_provider(), workspace=tmp_path, model="test",
        tools_config=ToolsConfig(cli_apps=CliAppsToolConfig(run_timeout=17)),
    )
    try:
        cli_tool = loop_cli._subagent_tools().get("run_cli_app")
        assert isinstance(cli_tool, CliAppsTool)
        assert cli_tool.runtime.run_timeout == 17
    finally:
        await loop_cli.aclose()

    # Disabled cli_apps removes run_cli_app from model tool definitions (scoped & unscoped).
    for project_scoped in (False, True):
        case_dir = tmp_path / f"cli_disabled_{project_scoped}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.apps.cli.service.get_runtime_subdir", lambda name, _d=case_dir: _d / name)
            provider = _provider()
            provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
            loop = make_agent_loop(
                bus=MessageBus(), provider=provider, workspace=case_dir, model="test",
                tools_config=ToolsConfig(cli_apps=CliAppsToolConfig(enable=False)),
            )
            try:
                scope = build_workspace_scope(case_dir, "restricted") if project_scoped else None
                result = await loop.subagents.run_inline(
                    task="inspect the workspace",
                    session_key="test:direct",
                    runtime=_runtime(provider),
                    workspace_scope=scope,
                )
                assert result == "done"
                definitions = provider.chat_stream_with_retry.await_args.kwargs["tools"]
                tool_names = {definition["function"]["name"] for definition in definitions}
                assert "read_file" in tool_names
                assert "run_cli_app" not in tool_names
            finally:
                await loop.aclose()


@pytest.mark.asyncio
async def test_subagent_prompt_paths_for_project_and_agent_workspace(tmp_path):
    # Selected project keeps agent paths alongside project skill root.
    agent_workspace = tmp_path / "project_case" / "agent"
    project = tmp_path / "project_case" / "project"
    global_skill = agent_workspace / "skills" / "global-custom" / "SKILL.md"
    project_skill = project / ".agents" / "skills" / "project-custom" / "SKILL.md"
    global_skill.parent.mkdir(parents=True)
    project_skill.parent.mkdir(parents=True)
    global_skill.write_text("---\ndescription: global skill\n---\nGlobal", encoding="utf-8")
    project_skill.write_text("---\nname: project-custom\ndescription: project skill\n---\nProject", encoding="utf-8")
    loop = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=agent_workspace, model="test")
    try:
        prompt = loop.context.build_system_prompt(workspace=project, has_cron=False)
        assert "project-custom/SKILL.md" in prompt
        assert "global-custom" in prompt
        assert f"Nanobot's agent workspace is at: {agent_workspace.resolve()}" in prompt
        assert "memory/wiki/index.md" in prompt
    finally:
        await loop.aclose()

    # Default agent workspace uses relative skill paths without duplicating agent workspace path.
    rel_dir = tmp_path / "relative_case"
    skill = rel_dir / "skills" / "custom" / "SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\ndescription: custom skill\n---\nCustom", encoding="utf-8")
    rel_loop = make_agent_loop(bus=MessageBus(), provider=_provider(), workspace=rel_dir, model="test")
    try:
        rel_prompt = rel_loop.context.build_system_prompt(has_cron=False)
        assert "Nanobot's agent workspace is at:" not in rel_prompt
        assert "memory/wiki/index.md" in rel_prompt
        assert "### Workspace skills (`skills`)" in rel_prompt
    finally:
        await rel_loop.aclose()


@pytest.mark.asyncio
async def test_subagent_project_scope_restrictions_and_spawn_inheritance(tmp_path):
    # Direct inline run preserves parent disabled tools and restricted project scope.
    inline_dir = tmp_path / "inline"
    project = inline_dir / "project"
    project.mkdir(parents=True)
    (project / "project-note.txt").touch()
    private = inline_dir / "private"
    private.mkdir()
    (private / "private-note.txt").touch()
    provider = _provider()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[
            ToolCallRequest(id="inside", name="list_dir", arguments={"path": "."}),
            ToolCallRequest(id="outside", name="list_dir", arguments={"path": str(private)}),
            ToolCallRequest(id="denied", name="read_file", arguments={"path": "project-note.txt"}),
        ]),
        LLMResponse(content="done"),
    ])
    loop = make_agent_loop(bus=MessageBus(), provider=provider, workspace=inline_dir, model="test")
    try:
        await loop.subagents.run_inline(
            task="Inspect the project", session_key="test:restricted",
            runtime=_runtime(provider), workspace_scope=build_workspace_scope(project, "restricted"),
            session_policy=SessionPolicy(disabled_tools=frozenset({"read_file", "web_fetch"})),
        )
        initial, final = provider.chat_stream_with_retry.await_args_list
        names = {t["function"]["name"] for t in initial.kwargs["tools"]}
        assert {"list_dir", "apply_patch"} <= names
        assert {"tool_search", "call_tool", "read_file", "web_fetch", "read_session", "subagent"}.isdisjoint(names)
        assert initial.kwargs["tools"] == final.kwargs["tools"]
        replies = {m["tool_call_id"]: m["content"] for m in final.kwargs["messages"] if m["role"] == "tool"}
        assert "not found" in replies["denied"]
        assert "project-note.txt" in replies["inside"]
        assert replies["outside"].startswith("Error") and "private-note.txt" not in replies["outside"]
    finally:
        await loop.aclose()

    # Spawned subagent keeps project runtime scope with agent-owned skills accessible & private denied.
    spawn_dir = tmp_path / "spawn_scope"
    agent_workspace = spawn_dir / "agent"
    spawn_project = spawn_dir / "project"
    agent_workspace.mkdir(parents=True)
    spawn_project.mkdir()
    spawn_provider = _provider()
    spawn_loop = make_agent_loop(bus=MessageBus(), provider=spawn_provider, workspace=agent_workspace, model="test")
    spawn_loop.runner.run = AsyncMock(
        return_value=AgentRunResult(final_content="ok", messages=[], stop_reason="completed")
    )
    spawn_loop.subagents._announce_result = AsyncMock()
    try:
        await spawn_loop.subagents.spawn(
            task="task",
            label="label",
            origin_channel="websocket",
            origin_chat_id="direct",
            runtime=_runtime(spawn_provider),
            workspace_scope=build_workspace_scope(spawn_project, "restricted"),
        )
        await asyncio.gather(*spawn_loop.subagents._running_tasks.values(), return_exceptions=True)

        spec = spawn_loop.runner.run.call_args.args[0]
        assert spec.workspace == spawn_project
        (spawn_project / "project.txt").write_text("project document", encoding="utf-8")
        (agent_workspace / "skills").mkdir()
        (agent_workspace / "skills" / "reference.txt").write_text("agent skill", encoding="utf-8")
        agent_private = agent_workspace / "private.txt"
        agent_private.write_text("agent private data", encoding="utf-8")
        token = bind_workspace_scope(build_workspace_scope(spawn_project, "restricted"))
        try:
            assert "project document" in await spec.tools.execute("read_file", {"path": "project.txt"})
            assert "agent skill" in await spec.tools.execute(
                "read_file", {"path": str(agent_workspace / "skills" / "reference.txt")},
            )
            denied = await spec.tools.execute("read_file", {"path": str(agent_private)})
            assert denied.is_error
            assert "agent private data" not in denied
        finally:
            reset_workspace_scope(token)
    finally:
        await spawn_loop.aclose()

    # Spawned subagent inherits llm_usage_source context.
    usage_dir = tmp_path / "usage_source"
    usage_dir.mkdir()
    usage_provider = _provider()
    usage_loop = make_agent_loop(bus=MessageBus(), provider=usage_provider, workspace=usage_dir, model="test")
    usage_loop.runner.run = AsyncMock(
        return_value=AgentRunResult(final_content="ok", messages=[], stop_reason="completed")
    )
    usage_loop.subagents._announce_result = AsyncMock()
    try:
        with llm_usage_source("cron"):
            await usage_loop.subagents.spawn(
                "automation task",
                session_key="websocket:bound-automation",
                runtime=_runtime(usage_provider),
            )
        await asyncio.gather(*list(usage_loop.subagents._running_tasks.values()))
        assert usage_loop.runner.run.call_args.args[0].llm_usage_source == "cron"
    finally:
        await usage_loop.aclose()


@pytest.mark.asyncio
async def test_subagent_error_recovery_and_pressure_transient_summary(tmp_path):
    # Recovers from a tool error in the same run.
    rec_dir = tmp_path / "recover"
    rec_dir.mkdir()
    rec_provider = _provider()
    rec_provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="reading",
            tool_calls=[ToolCallRequest(id="call_1", name="read_file", arguments={"path": "missing.txt"})],
        ),
        LLMResponse(content="recovered without restarting", tool_calls=[]),
    ])
    rec_loop = make_agent_loop(bus=MessageBus(), provider=rec_provider, workspace=rec_dir, model="test")
    try:
        result = await rec_loop.subagents.run_inline(
            task="recover after a missing file",
            session_key="test:direct",
            runtime=_runtime(rec_provider),
        )
        assert result == "recovered without restarting"
        assert rec_provider.chat_stream_with_retry.await_count == 2
    finally:
        await rec_loop.aclose()

    # Context pressure uses a transient (non-persisted) summary without polluting parent sources.
    press_dir = tmp_path / "pressure"
    press_dir.mkdir()
    provider = _provider()
    provider.can_resume_conversation_state.return_value = False
    provider.generation = GenerationSettings(max_tokens=100)

    def estimate(messages, _tools, _model):
        if sum(message.get("role") == "tool" for message in messages) >= 2:
            return 600, "test-counter"
        return 100, "test-counter"

    provider.estimate_prompt_tokens = MagicMock(side_effect=estimate)
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="checking",
            tool_calls=[ToolCallRequest(id="call-1", name="list_dir", arguments={"path": "."})],
        ),
        LLMResponse(
            content="checking again",
            tool_calls=[ToolCallRequest(id="call-2", name="list_dir", arguments={"path": "."})],
        ),
        LLMResponse(content="done", tool_calls=[]),
    ])
    press_loop = make_agent_loop(bus=MessageBus(), provider=provider, workspace=press_dir, model="test")
    press_loop.consolidator.summarize_transcript = AsyncMock(return_value="Subagent checkpoint.")
    press_loop.consolidator.summarize_provider_compaction = AsyncMock(return_value=None)
    runtime = LLMRuntime.capture(provider, "test", context_window_tokens=1_624)
    try:
        with capture_sources() as parent_sources:
            with system_source_scope():
                record_source(press_dir / "SOUL.md", "parent prompt")
            press_result = await press_loop.subagents.run_inline(
                task="inspect the workspace",
                session_key="test:direct",
                runtime=runtime,
            )
            captured = parent_sources.drain()
            assert captured.sources == ()
            assert captured.system_sources == (PromptSource(press_dir / "SOUL.md", "parent prompt"),)

        assert press_result == "done"
        press_loop.consolidator.summarize_transcript.assert_awaited_once()
        assert press_loop.consolidator.summarize_transcript.await_args.kwargs["persist"] is False
        model_request = provider.chat_stream_with_retry.await_args_list[2].kwargs["messages"]
        assert "Subagent checkpoint." in model_request[0]["content"]
        assert sum(message.get("role") == "tool" for message in model_request) == 1
    finally:
        await press_loop.aclose()
