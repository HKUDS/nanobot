from __future__ import annotations

import json
from pathlib import Path
from types import MappingProxyType
from unittest.mock import MagicMock, patch

import pytest

from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.runtime_control import AgentRuntimeControl
from nanobot.agent.tools.self import MyTool
from nanobot.agent.tools.shell import ExecToolConfig
from nanobot.agent.tools.web import WebSearchConfig, WebToolsConfig
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults, ModelPresetConfig


def _make_mock_loop(**overrides):
    """Build a lightweight mock AgentLoop with the attributes MyTool reads."""
    loop = MagicMock()
    loop.model = "anthropic/claude-sonnet-4-6"
    loop.settings_store = SettingsStore.from_defaults(AgentDefaults(max_tool_iterations=40))
    loop.context_window_tokens = 65_536
    loop.workspace = Path("/tmp/workspace")
    loop.restrict_to_workspace = False
    loop._start_time = 1000.0
    loop.exec_config = ExecToolConfig()
    loop.channels_config = MagicMock()
    loop.model_preset = None
    loop.model_presets = {}
    loop._concurrency_gate = None
    loop._extra_hooks = []
    loop.set_runtime_model.side_effect = lambda value: setattr(loop, "model", value)
    loop.set_runtime_context_window.side_effect = lambda value: setattr(
        loop,
        "context_window_tokens",
        value,
    )

    loop.web_config = WebToolsConfig()
    loop.web_config.search.api_key = "sk-secret-key-12345"

    loop.tools = MagicMock()
    loop.tools.tool_names = ["read_file", "write_file", "exec", "web_search", "self"]
    loop.tools.has.side_effect = lambda n: n in loop.tools.tool_names
    loop.tools.get.return_value = None
    loop.tool_names = loop.tools.tool_names

    loop.subagents = MagicMock()

    for k, v in overrides.items():
        setattr(loop, k, v)

    return loop


def _make_tool(loop=None):
    if loop is None:
        loop = _make_mock_loop()
    return MyTool(runtime_control=AgentRuntimeControl(loop))


class TestInspect:

    @pytest.mark.asyncio
    async def test_inspect_summary_and_scratchpad(self):
        tool = _make_tool()
        result = await tool.execute(action="check")
        assert "max_iterations: 40" in result
        assert "context_window_tokens: 65536" in result
        assert "model" in result
        assert "workspace" in result
        assert "provider_retry_mode" in result
        assert "max_tool_result_chars" in result

        tool._runtime_control.set_scratchpad("task", "review", max_keys=64)
        result_with_scratchpad = await tool.execute(action="check")
        assert "task" in result_with_scratchpad

    @pytest.mark.asyncio
    async def test_inspect_single_key_allowed_blocked_and_missing(self):
        tool = _make_tool()
        assert "40" in await tool.execute(action="check", key="max_iterations")
        assert "not found" in await tool.execute(action="check", key="nonexistent_attr_xyz")

        for blocked_key in (
            "bus",
            "tools",
            "restrict_to_workspace",
            "__class__",
            "__dict__",
            "__bases__",
            "__subclasses__",
            "__mro__",
        ):
            result = await tool.execute(action="check", key=blocked_key)
            assert "not accessible" in result, f"key={blocked_key}"

    @pytest.mark.asyncio
    async def test_inspect_path_navigation_and_redaction(self):
        tool = _make_tool()
        assert "True" in await tool.execute(action="check", key="web_config.enable")
        assert "not accessible" in await tool.execute(action="check", key="bus.foo")
        assert "Error" not in await tool.execute(action="check", key="exec_config")
        assert "Error" not in await tool.execute(action="check", key="web_config")

        # Nested config redacts sensitive scalar fields
        loop = _make_mock_loop()
        loop.web_config.search = WebSearchConfig(
            provider="tavily",
            api_key="sk-test-secret",
        )
        redacted_result = await _make_tool(loop).execute(action="check", key="web_config.search")
        assert "tavily" in redacted_result
        assert "sk-test-secret" not in redacted_result
        assert "api_key" not in redacted_result.lower()

        # Read-only MappingProxyType preset dotpath
        presets = MappingProxyType({
            "fast": ModelPresetConfig(model="fast-model"),
        })
        preset_tool = _make_tool(loop=_make_mock_loop(model_presets=presets))
        assert (
            await preset_tool.execute(action="check", key="model_presets.fast.model")
            == "model_presets.fast.model: 'fast-model'"
        )


