import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from typer.testing import CliRunner

from nanobot.cli.commands import app
from nanobot.config import home as instance_home
from nanobot.config import loader
from nanobot.config.paths import get_cli_history_path, get_legacy_sessions_dir, get_media_dir
from nanobot.config.schema import Config


@pytest.fixture(autouse=True)
def isolate_config(monkeypatch):
    monkeypatch.setattr(loader, "_current_config_path", None)
    monkeypatch.setattr(instance_home, "_home_path", None)


def test_home_onboard_and_status(tmp_path):
    home = tmp_path / "instance with spaces"
    runner = CliRunner()
    result = runner.invoke(app, ["--home", str(home), "onboard"])
    assert result.exit_code == 0, result.output
    data = json.loads((home / "config.json").read_text(encoding="utf-8"))
    assert Path(data["agents"]["defaults"]["workspace"]) == home / "workspace"
    assert (home / "workspace" / "SOUL.md").is_file()
    result = runner.invoke(app, ["--home", str(home), "status"])
    assert result.exit_code == 0, result.output
    assert str(home) in "".join(result.output.splitlines())
    assert instance_home.get_selected_home_path() is None


def test_home_explicit_config_and_workspace_take_precedence(tmp_path):
    home = tmp_path / "home"
    config = tmp_path / "other" / "config.json"
    workspace = tmp_path / "project"
    result = CliRunner().invoke(app, [
        "--home", str(home), "onboard", "--config", str(config),
        "--workspace", str(workspace),
    ])
    assert result.exit_code == 0, result.output
    assert not (home / "config.json").exists()
    loaded = loader.load_config(config)
    assert loaded.workspace_path == workspace
    assert loaded.runtime_data_dir == config.parent


def test_home_paths_and_saved_workspace(tmp_path):
    instance_home.set_home_path(tmp_path)
    assert loader.get_config_path() == tmp_path / "config.json"
    assert Config().workspace_path == tmp_path / "workspace"
    assert get_media_dir() == tmp_path / "media"
    assert get_cli_history_path() == tmp_path / "history" / "cli_history"
    assert get_legacy_sessions_dir() == tmp_path / "sessions"
    config = Config()
    config.agents.defaults.workspace = str(tmp_path / "custom")
    loader.save_config(config)
    assert loader.load_config().workspace_path == tmp_path / "custom"


def test_installed_entry_dispatch_and_help(tmp_path):
    root = Path(__file__).parents[2]
    for args in (["--home", str(tmp_path), "onboard"], ["-h"], ["--home", str(tmp_path), "status"]):
        result = subprocess.run(
            [sys.executable, "-m", "nanobot", *args], cwd=root,
            capture_output=True, text=True, encoding="utf-8", check=False,
        )
        assert result.returncode == 0, result.stderr
    assert (tmp_path / "config.json").is_file()


def test_home_rejects_file(tmp_path):
    target = tmp_path / "file"
    target.touch()
    result = CliRunner().invoke(app, ["--home", str(target), "onboard"])
    assert result.exit_code == 2


@pytest.mark.parametrize("legacy_args", [[], ["--help"], ["--host", "0.0.0.0", "-p", "8900", "-c", "old-config.json"]])
def test_retired_serve_prints_migration_hint_without_initializing(tmp_path, legacy_args):
    instance = tmp_path / "old API instance"
    result = subprocess.run(
        [sys.executable, "-m", "nanobot", "--home", str(instance), "serve", *legacy_args],
        cwd=Path(__file__).parents[2],
        env=dict(os.environ, HOME=str(tmp_path), USERPROFILE=str(tmp_path)),
        capture_output=True, text=True, encoding="utf-8", check=False, timeout=20,
    )
    assert result.returncode == 2, result.stderr
    assert result.stdout == ""
    assert "'nanobot serve' has been removed" in result.stderr
    assert "'nanobot webui'" in result.stderr
    assert "/v1 endpoints have no drop-in replacement" in result.stderr
    assert "old-config.json" not in result.stderr
    assert not instance.exists()


