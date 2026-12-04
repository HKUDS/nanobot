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


def test_cold_home_status_reads_selectors_without_modifying_them(tmp_path):
    selected = tmp_path / "home"
    selected.mkdir()
    config = tmp_path / "custom.json"
    config.write_text("{}")
    workspace = tmp_path / "project"
    binding = selected / "gateway-selectors.json"
    saved = json.dumps({"config": str(config), "workspace": str(workspace)})
    binding.write_text(saved)

    result = CliRunner(env={"COLUMNS": "300"}).invoke(app, ["--home", str(selected), "status"])
    assert result.exit_code == 0, result.output
    assert f"Config: {config}" in result.output
    assert f"Workspace: {workspace}" in result.output
    assert binding.read_text() == saved


@pytest.mark.parametrize("command", [["gateway"], ["webui", "--yes", "--no-open"], ["status"]])
def test_missing_retained_config_is_not_recreated(command, tmp_path):
    config = tmp_path / "missing.json"
    binding = tmp_path / "gateway-selectors.json"
    saved = json.dumps({"config": str(config), "workspace": None})
    binding.write_text(saved)
    result = CliRunner(env={"COLUMNS": "300"}).invoke(app, ["--home", str(tmp_path), *command])
    assert result.exit_code != 0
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


def test_rejected_gateway_listener_bind_keeps_previous_binding(tmp_path, monkeypatch):
    from contextlib import nullcontext

    from nanobot.cli import gateway_runtime

    previous = tmp_path / "old.json"
    previous.write_text("{}")
    binding = tmp_path / "gateway-selectors.json"
    saved = json.dumps({"config": str(previous), "workspace": None})
    binding.write_text(saved)
    replacement = tmp_path / "new.json"
    replacement.write_text('{"channels":{"websocket":{"enabled":true,"tokenIssueSecret":"test-secret"}}}')

    def reject_bind(*args, **kwargs):
        raise OSError("test listener already in use")

    monkeypatch.setattr(gateway_runtime, "reserve_home_endpoints", reject_bind)
    monkeypatch.setattr(gateway_runtime, "installation_access", lambda **kw: nullcontext())
    result = CliRunner().invoke(app, ["--home", str(tmp_path), "gateway", "--config", str(replacement)])
    assert result.exit_code == 1, result.output
    assert "test listener already in use" in result.output
    assert binding.read_text() == saved


def test_webui_uses_selected_workspace_without_saving_it_to_config(tmp_path, monkeypatch):
    import typer

    from nanobot.cli import webui

    selected = tmp_path / "home"
    config = tmp_path / "shared.json"
    configured_workspace = tmp_path / "configured"
    config.write_text(json.dumps({"agents": {"defaults": {"workspace": str(configured_workspace)}}}))
    monkeypatch.chdir(tmp_path)
    observed = []

    def check_workspace(path, **kwargs):
        observed.append(path)
        raise typer.Exit()  # Stop after config setup; don't launch a subprocess.

    monkeypatch.setattr(webui, "sync_workspace_templates", check_workspace)
    result = CliRunner().invoke(app, [
        "--home", str(selected), "webui", "--config", "shared.json", "--workspace", "project", "--yes",
    ])
    assert result.exit_code == 0, result.output
    assert observed == [tmp_path / "project"]
    assert loader.load_config(config).workspace_path == configured_workspace
    assert not (selected / "gateway-selectors.json").exists()


@pytest.mark.parametrize("command", [["webui", "--yes"], ["gateway", "restart"]])
def test_missing_live_config_is_not_recreated(command, tmp_path, monkeypatch):
    from nanobot.gateway import GatewayRuntime

    config = tmp_path / "removed.json"
    status = SimpleNamespace(running=True, config_path=str(config), workspace=None, webui_port=None,
                             command=("--auto-gateway-port",))
    monkeypatch.setattr(GatewayRuntime, "status", lambda self: status)
    result = CliRunner().invoke(app, ["--home", str(tmp_path), *command])
    assert result.exit_code == 1, result.output
    assert "Config file not found" in result.output
    assert not config.exists()
    assert not (tmp_path / "gateway-selectors.json").exists()


def test_missing_saved_config_does_not_block_management_or_explicit_webui_setup(tmp_path, monkeypatch):
    import typer

    from nanobot.cli import webui
    from nanobot.config.paths import get_data_dir

    config = tmp_path / "removed.json"
    saved = json.dumps({"config": str(config), "workspace": None})
    binding = tmp_path / "gateway-selectors.json"
    binding.write_text(saved)
    runner = CliRunner(env={"COLUMNS": "300"})
    for command in (["gateway", "stop"], ["gateway", "logs", "--no-follow"]):
        result = runner.invoke(app, ["--home", str(tmp_path), *command])
        assert result.exit_code == 0, result.output
    home.set_home_path(tmp_path)
    assert get_data_dir() == tmp_path
    home.set_home_path(None)

    def finish_setup(*args, **kwargs):
        raise typer.Exit()

    monkeypatch.setattr(webui, "sync_workspace_templates", finish_setup)
    replacement = tmp_path / "custom" / "first-run.json"
    result = runner.invoke(app, ["--home", str(tmp_path), "webui", "--config", str(replacement), "--yes"])
    assert result.exit_code == 0, result.output
    assert replacement.is_file()
    assert not config.exists()
    assert binding.read_text() == saved


def test_live_webui_rejects_workspace_mismatch_without_rebinding(tmp_path, monkeypatch):
    from nanobot.gateway import GatewayRuntime

    config = tmp_path / "custom.json"
    config.write_text("{}")
    workspace = str(tmp_path / "active")
    saved = json.dumps({"config": str(config), "workspace": workspace})
    binding = tmp_path / "gateway-selectors.json"
    binding.write_text(saved)
    status = SimpleNamespace(running=True, config_path=str(config), workspace=workspace, webui_port=None)
    monkeypatch.setattr(GatewayRuntime, "status", lambda self: status)
    result = CliRunner().invoke(app, ["--home", str(tmp_path), "webui", "--workspace", "other", "--yes"])
    assert result.exit_code == 2, result.output
    assert "different settings" in result.output
    assert config.read_text() == "{}"
    assert binding.read_text() == saved
