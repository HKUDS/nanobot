import json
from unittest.mock import MagicMock

import pytest
from agent.session_helpers import make_agent_loop
from pydantic import ValidationError

from nanobot.agent.tools.shell_config import ExecToolConfig
from nanobot.config.errors import ConfigLoadError
from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config


def test_exec_timing_schema_defaults_aliases_and_mutations() -> None:
    # Default values.
    default_config = Config().tools.exec
    assert default_config.max_runtime == 3600
    assert default_config.max_runtime_limit == 86400
    assert default_config.idle_timeout == 300
    assert default_config.idle_action == "report"
    assert default_config.timeout == default_config.max_runtime

    # Aliases and canonical serialization round-trip.
    alias_cases = [
        {"maxRuntime": 172800, "maxRuntimeLimit": 14400, "idleTimeout": 90, "idleAction": "terminate"},
        {"max_runtime": 172800, "max_runtime_limit": 14400, "idle_timeout": 90, "idle_action": "terminate"},
        {"timeout": 172800, "maxRuntimeLimit": 14400, "idleTimeout": 90, "idleAction": "terminate"},
    ]
    for values in alias_cases:
        config = ExecToolConfig.model_validate(values)
        dumped = config.model_dump(by_alias=True)

        assert config.max_runtime == 172800, values
        assert config.max_runtime_limit == 14400, values
        assert config.idle_timeout == 90, values
        assert config.idle_action == "terminate", values
        assert dumped["maxRuntime"] == 172800, values
        assert dumped["maxRuntimeLimit"] == 14400, values
        assert dumped["idleTimeout"] == 90, values
        assert dumped["idleAction"] == "terminate", values
        assert not {"timeout", "max_runtime", "max_runtime_limit", "idle_timeout", "idle_action"} & dumped.keys()
        assert ExecToolConfig.model_validate_json(config.model_dump_json(by_alias=True)) == config

    # Runtime settings across all spellings do not raise default model limit.
    for name in ("timeout", "maxRuntime", "max_runtime"):
        for runtime in (0, 60, 3600, 172800):
            config = ExecToolConfig.model_validate({name: runtime})
            assert config.max_runtime == runtime, (name, runtime)
            assert config.timeout == runtime, (name, runtime)
            assert config.max_runtime_limit == 86400, (name, runtime)

    # Unlimited default keeps a positive model limit.
    unlimited = ExecToolConfig(max_runtime=0, max_runtime_limit=1, idle_timeout=0)
    assert unlimited.max_runtime == 0
    assert unlimited.max_runtime_limit == 1
    assert unlimited.idle_timeout == 0
    assert ExecToolConfig(max_runtime=1, max_runtime_limit=1).max_runtime == 1

    # Legacy timeout property writes canonical runtime.
    mutable = ExecToolConfig()
    mutable.timeout = 42
    assert mutable.max_runtime == 42
    assert mutable.model_dump(by_alias=True)["maxRuntime"] == 42

    mutable.max_runtime = 0
    assert mutable.timeout == 0
    assert "timeout" not in mutable.model_dump()


def test_exec_timing_validation_rejects_conflicts_and_invalid_values() -> None:
    for name in ("maxRuntime", "max_runtime"):
        with pytest.raises(ValidationError, match="not both"):
            Config.model_validate({"tools": {"exec": {"timeout": 60, name: 60}}})

    invalid_cases = [
        {"maxRuntime": -1},
        {"timeout": -1},
        {"idleTimeout": -1},
        {"maxRuntime": 1.5},
        {"idleTimeout": 1.5},
        {"maxRuntimeLimit": 0},
        {"maxRuntimeLimit": -1},
        {"idleAction": "ignore"},
    ]
    for values in invalid_cases:
        with pytest.raises(ValidationError):
            Config.model_validate({"tools": {"exec": values}})