def test_home_bare_command_starts_agent_and_restores_selection(monkeypatch, tmp_path):
    from nanobot.cli import entry

    selected = tmp_path / "selected"
    observed = []

    def run_agent(args, *, prog_name):
        observed.append((loader.get_config_path(), Config().workspace_path))

    monkeypatch.setattr(entry, "_run_agent", run_agent)
    result = CliRunner().invoke(app, ["--home", str(selected)])
    assert result.exit_code == 0, result.output
    assert observed == [(selected / "config.json", selected / "workspace")]
    assert instance_home.get_selected_home_path() is None


def test_gateway_child_receives_home_after_cli_selection_ends(tmp_path):
    from nanobot.gateway import GatewayInstance, build_gateway_command

    home = tmp_path / "instance with spaces"
    instance_home.set_home_path(home)
    instance = GatewayInstance.resolve(config_path=home / "config.json")
    instance_home.set_home_path(None)
    options = instance.start_options(port=18791)
    command = build_gateway_command(sys.executable, options)
    assert command[:5] == [sys.executable, "-m", "nanobot", "--home", str(home)]
    assert command[5] == "gateway"
    assert options.config_path == str(home / "config.json")


def test_selected_home_binds_data_root_independently_of_config(tmp_path):
    from nanobot.config.paths import get_data_dir

    home = tmp_path / "instance"
    external = tmp_path / "settings" / "profile.json"
    loader.set_config_path(external)
    instance_home.set_home_path(home)
    config = loader.load_config()
    assert get_data_dir() == home
    assert get_media_dir() == home / "media"
    assert not external.parent.exists()
    instance_home.set_home_path(None)
    assert config.runtime_data_dir == home
    assert loader.load_config().runtime_data_dir == external.parent
    assert get_data_dir() == external.parent


def test_home_identity_ignores_selectors_but_child_keeps_exact_config(tmp_path, monkeypatch):
    from nanobot.gateway import GatewayInstance

    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    home = tmp_path / "instance"
    instance_home.set_home_path(home)
    plain = GatewayInstance.resolve(config_path=home / "config.json")
    external = Path.home() / ".nanobot" / "config.json"
    project = tmp_path / "project"
    overridden = GatewayInstance.resolve(config_path=external, workspace=str(project))
    assert overridden.paths == plain.paths
    assert overridden.paths.state_path == home / "run" / "gateway.json"
    assert overridden.paths.log_path == home / "logs" / "gateway.log"
    opts = overridden.start_options(port=1234)
    assert opts.config_path == str(external)
    assert opts.workspace == str(project)


def test_lifecycle_hint_targets_home_not_selector_hash(tmp_path):
    import shlex

    from nanobot.cli.webui_support import _gateway_instance_command

    home = tmp_path / "home with spaces"
    config = tmp_path / "outside" / "config.json"
    project = tmp_path / "workspace"
    instance_home.set_home_path(home)
    cmd = _gateway_instance_command("stop", config_path=config, workspace=str(project))
    assert shlex.split(cmd) == ["nanobot", "--home", str(home), "gateway", "stop"]


def test_channel_state_probes_keep_shared_config_separate_from_selected_home(tmp_path):
    from nanobot.channels.linear import state as linear
    from nanobot.channels.weixin import state as weixin
    from nanobot.channels.whatsapp import state as whatsapp

    shared, home = tmp_path / "shared", tmp_path / "home"
    loader.set_config_path(shared / "config.json")
    for root in (shared, home):
        instance_home.set_home_path(None if root == shared else home)
        assert not any(probe.local_state_present({}) for probe in (linear, weixin, whatsapp))
        assert not root.exists()  # Inspecting state must not create directories.
        db = root / "whatsapp-auth" / "neonize.db"
        db.parent.mkdir(parents=True)
        db.write_bytes(b"saved")
        account = root / "weixin" / "account.json"
        account.parent.mkdir()
        account.write_text('{"token":"example"}')
        store = linear.LinearStateStore()
        assert store.path == root / "linear" / "state.sqlite3"
        store.save_installation(linear.LinearInstallation("org", "client", "app", "a", "r", 1, ()))
        assert all(probe.local_state_present({}) for probe in (linear, weixin, whatsapp))

    other = tmp_path / "other"
    instance_home.set_home_path(other)
    assert not any(probe.local_state_present({}) for probe in (linear, weixin, whatsapp))
    assert not other.exists()
    assert whatsapp.local_state_present({"databasePath": str(db)})
    assert weixin.local_state_present({"stateDir": str(account.parent)})