class TestModifyRestrictedAndSettings:

    @pytest.mark.asyncio
    async def test_modify_restricted_valid_coercion_and_runtime_settings(self):
        # Valid restricted int
        tool = _make_tool()
        result = await tool.execute(action="set", key="max_iterations", value=80)
        assert "Set max_iterations = 80" in result
        assert tool._runtime_control.snapshot().max_iterations == 80

        # String int coercion
        tool = _make_tool()
        result = await tool.execute(action="set", key="max_iterations", value="80")
        assert "Set max_iterations" in result
        assert tool._runtime_control.snapshot().max_iterations == 80

        # Context window routes through runtime setter
        loop = _make_mock_loop()
        tool = _make_tool(loop=loop)
        result = await tool.execute(action="set", key="context_window_tokens", value=131072)
        assert "Set context_window_tokens" in result
        assert loop.context_window_tokens == 131072
        loop.set_runtime_context_window.assert_called_once_with(131072)

        # Runtime setting update and workspace display compatibility
        tool = _make_tool()
        result = await tool.execute(action="set", key="provider_retry_mode", value="persistent")
        assert "Set provider_retry_mode" in result
        assert tool._runtime_control.snapshot().provider_retry_mode == "persistent"

        result = await tool.execute(action="set", key="workspace", value="/new/path")
        assert "Set workspace" in result
        assert tool._runtime_control.snapshot().workspace == "/new/path"

    @pytest.mark.asyncio
    async def test_modify_restricted_and_typed_attr_validation_errors(self):
        for bad_value in (0, 999, "not_an_int", True, None):
            tool = _make_tool()
            result = await tool.execute(action="set", key="max_iterations", value=bad_value)
            assert "Error" in result, f"value={bad_value!r}"
            assert tool._runtime_control.snapshot().max_iterations == 40, f"value={bad_value!r}"

        tool = _make_tool()
        result = await tool.execute(action="set", key="provider_retry_mode", value=42)
        assert "Error" in result
        assert "str" in result
        assert tool._runtime_control.snapshot().provider_retry_mode == "standard"

        result = await tool.execute(action="set", key="max_tool_result_chars", value="big")
        assert "Error" in result
        assert tool._runtime_control.snapshot().max_tool_result_chars == 16000

    @pytest.mark.asyncio
    async def test_unknown_action_and_readonly_mode(self):
        tool = _make_tool()
        assert "Unknown action" in await tool.execute(action="explode")

        readonly_tool = MyTool(
            runtime_control=AgentRuntimeControl(_make_mock_loop()),
            modify_allowed=False,
        )
        assert "READ-ONLY MODE" in readonly_tool.description
        assert "40" in await readonly_tool.execute(action="check", key="max_iterations")
        assert "disabled" in await readonly_tool.execute(
            action="set", key="max_iterations", value=80,
        )


