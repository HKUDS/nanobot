import asyncio
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.agent.memory import Consolidator
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.subagent import SubagentManager
from nanobot.agent.tools.cli_apps import CliAppsTool
from nanobot.agent.tools.cli_apps_config import CliAppsToolConfig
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


def _runtime(provider: LLMProvider) -> LLMRuntime:
    provider.generation = GenerationSettings()
    return LLMRuntime.capture(provider, "test", context_window_tokens=128_000)


@pytest.mark.asyncio
async def test_subagent_tool_building_isolation_and_config_toggles(tmp_path, monkeypatch):
    # Tool loader registers file tools and excludes parent-only orchestration tools.
    sm_default = SubagentManager(
        workspace=Path("/tmp"),
        bus=MessageBus(),
        max_tool_result_chars=16_000,
        consolidator=MagicMock(spec=Consolidator),
    )
    tools = sm_default._build_tools()
    assert tools.has("read_file")
    assert tools.has("write_file")
    for excluded in ("message", "spawn", "subagent", "send_session_message", "read_session", "my"):
        assert not tools.has(excluded), excluded

    # Each _build_tools() call isolates file-read state.
    iso_dir = tmp_path / "iso"
    iso_dir.mkdir()
    (iso_dir / "note.txt").write_text("hello\n", encoding="utf-8")
    sm_iso = SubagentManager(
        workspace=iso_dir,
        bus=MessageBus(),
        max_tool_result_chars=16_000,
        consolidator=MagicMock(spec=Consolidator),
    )
    first_read = sm_iso._build_tools().get("read_file")
    second_read = sm_iso._build_tools().get("read_file")
    assert first_read is not second_read
    assert (await first_read.execute(path="note.txt")).startswith("1| hello")
    second_result = await second_read.execute(path="note.txt")
    assert second_result.startswith("1| hello")
    assert "File unchanged" not in second_result

    # File tool toggle disables all file tools.
    sm_no_files = SubagentManager(
        workspace=tmp_path,
        bus=MessageBus(),
        max_tool_result_chars=16_000,
        consolidator=MagicMock(spec=Consolidator),
        tools_config=ToolsConfig(file=FileToolsConfig(enable=False)),
    )
    file_tools = {"apply_patch", "find_files", "grep", "list_dir", "read_file", "write_file"}
    assert file_tools.isdisjoint(sm_no_files._build_tools().tool_names)

    # CLI app runtime settings are inherited.
    sm_cli = SubagentManager(
        workspace=tmp_path,
        bus=MessageBus(),
        max_tool_result_chars=16_000,
        consolidator=MagicMock(spec=Consolidator),
        tools_config=ToolsConfig(cli_apps=CliAppsToolConfig(run_timeout=17)),
    )
    cli_tool = sm_cli._build_tools().get("run_cli_app")
    assert isinstance(cli_tool, CliAppsTool)
    assert cli_tool.runtime.run_timeout == 17

    # Disabled cli_apps removes run_cli_app from model tool definitions (scoped & unscoped).
    for project_scoped in (False, True):
        case_dir = tmp_path / f"cli_disabled_{project_scoped}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.apps.cli.service.get_runtime_subdir", lambda name, _d=case_dir: _d / name)
            provider = MagicMock(spec=LLMProvider)
            provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
            manager = SubagentManager(
                workspace=case_dir,
                bus=MessageBus(),
                max_tool_result_chars=16_000,
                consolidator=MagicMock(spec=Consolidator),
                tools_config=ToolsConfig(cli_apps=CliAppsToolConfig(enable=False)),
            )
            scope = build_workspace_scope(case_dir, "restricted") if project_scoped else None
            result = await manager.run_inline(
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



def test_subagent_prompt_omits_manual_only_skills(tmp_path: Path) -> None:
    bus = MessageBus()
    skill_dir = tmp_path / "skills" / "deploy"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\n"
        "name: deploy\n"
        "description: Deploy the current project.\n"
        "disable-model-invocation: true\n"
        "---\n\n"
        "# Deploy\n\nRun the private deployment workflow.\n",
        encoding="utf-8",
    )

    mgr = SubagentManager(
        consolidator=MagicMock(spec=Consolidator),
        workspace=tmp_path,
        bus=bus,
        max_tool_result_chars=4096,
    )

    prompt = mgr._build_subagent_prompt()

    assert "Deploy the current project." not in prompt
    assert "private deployment workflow" not in prompt


