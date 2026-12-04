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


@pytest.mark.parametrize("command", [["gateway"], ["webui", "--yes", "--no-open"], ["status"]])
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
