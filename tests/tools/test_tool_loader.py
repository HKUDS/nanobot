from __future__ import annotations

import shutil
import sys
from importlib.metadata import entry_points
from pathlib import Path
from types import ModuleType
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.context import RequestContext, ToolContext, request_context
from nanobot.agent.tools.loader import ToolLoader
from nanobot.agent.tools.local_trigger import LocalTriggerTool
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.config.schema import ToolsConfig
from nanobot.triggers.local_store import LocalTriggerStore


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

    discovered = ToolLoader().discover()
    class_names = {cls.__name__ for cls in discovered}
    for expected in (
        "ApplyPatchTool", "ExecTool", "CliAppsTool", "MessageTool",
        "LearnAboutRuntimeTool", "ExecSessionTool",
    ):
        assert expected in class_names
    for excluded in ("_FsTool", "_SearchTool", "MCPToolWrapper", "MCPResourceWrapper", "MCPPromptWrapper"):
        assert excluded not in class_names
    for cls in discovered:
        assert not cls.__name__.startswith("_")

    manager = ExecSessionManager()
    ctx = ToolContext(
        config=ToolsConfig(),
        workspace=str(tmp_path),
        bus=None,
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

    custom_tool = ReadFileTool(workspace=tmp_path / "custom-root")
    reg_custom = ToolRegistry()
    reg_custom.register(custom_tool)
    reg_custom_names = ToolLoader(test_classes=[ReadFileTool]).load(
        ToolContext(config=ToolsConfig(), workspace=str(tmp_path)), reg_custom,
    )
    assert reg_custom.get("read_file") is custom_tool
    assert "read_file" not in reg_custom_names

    mock_config = MagicMock()
    mock_config.exec = ExecToolConfig(max_runtime=60)
    mock_config.restrict_to_workspace = False
    mock_config.web.enable = True
    mock_config.web.search = MagicMock()
    mock_config.web.fetch = MagicMock()
    mock_config.web.use_proxy = False
    mock_config.web.user_agent = None
    mock_config.image_generation.enabled = False
    full_ctx = ToolContext(
        config=mock_config,
        workspace="/tmp",
        bus=MagicMock(),
        cron_service=MagicMock(),
        timezone="UTC",
        runtime_control=MagicMock(),
    )
    full_registered = ToolLoader().load(full_ctx, ToolRegistry())
    expected_tools = {
        "read_file", "write_file", "apply_patch", "list_dir",
        "exec", "exec_session", "list_exec_sessions",
        "web_search", "web_fetch",
        "message", "cron", "learn_about_runtime",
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
    from nanobot.agent.tools.learn_about_runtime import LearnAboutRuntimeTool
    from nanobot.agent.tools.message import MessageTool
    from nanobot.agent.tools.shell import ExecTool, ExecToolConfig
    from nanobot.agent.tools.web import WebFetchTool, WebSearchTool, WebToolsConfig
    from nanobot.config.schema import ProviderConfig, ProvidersConfig, ToolsConfig

    assert isinstance(MessageTool.create(ToolContext(config=MagicMock(), workspace="/tmp", bus=MagicMock())), MessageTool)

    assert CronTool.enabled(ToolContext(config=MagicMock(), workspace="/tmp", cron_service=None)) is False
    cron_ctx = ToolContext(
        config=MagicMock(), workspace="/tmp", cron_service=MagicMock(), timezone="Asia/Shanghai",
    )
    assert CronTool.enabled(cron_ctx) is True
    assert isinstance(CronTool.create(cron_ctx), CronTool)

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

    config = ToolsConfig.model_validate({"my": {"enable": False}, "learnAboutRuntime": {"enable": False}})
    assert not LearnAboutRuntimeTool.enabled(ToolContext(config=config, workspace="/tmp"))
    ctx = ToolContext(config=config, workspace="/tmp", runtime_control=MagicMock())
    assert LearnAboutRuntimeTool.enabled(ctx)


class _CoreOnlyTool(Tool):
    _scopes = {"core"}

    @property
    def name(self):
        return "core_only"

    @property
    def description(self):
        return "..."

    @property
    def parameters(self):
        return {"type": "object"}

    async def execute(self, **_):
        return "ok"


class _SubagentOnlyTool(Tool):
    _scopes = {"subagent"}

    @property
    def name(self):
        return "sub_only"

    @property
    def description(self):
        return "..."

    @property
    def parameters(self):
        return {"type": "object"}

    async def execute(self, **_):
        return "ok"


class _UniversalTool(Tool):
    _scopes = {"core", "subagent", "memory"}

    @property
    def name(self):
        return "universal"

    @property
    def description(self):
        return "..."

    @property
    def parameters(self):
        return {"type": "object"}

    async def execute(self, **_):
        return "ok"


@pytest.mark.asyncio
async def test_loader_filters_by_scope():
    loader = ToolLoader(test_classes=[_CoreOnlyTool, _SubagentOnlyTool, _UniversalTool])
    registry = ToolRegistry()
    ctx = ToolContext(config={}, workspace="/tmp")
    loader.load(ctx, registry, scope="core")

    assert registry.has("core_only")
    assert not registry.has("sub_only")
    assert registry.has("universal")


def test_loader_discovers_entry_point_tools(tmp_path, monkeypatch):
    class _FakeTool(Tool):
        __name__ = "FakeTool"
        _plugin_discoverable = True
        _scopes = {"core"}

        @property
        def name(self) -> str:
            return "fake_tool"

        @property
        def description(self) -> str:
            return "A fake tool for testing."

        @property
        def parameters(self) -> dict:
            return {"type": "object"}

        @classmethod
        def enabled(cls, ctx):
            return True

        @classmethod
        def create(cls, ctx):
            return MagicMock()

        async def execute(self, **_):
            return "ok"

    plugin = ModuleType("test_tool_plugin")
    monkeypatch.setattr(plugin, "FakeTool", _FakeTool, raising=False)
    monkeypatch.setitem(sys.modules, plugin.__name__, plugin)
    distribution = tmp_path / "test_tool_plugin-1.0.dist-info"
    distribution.mkdir()
    (distribution / "METADATA").write_text(
        "Metadata-Version: 2.1\nName: test-tool-plugin\nVersion: 1.0\n", encoding="utf-8",
    )
    (distribution / "entry_points.txt").write_text(
        "[nanobot.tools]\nmy_plugin = test_tool_plugin:FakeTool\n"
        "[other.tools]\nother_plugin = test_tool_plugin:FakeTool\n", encoding="utf-8",
    )
    monkeypatch.syspath_prepend(str(tmp_path))
    monkeypatch.setattr("nanobot.agent.tools.loader.entry_points", entry_points)
    discovered = ToolLoader()._discover_plugins()

    assert "my_plugin" in discovered
    assert discovered["my_plugin"] is _FakeTool
    assert "other_plugin" not in discovered


def test_loader_skips_abstract_entry_point_tools():
    mock_ep = MagicMock()
    mock_ep.name = "abstract_plugin"

    class _AbstractTool(Tool):
        __name__ = "AbstractTool"
        _plugin_discoverable = True
        _scopes = {"core"}

        @classmethod
        def enabled(cls, ctx):
            return True

        @classmethod
        def create(cls, ctx):
            return MagicMock()

    mock_ep.load.return_value = _AbstractTool

    with patch("nanobot.agent.tools.loader.entry_points", return_value=[mock_ep]):
        loader = ToolLoader()
        discovered = loader._discover_plugins()

    assert "abstract_plugin" not in discovered


@pytest.mark.asyncio
async def test_loader_entry_point_error_wrapper_preserves_tool_api(tmp_path):
    mock_ep = MagicMock()
    mock_ep.name = "api_plugin"

    class _ApiPluginTool(Tool):
        config_key = "api_plugin"

        @property
        def name(self) -> str:
            return "api_plugin"

        @property
        def description(self) -> str:
            return "Entry-point plugin with custom tool API methods."

        @property
        def parameters(self) -> dict:
            return {"type": "object", "properties": {"value": {"type": "string"}}}

        @property
        def read_only(self) -> bool:
            return True

        @property
        def concurrency_safe(self) -> bool:
            return False

        def validate_params(self, params: dict) -> list[str]:
            return [] if params == {"value": "1"} else ["bad value"]

        def to_schema(self) -> dict:
            return {"name": self.name, "custom": True}

        async def execute(self, **_):
            return "Error: plugin failed"

    mock_ep.load.return_value = _ApiPluginTool

    registry = ToolRegistry()
    with patch("nanobot.agent.tools.loader.entry_points", return_value=[mock_ep]):
        ToolLoader(test_classes=[]).load(
            ToolContext(config=None, workspace=str(tmp_path)),
            registry,
        )

    tool = registry.get("api_plugin")
    assert tool is not None
    assert tool.config_key == "api_plugin"
    assert tool.read_only is True
    assert tool.concurrency_safe is False
    assert tool.validate_params({"value": "1"}) == []
    assert tool.to_schema() == {"name": "api_plugin", "custom": True}

    result = await tool.execute(value="1")
    assert is_tool_error_result(result) is True
    assert str(result) == "Error: plugin failed"


async def test_local_trigger_lifecycle_is_session_scoped(tmp_path: Path) -> None:
    store = LocalTriggerStore(tmp_path)
    ctx = ToolContext(config=ToolsConfig(), workspace=str(tmp_path))
    assert not LocalTriggerTool.enabled(ctx)
    ctx.local_trigger_store = store
    tool = LocalTriggerTool.create(ctx)
    route = RequestContext(channel="websocket", chat_id="chat", session_key="websocket:topic", metadata={"webui": True})
    other = store.create(name="other topic", channel="websocket", chat_id="chat", session_key="websocket:other")

    assert (await tool.execute(action="create", name="no session")).is_error
    with request_context(route):
        assert (await tool.execute(action="create", name=" ")).is_error
        created = await tool.execute(action="create", name="Build watcher")
        trigger, = store.list_for_session("websocket:topic")
        assert (trigger.name, trigger.channel, trigger.chat_id, trigger.origin_metadata) == (
            "Build watcher", "websocket", "chat", {"webui": True},
        )
        assert store.command_for(trigger.id) in created
        for action, enabled in (("disable", False), ("enable", True)):
            await tool.execute(action=action, trigger_id=trigger.id)
            assert store.get(trigger.id).enabled is enabled
            listed = await tool.execute(action="list")
            assert store.command_for(trigger.id) in listed and other.id not in listed
        for action in ("enable", "disable", "remove"):
            assert (await tool.execute(action=action, trigger_id=other.id)).is_error
        await tool.execute(action="remove", trigger_id=trigger.id)
        assert store.get(trigger.id) is None and store.get(other.id).enabled