def test_exec_config_persistence_webui_updates_and_source_precedence(tmp_path, monkeypatch) -> None:
    from nanobot.webui.settings_api import update_agent_settings, update_runtime_config_settings

    # Legacy config loads and saves canonical fields.
    legacy_dir = tmp_path / "legacy"
    legacy_dir.mkdir()
    legacy_path = legacy_dir / "config.json"
    legacy_path.write_text(json.dumps({"tools": {"exec": {"timeout": 172800}}}), encoding="utf-8")

    config = load_config(legacy_path)
    save_config(config, legacy_path)
    restored = load_config(legacy_path).tools.exec
    saved = json.loads(legacy_path.read_text(encoding="utf-8"))["tools"]["exec"]

    assert restored.max_runtime == 172800
    assert restored.max_runtime_limit == 86400
    assert saved["maxRuntime"] == 172800
    assert saved["maxRuntimeLimit"] == 86400
    assert saved["idleTimeout"] == 300
    assert saved["idleAction"] == "report"
    assert "timeout" not in saved

    # Legacy WebUI timeout editor updates canonical runtime.
    for runtime in (0, 42, 14400):
        case_dir = tmp_path / f"webui_{runtime}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        save_config(Config.model_validate({"tools": {"exec": {
            "maxRuntime": 7200, "maxRuntimeLimit": 14400,
            "idleTimeout": 90, "idleAction": "terminate",
        }}}), path)

        result = update_runtime_config_settings(
            {"tools.exec.timeout": runtime}, local_browser=True, config_path=path,
        )
        updated = load_config(path).tools.exec

        assert updated.max_runtime == runtime
        assert updated.timeout == runtime
        assert updated.max_runtime_limit == 14400
        assert updated.idle_timeout == 90
        assert updated.idle_action == "terminate"
        assert result["runtime_config"]["tools.exec.timeout"] == runtime
        assert result["requires_restart"]
        assert json.loads(path.read_text(encoding="utf-8"))["tools"]["exec"]["maxRuntime"] == runtime

    # Source precedence survives settings saves across file/env alias combinations.
    precedence_cases = [
        ("timeout", "TIMEOUT"),
        ("timeout", "MAX_RUNTIME"),
        ("maxRuntime", "TIMEOUT"),
    ]
    for i, (file_name, env_name) in enumerate(precedence_cases):
        case_dir = tmp_path / f"precedence_{i}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        path.write_text(json.dumps({"tools": {"exec": {file_name: 60}}}), encoding="utf-8")
        with monkeypatch.context() as mp:
            mp.setenv(f"NANOBOT_TOOLS__EXEC__{env_name}", "90")
            assert load_config(path).tools.exec.max_runtime == 60

            result = update_runtime_config_settings(
                {"tools.exec.timeout": 42}, local_browser=True, config_path=path,
            )
            assert result["runtime_config"]["tools.exec.timeout"] == 42

            result = update_agent_settings({"timezone": ["Asia/Shanghai"]}, config_path=path)
            assert result["runtime_config"]["tools.exec.timeout"] == 42
            assert load_config(path).tools.exec.max_runtime == 42
            saved = json.loads(path.read_text(encoding="utf-8"))["tools"]["exec"]
            assert saved["maxRuntime"] == 42
            assert "timeout" not in saved

    # Rejects runtime aliases from the same source (file or environment).
    for source in ("file", "environment"):
        case_dir = tmp_path / f"same_source_{source}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        data = {"tools": {"exec": {"timeout": 60, "maxRuntime": 90}}}
        with monkeypatch.context() as mp:
            if source == "file":
                path.write_text(json.dumps(data), encoding="utf-8")
            else:
                mp.setenv("NANOBOT_TOOLS", json.dumps(data["tools"]))

            with pytest.raises(ConfigLoadError):
                load_config(path)

    # Source precedence covers both canonical spellings in env.
    with monkeypatch.context() as mp:
        mp.setenv("NANOBOT_TOOLS__EXEC", json.dumps({
            "maxRuntime": 90, "max_runtime": 120,
        }))
        validated = Config.model_validate({"tools": {"exec": {"timeout": 60}}})
        assert validated.tools.exec.max_runtime == 60


@pytest.mark.asyncio
async def test_runtime_inspection_reports_configured_shell_timing(tmp_path) -> None:
    from nanobot.agent.tools.learn_about_runtime import LearnAboutRuntimeTool
    from nanobot.bus.queue import MessageBus

    config = Config.model_validate({"tools": {"exec": {
        "timeout": 172800, "idleTimeout": 0, "idleAction": "terminate",
    }}})
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=tmp_path,
        tools_config=config.tools, model="test-model",
    )
    tool = loop.tools.get("learn_about_runtime")
    assert isinstance(tool, LearnAboutRuntimeTool)

    expected = {
        "max_runtime": 172800, "max_runtime_limit": 86400,
        "idle_timeout": 0, "idle_action": "terminate", "timeout": 172800,
    }
    for key, value in expected.items():
        result = await tool.execute(key=f"exec_config.{key}")
        assert result == f"exec_config.{key}: {value!r}"
