from __future__ import annotations

import shutil
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.context import ToolContext
from nanobot.agent.tools.loader import ToolLoader


class _MinimalTool(Tool):
    @property
    def name(self) -> str:
        return "test_minimal"

    @property
    def description(self) -> str:
        return "A test tool"

    @property
    def parameters(self) -> dict[str, Any]:
        return {"type": "object", "properties": {}}

    async def execute(self, **kwargs: Any) -> Any:
        return "ok"


def test_tool_base_defaults_and_context_defaults():
    assert _MinimalTool.config_cls() is None
    assert _MinimalTool.config_key == ""
    assert _MinimalTool.enabled(None) is True
    tool = _MinimalTool.create(None)
    assert isinstance(tool, _MinimalTool) and tool.name == "test_minimal"

    ctx = ToolContext(config=None, workspace="/tmp")
    assert ctx.bus is None
    assert ctx.subagent_manager is None
    assert ctx.cron_service is None
    assert ctx.exec_session_manager is None
    assert ctx.provider_snapshot_loader is None
    assert ctx.providers_config is None
    assert ctx.runtime_control is None
    assert ctx.timezone == "UTC"


def test_tool_discovery_and_loader_wiring(tmp_path):
    from nanobot.agent.tools.exec_session import ExecSessionManager
    from nanobot.agent.tools.filesystem import ReadFileTool
    from nanobot.agent.tools.registry import ToolRegistry
    from nanobot.agent.tools.shell import ExecToolConfig
    from nanobot.config.schema import ToolsConfig

    # 1. Discovery finds concrete tools and excludes abstract, MCP, and private classes
    discovered = ToolLoader().discover()
    class_names = {cls.__name__ for cls in discovered}
    for expected in (
        "ApplyPatchTool", "ExecTool", "CliAppsTool", "MessageTool",
        "LearnAboutRuntimeTool", "SubagentTool", "ExecSessionTool",
    ):
        assert expected in class_names
    for excluded in ("_FsTool", "_SearchTool", "MCPToolWrapper", "MCPResourceWrapper", "MCPPromptWrapper"):
        assert excluded not in class_names
    for cls in discovered:
        assert not cls.__name__.startswith("_")

    # 2. Loader registers exec with real ToolsConfig and wires shared ExecSessionManager
    manager = ExecSessionManager()
    ctx = ToolContext(
        config=ToolsConfig(),
        workspace=str(tmp_path),
        bus=None,
        subagent_manager=SimpleNamespace(get_running_count=lambda: 0, max_concurrent_subagents=4),
        cron_service=None,
        exec_session_manager=manager,
        timezone="UTC",
    )
    registry = ToolRegistry()
    registered = ToolLoader().load(ctx, registry)
    assert "exec" in registered and registry.has("exec")
    assert registry.get("exec")._session_manager is manager
    assert registry.get("exec_session")._manager is manager
    assert registry.get("write_stdin") is None
    assert registry.get("list_exec_sessions")._manager is manager
    definition_names = {d["function"]["name"] for d in registry.get_definitions()}
    assert "exec_session" in definition_names and "write_stdin" not in definition_names

    # 3. Loader preserves caller-supplied tool instance
    custom_tool = ReadFileTool(workspace=tmp_path / "custom-root")
    reg_custom = ToolRegistry()
    reg_custom.register(custom_tool)
    reg_custom_names = ToolLoader(test_classes=[ReadFileTool]).load(
        ToolContext(config=ToolsConfig(), workspace=str(tmp_path)), reg_custom,
    )
    assert reg_custom.get("read_file") is custom_tool
    assert "read_file" not in reg_custom_names

    # 4. Loader registers full builtin set when dependencies are provided
    mock_config = MagicMock()
    mock_config.exec = ExecToolConfig(max_runtime=60)
    mock_config.restrict_to_workspace = False
    mock_config.web.enable = True
    mock_config.web.search = MagicMock()
    mock_config.web.fetch = MagicMock()
    mock_config.web.use_proxy = False
    mock_config.web.user_agent = None
    mock_config.image_generation.enabled = False
    mock_config.learn_about_runtime.enable = True
    full_ctx = ToolContext(
        config=mock_config,
        workspace="/tmp",
        bus=MagicMock(),
        subagent_manager=MagicMock(),
        cron_service=MagicMock(),
        timezone="UTC",
        runtime_control=MagicMock(),
    )
    full_registered = ToolLoader().load(full_ctx, ToolRegistry())
    expected_tools = {
        "read_file", "write_file", "apply_patch", "list_dir",
        "exec", "exec_session", "list_exec_sessions",
        "web_search", "web_fetch",
        "message", "subagent", "cron", "learn_about_runtime",
    }
    expected_tools.update({"rg"} if shutil.which("rg") else {"find_files", "grep"})
    assert expected_tools <= set(full_registered), f"Missing tools: {expected_tools - set(full_registered)}"


