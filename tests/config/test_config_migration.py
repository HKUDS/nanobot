import json
import socket
from unittest.mock import patch

import pytest

from nanobot.config.loader import load_config, save_config
from nanobot.security.network import validate_url_target


def _fake_resolve(host: str, results: list[str]):
    """Return a getaddrinfo mock that maps the given host to fake IP results."""
    def _resolver(hostname, port, family=0, type_=0):
        if hostname == host:
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", (ip, 0)) for ip in results]
        raise socket.gaierror(f"cannot resolve {hostname}")
    return _resolver


def test_onboard_backfill_workspace_restriction_and_env_only_runtime(tmp_path, monkeypatch) -> None:
    from typer.testing import CliRunner

    from nanobot.channels.plugin import load_channel_package
    from nanobot.cli.commands import app
    from nanobot.cli.runtime_config import _load_runtime_config

    # Onboard refresh backfills missing channel fields without importing channel runtimes
    backfill_dir = tmp_path / "backfill"
    backfill_dir.mkdir()
    config_path = backfill_dir / "config.json"
    workspace = backfill_dir / "workspace"
    config_path.write_text(
        json.dumps(
            {
                "channels": {
                    "qq": {
                        "enabled": False,
                        "appId": "",
                        "secret": "",
                        "allowFrom": [],
                    }
                }
            }
        ),
        encoding="utf-8",
    )

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader.get_config_path", lambda: config_path)
        mp.setattr("nanobot.cli.commands.get_workspace_path", lambda _workspace=None: workspace)
        mp.setattr(
            "nanobot.channels.registry.discover_plugins",
            lambda: {"qq": load_channel_package("qq")},
        )
        mp.setattr(
            "nanobot.channels.registry.discover_all",
            lambda: pytest.fail("onboarding must not import channel runtimes"),
        )
        result = CliRunner().invoke(app, ["onboard"], input="n\n")

    assert result.exit_code == 0
    saved = json.loads(config_path.read_text(encoding="utf-8"))
    assert saved["channels"]["qq"]["msgFormat"] == "plain"

    # Workspace restriction defaults survive onboard and --refresh across existing configs and env overrides
    cases = [
        (None, None, True),
        (None, False, False),
        ({}, None, False),
        ({}, True, True),
        ({"tools": {"restrictToWorkspace": False}}, None, False),
        ({"tools": {"restrictToWorkspace": True}}, None, True),
        ({"tools": {"exec": {"restrictToWorkspace": True}}}, None, True),
    ]
    for i, (existing, override, restricted) in enumerate(cases):
        case_dir = tmp_path / f"workspace_case_{i}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        if existing is not None:
            path.write_text(json.dumps(existing), encoding="utf-8")
        with monkeypatch.context() as mp:
            if override is not None:
                mp.setenv("NANOBOT_TOOLS__RESTRICT_TO_WORKSPACE", json.dumps(override))
            mp.setattr("nanobot.config.loader.get_config_path", lambda p=path: p)
            result = CliRunner().invoke(app, ["onboard", "--refresh", "--workspace", str(case_dir / "workspace")])
            ctx = f"case={i}, existing={existing}, override={override}"
            assert result.exit_code == 0, f"{ctx}: {result.output}"
            assert json.loads(path.read_text(encoding="utf-8"))["tools"]["restrictToWorkspace"] is restricted, ctx
            assert load_config(path).tools.restrict_to_workspace is restricted, ctx

    # Environment-only runtime keeps its permissions without onboarding or creating config.json
    env_dir = tmp_path / "env_only"
    env_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader.get_config_path", lambda: env_dir / "config.json")
        mp.setenv("NANOBOT_AGENTS__DEFAULTS__WORKSPACE", str(env_dir / "project"))
        config = _load_runtime_config()
    assert config.workspace_path == env_dir / "project"
    assert config.tools.restrict_to_workspace is False
    assert not (env_dir / "config.json").exists()


@pytest.mark.parametrize(("settings", "enabled"), [
    ({}, True),
    ({"mySet": True}, True),
    ({"myEnabled": False, "mySet": True}, False),
    ({"my": None, "myEnabled": False}, False),
    ({"my": {"enable": False, "allowSet": True}}, False),
    ({"my": {"allowSet": True}, "myEnabled": False}, False),
    ({"my": {"enable": True}, "myEnabled": False}, True),
    ({"learnAboutRuntime": {}, "my": {"enable": False}}, False),
    ({"learnAboutRuntime": {"enable": False}, "my": {"enable": True}}, False),
    ({"learn_about_runtime": {"enable": True}, "myEnabled": False}, True),
])
def test_runtime_inspection_migration_keeps_enablement_but_not_write_grants(
    tmp_path, settings, enabled,
) -> None:
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"tools": {**settings, "maxSessionMessagesPerMinute": 37}}), encoding="utf-8")

    config = load_config(path)
    assert config.tools.learn_about_runtime.enable is enabled
    save_config(config, path)
    tools = json.loads(path.read_text(encoding="utf-8"))["tools"]
    assert not {"my", "myEnabled", "mySet", "learn_about_runtime"}.intersection(tools)
    assert tools["learnAboutRuntime"] == {"enable": enabled}
    assert tools["maxSessionMessagesPerMinute"] == 37
    assert load_config(path).tools.learn_about_runtime.enable is enabled


def test_security_and_webui_tool_config_defaults_aliases_and_ssrf_reset(tmp_path) -> None:
    # SSRF whitelist resets when a subsequent config is empty
    whitelisted = tmp_path / "whitelisted.json"
    whitelisted.write_text(
        json.dumps({"tools": {"ssrfWhitelist": ["100.64.0.0/10"]}}),
        encoding="utf-8",
    )
    defaulted = tmp_path / "defaulted.json"
    defaulted.write_text(json.dumps({}), encoding="utf-8")

    load_config(whitelisted)
    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("ts.local", ["100.100.1.1"])):
        ok, err = validate_url_target("http://ts.local/api")
        assert ok, err

    load_config(defaulted)
    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("ts.local", ["100.100.1.1"])):
        ok, _ = validate_url_target("http://ts.local/api")
        assert not ok

    # Defaults for WebUI local service access (enabled) and remote package install (disabled)
    empty_tools = tmp_path / "empty_tools.json"
    empty_tools.write_text(json.dumps({"tools": {}}), encoding="utf-8")
    default_cfg = load_config(empty_tools)
    assert default_cfg.tools.webui_allow_local_service_access is True
    assert default_cfg.tools.webui_allow_remote_package_install is False

    # Legacy local preview access alias
    legacy_preview = tmp_path / "legacy_preview.json"
    legacy_preview.write_text(
        json.dumps({"tools": {"allowLocalPreviewAccess": False}}),
        encoding="utf-8",
    )
    assert load_config(legacy_preview).tools.webui_allow_local_service_access is False

    # Remote package install camelCase and snake_case aliases
    camel_path = tmp_path / "camel.json"
    camel_path.write_text(
        json.dumps({"tools": {"webuiAllowRemotePackageInstall": True}}),
        encoding="utf-8",
    )
    snake_path = tmp_path / "snake.json"
    snake_path.write_text(
        json.dumps({"tools": {"webui_allow_remote_package_install": True}}),
        encoding="utf-8",
    )
    assert load_config(camel_path).tools.webui_allow_remote_package_install is True
    assert load_config(snake_path).tools.webui_allow_remote_package_install is True
