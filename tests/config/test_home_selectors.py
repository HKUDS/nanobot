import json
from types import SimpleNamespace

import pytest
from typer.testing import CliRunner

from nanobot.cli.commands import app
from nanobot.config import home, loader


@pytest.fixture(autouse=True)
def isolate_paths(monkeypatch):
    monkeypatch.setattr(home, "_home_path", None)
    monkeypatch.setattr(loader, "_current_config_path", None)


def _invoke(selected, *args):
    return CliRunner(env={"COLUMNS": "300"}).invoke(app, ["--home", str(selected), *args])


def _seed_binding(selected, config, workspace=None):
    path = selected / "gateway-selectors.json"
    saved = json.dumps({"config": str(config), "workspace": str(workspace) if workspace else None})
    path.write_text(saved)
    return path, saved


@pytest.mark.parametrize(
    "command",
    [
        ["gateway"],
        ["webui", "--yes", "--no-open"],
        ["status"],
        ["onboard", "--refresh"],
        ["plugins", "list"],
        ["provider", "logout", "xai-grok"],
    ],
)
def test_missing_retained_config_is_not_recreated(command, tmp_path):
    config = tmp_path / "missing.json"
    binding, saved = _seed_binding(tmp_path, config)
    result = _invoke(tmp_path, *command)
    assert result.exit_code == 1, result.output
    assert "Config file not found" in result.output
    assert binding.name in result.output
    assert binding.read_text() == saved
    assert not config.exists()
    assert not (tmp_path / "config.json").exists()


def test_only_explicit_selectors_stick_and_relative_overrides_are_per_flag(tmp_path, monkeypatch):
    from nanobot.config.selectors import remember_home_selectors, resolve_home_selectors

    selected = tmp_path / "home"
    config = tmp_path / "profile.json"
    config.write_text('{"agents":{"defaults":{"workspace":"workspace-in-config"}}}')
    monkeypatch.chdir(tmp_path)
    _, workspace = resolve_home_selectors(selected, None, "project")
    remember_home_selectors(selected, config, workspace)
    assert json.loads((selected / "gateway-selectors.json").read_bytes()) == {
        "config": str(config), "workspace": str(tmp_path / "project"),
    }

    monkeypatch.chdir(selected)
    replacement = selected / "replacement.json"
    replacement.touch()
    assert resolve_home_selectors(selected, "replacement.json", None) == (str(replacement), workspace)
    assert resolve_home_selectors(selected, None, "new-project") == (str(config), str(selected / "new-project"))
    assert resolve_home_selectors(tmp_path / "other-home", None, None) == (None, None)
    assert resolve_home_selectors(None, "relative", "other") == ("relative", "other")

    # Config-only launches inherit the workspace from the config, not a stale snapshot of its contents.
    remember_home_selectors(selected, replacement, None)
    assert resolve_home_selectors(selected, None, None) == (str(replacement), None)


@pytest.mark.parametrize("command", [["webui", "--yes"], ["gateway", "restart"]])
def test_missing_live_config_is_not_recreated(command, tmp_path, monkeypatch):
    from nanobot.gateway import GatewayRuntime

    config = tmp_path / "removed.json"
    status = SimpleNamespace(running=True, config_path=str(config), workspace=None, webui_port=None, command=())
    monkeypatch.setattr(GatewayRuntime, "status", lambda self: status)
    result = _invoke(tmp_path, *command)
    assert result.exit_code == 1, result.output
    assert "Config file not found" in result.output
    assert not config.exists()
    assert not (tmp_path / "gateway-selectors.json").exists()


def test_missing_saved_config_does_not_block_management_or_explicit_webui_setup(tmp_path, monkeypatch):
    import typer

    from nanobot.cli import webui

    config = tmp_path / "removed.json"
    binding, saved = _seed_binding(tmp_path, config)
    for command in (["gateway", "stop"], ["gateway", "logs", "--no-follow"]):
        result = _invoke(tmp_path, *command)
        assert result.exit_code == 0, result.output

    def finish_setup(path, **kwargs):
        assert path == tmp_path / "project"
        raise typer.Exit()  # Check setup before a new gateway could publish its selectors.

    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(webui, "sync_workspace_templates", finish_setup)
    replacement = tmp_path / "custom" / "first-run.json"
    result = _invoke(tmp_path, "webui", "--config", "custom/first-run.json", "--workspace", "project", "--yes")
    assert result.exit_code == 0, result.output
    assert replacement.is_file()
    assert not config.exists()
    assert binding.read_text() == saved


def test_plugins_provider_and_onboard_respect_remembered_home_selectors(tmp_path, monkeypatch):
    import shlex

    from nanobot.channels.plugin import ChannelPlugin

    selected = tmp_path / "work home"
    selected.mkdir()
    external = tmp_path / "shared" / "config.json"
    external.parent.mkdir()
    external.write_text(json.dumps({"channels": {"example": {"enabled": True}}}), encoding="utf-8")
    workspace = tmp_path / "project"
    _seed_binding(selected, external, workspace)

    plugin = ChannelPlugin(name="example", display_name="Example", runtime="example.runtime:ExampleChannel")
    monkeypatch.setattr("nanobot.channels.registry.discover_plugins", lambda: {"example": plugin})
    monkeypatch.setattr("nanobot.optional_features.optional_dependency_groups", lambda: {})
    monkeypatch.setattr("nanobot.channels.registry.discover_all", lambda: {})

    plugins_result = _invoke(selected, "plugins", "list")
    assert plugins_result.exit_code == 0, plugins_result.output
    assert "yes" in plugins_result.output
    assert not (selected / "config.json").exists()

    monkeypatch.setattr("nanobot.cli.provider._LOGIN_HANDLERS", {"xai_grok": lambda: None})
    provider_result = _invoke(selected, "provider", "login", "xai-grok", "--set-main")
    assert provider_result.exit_code == 0, provider_result.output
    assert json.loads(external.read_text(encoding="utf-8"))["agents"]["defaults"]["provider"] == "xai_grok"
    assert not (selected / "config.json").exists()

    onboard_result = _invoke(selected, "onboard", "--refresh")
    assert onboard_result.exit_code == 0, onboard_result.output
    assert not (selected / "config.json").exists()
    run_line = next(line.split("Run: ", 1)[1] for line in onboard_result.output.splitlines() if "Run: " in line)
    assert shlex.split(run_line)[:4] == ["nanobot", "--home", str(selected), "webui"]

    status_result = _invoke(selected, "status")
    assert status_result.exit_code == 0, status_result.output
    assert f"Home: {selected}" in status_result.output
    assert f"nanobot --home {shlex.quote(str(selected))}" in status_result.output