async def test_fs_tool_create_uses_context_workspace_and_restrictions(tmp_path):
    from nanobot.agent.tools.filesystem import ReadFileTool

    for idx, (restrict, sandbox) in enumerate([(False, ""), (True, ""), (False, "bwrap")]):
        case_dir = tmp_path / f"case_{idx}"
        workspace = case_dir / "workspace"
        workspace.mkdir(parents=True)
        (workspace / "inside.txt").write_text("inside", encoding="utf-8")
        (case_dir / "outside.txt").write_text("outside contents", encoding="utf-8")
        mock_config = MagicMock()
        mock_config.restrict_to_workspace = restrict
        mock_config.exec.sandbox = sandbox
        tool = ReadFileTool.create(ToolContext(config=mock_config, workspace=str(workspace)))
        assert "inside" in await tool.execute(path="inside.txt")
        outside = await tool.execute(path="../outside.txt")
        if restrict or sandbox:
            assert outside.is_error
            assert "outside contents" not in outside
        else:
            assert "outside contents" in outside


async def test_builtin_tool_config_enablement_and_factories():
    from nanobot.agent.tools.cron import CronTool
    from nanobot.agent.tools.image_generation import ImageGenerationTool, ImageGenerationToolConfig
    from nanobot.agent.tools.learn_about_runtime import (
        LearnAboutRuntimeTool,
        LearnAboutRuntimeToolConfig,
    )
    from nanobot.agent.tools.message import MessageTool
    from nanobot.agent.tools.shell import ExecTool, ExecToolConfig
    from nanobot.agent.tools.subagent import SubagentTool
    from nanobot.agent.tools.web import WebFetchTool, WebSearchTool, WebToolsConfig
    from nanobot.config.schema import ProviderConfig, ProvidersConfig, ToolsConfig

    # Message & Subagent
    assert isinstance(MessageTool.create(ToolContext(config=MagicMock(), workspace="/tmp", bus=MagicMock())), MessageTool)
    assert isinstance(
        SubagentTool.create(ToolContext(config=MagicMock(), workspace="/tmp", subagent_manager=MagicMock())),
        SubagentTool,
    )

    # Cron
    assert CronTool.enabled(ToolContext(config=MagicMock(), workspace="/tmp", cron_service=None)) is False
    cron_ctx = ToolContext(
        config=MagicMock(), workspace="/tmp", cron_service=MagicMock(), timezone="Asia/Shanghai",
    )
    assert CronTool.enabled(cron_ctx) is True
    assert isinstance(CronTool.create(cron_ctx), CronTool)

    # Exec
    assert ExecTool.config_cls() is ExecToolConfig and ExecTool.config_key == "exec"
    exec_cfg = MagicMock()
    exec_cfg.exec.enable = True
    assert ExecTool.enabled(ToolContext(config=exec_cfg, workspace="/tmp")) is True
    exec_cfg.exec.enable = False
    assert ExecTool.enabled(ToolContext(config=exec_cfg, workspace="/tmp")) is False
    real_exec = ExecTool.create(ToolContext(
        config=ToolsConfig(exec=ExecToolConfig(
            max_runtime=120, max_runtime_limit=900, idle_timeout=15,
            idle_action="terminate", path_prepend="/venv/bin",
        )),
        workspace="/tmp",
    ))
    assert isinstance(real_exec, ExecTool)
    assert real_exec.path_prepend == "/venv/bin"
    assert real_exec._resolve_timeout(None) == 120
    for name in ("max_runtime", "timeout"):
        assert real_exec.parameters["properties"][name]["maximum"] == 900

    # Web search & fetch
    assert WebSearchTool.config_key == "web" and WebSearchTool.config_cls() is WebToolsConfig
    assert WebFetchTool.config_key == "web" and WebFetchTool.config_cls() is WebToolsConfig
    web_cfg = MagicMock()
    web_cfg.web.enable = True
    web_cfg.web.search = MagicMock()
    web_cfg.web.fetch = MagicMock()
    web_cfg.web.use_proxy = False
    web_cfg.web.user_agent = None
    web_ctx = ToolContext(config=web_cfg, workspace="/tmp")
    assert WebSearchTool.enabled(web_ctx) is True
    assert isinstance(WebSearchTool.create(web_ctx), WebSearchTool)
    assert isinstance(WebFetchTool.create(web_ctx), WebFetchTool)
    web_cfg.web.enable = False
    assert WebSearchTool.enabled(web_ctx) is False

    # Image generation
    assert ImageGenerationTool.config_key == "image_generation"
    assert ImageGenerationTool.config_cls() is ImageGenerationToolConfig
    img_cfg = MagicMock()
    img_cfg.image_generation.enabled = True
    img_ctx = ToolContext(
        config=img_cfg, workspace="/tmp",
        providers_config=ProvidersConfig(openrouter=ProviderConfig(api_key="image-key")),
    )
    assert ImageGenerationTool.enabled(img_ctx) is True
    img_tool = ImageGenerationTool.create(img_ctx)
    assert isinstance(img_tool, ImageGenerationTool)
    assert img_tool.provider_configs["openrouter"].api_key == "image-key"
    img_cfg.image_generation.enabled = False
    assert ImageGenerationTool.enabled(img_ctx) is False

    # Read-only runtime inspection needs both an enabled config and a snapshot source.
    assert LearnAboutRuntimeTool.config_key == "learn_about_runtime"
    assert LearnAboutRuntimeTool.config_cls() is LearnAboutRuntimeToolConfig
    config = ToolsConfig()
    assert not LearnAboutRuntimeTool.enabled(ToolContext(config=config, workspace="/tmp"))
    ctx = ToolContext(config=config, workspace="/tmp", runtime_control=MagicMock())
    assert LearnAboutRuntimeTool.enabled(ctx)
    config.learn_about_runtime.enable = False
    assert not LearnAboutRuntimeTool.enabled(ctx)