class TestScratchpadAndJsonValidation:

    @pytest.mark.asyncio
    async def test_scratchpad_store_and_inspect_primitives_and_containers(self):
        tool = _make_tool()

        result = await tool.execute(action="set", key="my_custom_var", value="hello")
        assert "my_custom_var" in result
        assert tool._runtime_control.snapshot().scratchpad["my_custom_var"] == "hello"

        result = await tool.execute(action="set", key="items", value=[1, 2, 3])
        assert result == "Set scratchpad.items = [1, 2, 3]"
        assert tool._runtime_control.snapshot().scratchpad["items"] == [1, 2, 3]

        result = await tool.execute(action="set", key="data", value={"a": 1})
        assert result == "Set scratchpad.data = {'a': 1}"
        assert tool._runtime_control.snapshot().scratchpad["data"] == {"a": 1}

        await tool.execute(action="set", key="user_prefers_concise", value=True)
        assert "True" in await tool.execute(action="check", key="user_prefers_concise")

        await tool.execute(action="set", key="current_project", value="nanobot")
        assert "nanobot" in await tool.execute(action="check", key="current_project")

        await tool.execute(action="set", key="task_meta", value={"step": 2, "total": 5})
        meta_result = await tool.execute(action="check", key="task_meta")
        assert "step" in meta_result
        assert "2" in meta_result

    @pytest.mark.asyncio
    async def test_scratchpad_rejects_invalid_keys_and_values(self):
        tool = _make_tool()

        assert "callable" in await tool.execute(action="set", key="evil", value=lambda: None)
        assert "Error" in await tool.execute(action="set", key="obj", value=Path("/tmp"))
        assert "cannot be empty or whitespace" in await tool.execute(
            action="set", key="   ", value="test",
        )
        assert "Error" in await tool.execute(
            action="set", key="evil", value={"nested": object()},
        )
        assert "key must be str" in await tool.execute(
            action="set", key="evil", value={42: "value"},
        )

        deep: dict = {"level": 0}
        current = deep
        for i in range(1, 15):
            current["child"] = {"level": i}
            current = current["child"]
        assert "nesting too deep" in await tool.execute(action="set", key="deep", value=deep)

        assert MyTool._validate_json_safe(list(range(500))) is None
        assert MyTool._validate_json_safe(
            {"level1": {"level2": {"level3": list(range(100))}}}
        ) is None

    @pytest.mark.asyncio
    async def test_scratchpad_max_keys_boundary(self):
        tool = _make_tool()
        for i in range(64):
            tool._runtime_control.set_scratchpad(f"key_{i}", i, max_keys=64)

        overflow_result = await tool.execute(action="set", key="overflow", value="data")
        assert "full" in overflow_result
        assert "overflow" not in tool._runtime_control.snapshot().scratchpad

        update_result = await tool.execute(action="set", key="key_0", value="updated")
        assert "Error" not in update_result
        assert tool._runtime_control.snapshot().scratchpad["key_0"] == "updated"