def test_subagent_prompt_paths_for_project_and_agent_workspace(tmp_path):
    # Selected project keeps agent paths alongside project skill root.
    agent_workspace = tmp_path / "project_case" / "agent"
    project = tmp_path / "project_case" / "project"
    global_skill = agent_workspace / "skills" / "global-custom" / "SKILL.md"
    project_skill = project / ".agents" / "skills" / "project-custom" / "SKILL.md"
    global_skill.parent.mkdir(parents=True)
    project_skill.parent.mkdir(parents=True)
    global_skill.write_text("---\ndescription: global skill\n---\nGlobal", encoding="utf-8")
    project_skill.write_text("---\nname: project-custom\ndescription: project skill\n---\nProject", encoding="utf-8")
    manager = SubagentManager(
        workspace=agent_workspace,
        bus=MessageBus(),
        max_tool_result_chars=16_000,
        consolidator=MagicMock(spec=Consolidator),
    )

    prompt = manager._build_subagent_prompt(workspace=project)
    assert "one root and relative SKILL.md paths" in prompt
    assert "Join them when using `read_file`" in prompt
    assert f"### Project skills (`{project_skill.parent.parent.resolve()}`)" in prompt
    assert f"Nanobot's agent workspace: {agent_workspace.resolve()}" in prompt
    assert f"History log: {agent_workspace.resolve() / 'memory' / 'history.jsonl'}" in prompt
    assert f"Memory wiki: {agent_workspace.resolve()}/memory/wiki/" in prompt
    assert "Update durable memory only if the main agent assigns that work" in prompt
    assert "global-custom" in prompt
    assert "project-custom/SKILL.md" in prompt

    # Default agent workspace uses relative paths without leaking absolute root.
    rel_dir = tmp_path / "relative_case"
    skill = rel_dir / "skills" / "custom" / "SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\ndescription: custom skill\n---\nCustom", encoding="utf-8")
    rel_manager = SubagentManager(
        workspace=rel_dir,
        bus=MessageBus(),
        max_tool_result_chars=16_000,
        consolidator=MagicMock(spec=Consolidator),
    )

    rel_prompt = rel_manager._build_subagent_prompt()
    assert str(rel_dir.resolve()) not in rel_prompt
    assert "History log: memory/history.jsonl" in rel_prompt
    assert "Memory wiki: memory/wiki/" in rel_prompt
    assert "### Workspace skills (`skills`)" in rel_prompt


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
    provider = MagicMock(spec=LLMProvider)
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[
            ToolCallRequest(id="inside", name="list_dir", arguments={"path": "."}),
            ToolCallRequest(id="outside", name="list_dir", arguments={"path": str(private)}),
            ToolCallRequest(id="denied", name="read_file", arguments={"path": "project-note.txt"}),
        ]),
        LLMResponse(content="done"),
    ])
    manager = SubagentManager(
        workspace=inline_dir, bus=MessageBus(), max_tool_result_chars=16_000,
        consolidator=MagicMock(spec=Consolidator),
    )
    await manager.run_inline(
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

    # Spawned subagent keeps project runtime scope with agent-owned skills accessible & private denied.
    spawn_dir = tmp_path / "spawn_scope"
    agent_workspace = spawn_dir / "agent"
    spawn_project = spawn_dir / "project"
    agent_workspace.mkdir(parents=True)
    spawn_project.mkdir()
    spawn_provider = MagicMock(spec=LLMProvider)
    spawn_provider.get_default_model.return_value = "test"
    spawn_mgr = SubagentManager(
        workspace=agent_workspace,
        bus=MessageBus(),
        max_tool_result_chars=16_000,
        consolidator=MagicMock(spec=Consolidator),
    )
    spawn_mgr.runner.run = AsyncMock(
        return_value=AgentRunResult(final_content="ok", messages=[], stop_reason="completed")
    )
    spawn_mgr._announce_result = AsyncMock()
    await spawn_mgr.spawn(
        task="task",
        label="label",
        origin_channel="websocket",
        origin_chat_id="direct",
        runtime=_runtime(spawn_provider),
        workspace_scope=build_workspace_scope(spawn_project, "restricted"),
    )
    await asyncio.gather(*spawn_mgr._running_tasks.values(), return_exceptions=True)

    spec = spawn_mgr.runner.run.call_args.args[0]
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
    assert spawn_mgr.tools_config.restrict_to_workspace is False

    # Spawned subagent inherits llm_usage_source context.
    usage_dir = tmp_path / "usage_source"
    usage_dir.mkdir()
    usage_provider = MagicMock(spec=LLMProvider)
    usage_provider.get_default_model.return_value = "test"
    usage_mgr = SubagentManager(
        workspace=usage_dir,
        bus=MessageBus(),
        max_tool_result_chars=16_000,
        consolidator=MagicMock(spec=Consolidator),
    )
    usage_mgr.runner.run = AsyncMock(
        return_value=AgentRunResult(final_content="ok", messages=[], stop_reason="completed")
    )
    usage_mgr._announce_result = AsyncMock()
    with llm_usage_source("cron"):
        await usage_mgr.spawn(
            "automation task",
            session_key="websocket:bound-automation",
            runtime=_runtime(usage_provider),
        )
    await asyncio.gather(*list(usage_mgr._running_tasks.values()))
    assert usage_mgr.runner.run.call_args.args[0].llm_usage_source == "cron"


@pytest.mark.asyncio
async def test_subagent_error_recovery_and_pressure_transient_summary(tmp_path):
    # Recovers from a tool error in the same run.
    rec_dir = tmp_path / "recover"
    rec_dir.mkdir()
    rec_provider = MagicMock(spec=LLMProvider)
    rec_provider.get_default_model.return_value = "test"
    rec_provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(
            content="reading",
            tool_calls=[ToolCallRequest(id="call_1", name="read_file", arguments={"path": "missing.txt"})],
        ),
        LLMResponse(content="recovered without restarting", tool_calls=[]),
    ])
    sm = SubagentManager(
        workspace=rec_dir,
        bus=MessageBus(),
        max_tool_result_chars=16_000,
        consolidator=MagicMock(),
    )
    result = await sm.run_inline(
        task="recover after a missing file",
        session_key="test:direct",
        runtime=_runtime(rec_provider),
    )
    assert result == "recovered without restarting"
    assert rec_provider.chat_stream_with_retry.await_count == 2

    # Context pressure uses a transient (non-persisted) summary without polluting parent sources.
    press_dir = tmp_path / "pressure"
    press_dir.mkdir()
    provider = MagicMock(spec=LLMProvider)
    provider.get_default_model.return_value = "test"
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
    consolidator = MagicMock()
    consolidator.summarize_transcript = AsyncMock(return_value="Subagent checkpoint.")
    consolidator.summarize_provider_compaction = AsyncMock(return_value=None)
    manager = SubagentManager(
        workspace=press_dir,
        bus=MessageBus(),
        max_tool_result_chars=16_000,
        consolidator=consolidator,
    )
    runtime = LLMRuntime.capture(provider, "test", context_window_tokens=1_624)

    with capture_sources() as parent_sources:
        with system_source_scope():
            record_source(press_dir / "SOUL.md", "parent prompt")
        press_result = await manager.run_inline(
            task="inspect the workspace",
            session_key="test:direct",
            runtime=runtime,
        )
        captured = parent_sources.drain()
        assert captured.sources == ()
        assert captured.system_sources == (PromptSource(press_dir / "SOUL.md", "parent prompt"),)

    assert press_result == "done"
    consolidator.summarize_transcript.assert_awaited_once()
    assert consolidator.summarize_transcript.await_args.kwargs["persist"] is False
    model_request = provider.chat_stream_with_retry.await_args_list[2].kwargs["messages"]
    assert "Subagent checkpoint." in model_request[0]["content"]
    assert sum(message.get("role") == "tool" for message in model_request) == 1