class TestSecurityAndProtectedState:

    @pytest.mark.asyncio
    async def test_modify_protected_top_level_and_dunder_attrs_blocked(self):
        protected_cases = [
            ("bus", "hacked"),
            ("provider", None),
            ("_running", True),
            ("__class__", "evil"),
            ("tools", MagicMock()),
            ("subagents", MagicMock()),
            ("runner", MagicMock()),
            ("sessions", MagicMock()),
            ("consolidator", MagicMock()),
            ("dream", MagicMock()),
            ("auto_compact", MagicMock()),
            ("context", MagicMock()),
            ("commands", MagicMock()),
            ("_pending_queues", {}),
            ("_session_locks", {}),
            ("_active_tasks", {}),
            ("_background_tasks", []),
            ("__wrapped__", "evil"),
            ("__closure__", "evil"),
            ("func_globals", "evil"),
            ("func_code", "evil"),
            ("restrict_to_workspace", True),
            ("channels_config", {}),
            ("api_key", "evil"),
        ]
        for key, value in protected_cases:
            tool = _make_tool()
            result = await tool.execute(action="set", key=key, value=value)
            assert "protected" in result, f"{key} should be protected"

    @pytest.mark.asyncio
    async def test_modify_dotpath_dunder_and_denied_attrs_blocked(self):
        tool = _make_tool()
        for key, value in (
            ("provider_retry_mode.__class__", "evil"),
            ("provider_retry_mode.__globals__", {}),
        ):
            result = await tool.execute(action="set", key=key, value=value)
            assert "not accessible" in result, f"key={key}"

    @pytest.mark.asyncio
    async def test_sensitive_subfields_blocked_for_inspect_and_modify(self):
        loop = _make_mock_loop()
        loop.some_config = MagicMock()
        loop.some_config.password = "hunter2"
        loop.vault = MagicMock()
        loop.vault.secret = "classified"
        loop.auth_data = MagicMock()
        loop.auth_data.token = "jwt-payload"
        tool = _make_tool(loop=loop)

        for key in (
            "web_config.search.api_key",
            "some_config.password",
            "vault.secret",
            "auth_data.token",
        ):
            result = await tool.execute(action="check", key=key)
            assert "not accessible" in result, f"inspect key={key}"

        api_key_set = await tool.execute(
            action="set", key="web_config.search.api_key", value="evil",
        )
        assert "read-only" in api_key_set or "not accessible" in api_key_set

        password_set = await tool.execute(
            action="set", key="some_config.password", value="evil",
        )
        assert "not accessible" in password_set

    @pytest.mark.asyncio
    async def test_read_only_config_and_presets_cannot_be_modified(self):
        tool = _make_tool()
        for key, value in (
            ("exec_config", MagicMock()),
            ("web_config", MagicMock()),
            ("exec_config.enable", False),
            ("web_config.enable", False),
        ):
            result = await tool.execute(action="set", key=key, value=value)
            assert "read-only" in result, f"key={key}"

        presets = {"fast": ModelPresetConfig(model="fast-model")}
        preset_tool = _make_tool(loop=_make_mock_loop(model_presets=presets))
        result = await preset_tool.execute(
            action="set",
            key="model_presets.other",
            value={"model": "other-model"},
        )
        assert "read-only" in result
        assert presets == {"fast": ModelPresetConfig(model="fast-model")}

    @pytest.mark.asyncio
    async def test_inspect_model_preset_catalog_includes_usage_descriptions(self):
        presets = {
            f"coding.{index}": ModelPresetConfig(
                model=f"model-{index}", description=f"用途 {index}\nCode review",
            )
            for index in range(16)
        }
        presets["legacy"] = ModelPresetConfig(model="legacy-model")
        tool = _make_tool(loop=_make_mock_loop(model_presets=MappingProxyType(presets)))

        result = await tool.execute(action="check", key="model_presets")

        catalog = json.loads(result.removeprefix("model_presets: "))
        assert list(catalog) == list(presets)
        for name, preset in presets.items():
            assert catalog[name]["description"] == preset.description
            assert catalog[name]["model"] == preset.model

    @pytest.mark.asyncio
    @pytest.mark.parametrize("field, value", [("model", "fast-model"), ("description", "Everyday coding")])
    async def test_inspect_read_only_model_preset_dotpath(self, field, value):
        presets = MappingProxyType({
            "fast": ModelPresetConfig(model="fast-model", description="Everyday coding"),
        })
        tool = _make_tool(loop=_make_mock_loop(model_presets=presets))

        key = f"model_presets.fast.{field}"
        result = await tool.execute(action="check", key=key)

        assert result == f"{key}: {value!r}"


class TestRequestContext:

    @pytest.mark.asyncio
    async def test_request_context_routing_metadata_read_only_and_audit(self):
        tool = _make_tool()
        ctx = RequestContext(
            channel="feishu",
            chat_id="oc_abc123",
            sender_id="ou_user456",
            session_key="feishu:oc_abc123",
        )

        with request_context(ctx):
            assert await tool.execute(action="check", key="request.channel") == (
                "request.channel: 'feishu'"
            )
            assert await tool.execute(action="check", key="request.chat_id") == (
                "request.chat_id: 'oc_abc123'"
            )
            assert await tool.execute(action="check", key="request.sender_id") == (
                "request.sender_id: 'ou_user456'"
            )
            summary = await tool.execute(action="check")

        assert "oc_abc123" not in summary
        assert "ou_user456" not in summary

        set_result = await tool.execute(
            action="set",
            key="request.chat_id",
            value="replacement",
        )
        assert "read-only" in set_result

        with patch("nanobot.agent.tools.self.logger.info") as info:
            with request_context(ctx):
                tool._audit("modify", "temperature = 0.2")

        info.assert_called_once_with(
            "self.{} | {} | session:{}",
            "modify",
            "temperature = 0.2",
            "feishu:oc_abc123",
        )
