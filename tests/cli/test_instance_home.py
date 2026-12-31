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
from nanobot.config.paths import get_cli_history_path, get_media_dir
from nanobot.config.schema import Config


@pytest.fixture(autouse=True)
def isolate_config(monkeypatch):
    monkeypatch.setattr(loader, "_current_config_path", None)
    monkeypatch.setattr(instance_home, "_home_path", None)


def _reset_home_state():
    loader._current_config_path = None
    instance_home._home_path = None


def test_home_cli_onboard_status_precedence_bare_and_validation(tmp_path, monkeypatch):
    runner = CliRunner()

    home = tmp_path / "instance with spaces"
    result = runner.invoke(app, ["--home", str(home), "onboard"])
    assert result.exit_code == 0, result.output
    data = json.loads((home / "config.json").read_text(encoding="utf-8"))
    assert Path(data["agents"]["defaults"]["workspace"]) == home / "workspace"
    assert (home / "workspace" / "SOUL.md").is_file()
    result = runner.invoke(app, ["--home", str(home), "status"])
    assert result.exit_code == 0, result.output
    assert str(home) in "".join(result.output.splitlines())
    assert instance_home.get_selected_home_path() is None

    _reset_home_state()
    prec_home = tmp_path / "prec_home"
    config = tmp_path / "other" / "config.json"
    workspace = tmp_path / "project"
    result = runner.invoke(app, [
        "--home", str(prec_home), "onboard", "--config", str(config),
        "--workspace", str(workspace),
    ])
    assert result.exit_code == 0, result.output
    assert not (prec_home / "config.json").exists()
    loaded = loader.load_config(config)
    assert loaded.workspace_path == workspace
    assert loaded.runtime_data_dir == config.parent

    _reset_home_state()
    target = tmp_path / "file"
    target.touch()
    result = runner.invoke(app, ["--home", str(target), "onboard"])
    assert result.exit_code == 2

    _reset_home_state()
    from nanobot.cli import entry

    selected = tmp_path / "selected"
    observed = []

    def run_agent(args, *, prog_name):
        observed.append((loader.get_config_path(), Config().workspace_path))

    with monkeypatch.context() as mp:
        mp.setattr(entry, "_run_agent", run_agent)
        result = runner.invoke(app, ["--home", str(selected)])
    assert result.exit_code == 0, result.output
    assert observed == [(selected / "config.json", selected / "workspace")]
    assert instance_home.get_selected_home_path() is None


def test_installed_entry_dispatch_and_retired_serve(tmp_path, monkeypatch, capsys):
    from nanobot.cli import entry

    root = Path(__file__).parents[2]

    entry_dir = tmp_path / "entry"
    entry_dir.mkdir()
    for args in (["--home", str(entry_dir), "onboard"], ["-h"], ["--home", str(entry_dir), "status"]):
        result = subprocess.run(
            [sys.executable, "-m", "nanobot", *args], cwd=root,
            capture_output=True, text=True, encoding="utf-8", check=False,
        )
        assert result.returncode == 0, f"args={args!r}: {result.stderr}"
    assert (entry_dir / "config.json").is_file()

    sub_case = tmp_path / "serve_cli"
    sub_case.mkdir()
    sub_instance = sub_case / "old API instance"
    result = subprocess.run(
        [
            sys.executable, "-m", "nanobot", "--home", str(sub_instance),
            "serve", "--host", "0.0.0.0", "-p", "8900", "-c", "old-config.json",
        ],
        cwd=root,
        env=dict(os.environ, HOME=str(sub_case), USERPROFILE=str(sub_case)),
        capture_output=True, text=True, encoding="utf-8", check=False, timeout=20,
    )
    assert result.returncode == 2, result.stderr
    assert result.stdout == ""
    assert "'nanobot serve' has been removed" in result.stderr
    assert "'nanobot webui'" in result.stderr
    assert "/v1 endpoints have no drop-in replacement" in result.stderr
    assert "old-config.json" not in result.stderr
    assert not sub_instance.exists()

    for i, legacy_args in enumerate([[], ["--help"]]):
        case_dir = tmp_path / f"serve_{i}"
        case_dir.mkdir()
        instance = case_dir / "old API instance"
        capsys.readouterr()
        with monkeypatch.context() as mp:
            mp.setenv("HOME", str(case_dir))
            mp.setenv("USERPROFILE", str(case_dir))
            mp.setattr(sys, "argv", ["nanobot", "--home", str(instance), "serve", *legacy_args])
            with pytest.raises(SystemExit) as exc:
                entry.main()
        captured = capsys.readouterr()
        assert exc.value.code == 2, f"legacy_args={legacy_args!r}: {captured.err}"
        assert captured.out == "", f"legacy_args={legacy_args!r}"
        assert "'nanobot serve' has been removed" in captured.err, f"legacy_args={legacy_args!r}"
        assert "'nanobot webui'" in captured.err, f"legacy_args={legacy_args!r}"
        assert "/v1 endpoints have no drop-in replacement" in captured.err, f"legacy_args={legacy_args!r}"
        assert not instance.exists(), f"legacy_args={legacy_args!r}"


def test_home_paths_data_root_and_channel_state_probes(tmp_path):
    from nanobot.channels.linear import state as linear
    from nanobot.channels.weixin import state as weixin
    from nanobot.channels.whatsapp import state as whatsapp
    from nanobot.config.paths import get_data_dir

    paths_dir = tmp_path / "paths"
    paths_dir.mkdir()
    instance_home.set_home_path(paths_dir)
    assert loader.get_config_path() == paths_dir / "config.json"
    assert Config().workspace_path == paths_dir / "workspace"
    assert get_media_dir() == paths_dir / "media"
    assert get_cli_history_path() == paths_dir / "history" / "cli_history"
    config = Config()
    config.agents.defaults.workspace = str(paths_dir / "custom")
    loader.save_config(config)
    assert loader.load_config().workspace_path == paths_dir / "custom"

    _reset_home_state()
    bind_dir = tmp_path / "bind"
    bind_dir.mkdir()
    home = bind_dir / "instance"
    external = bind_dir / "settings" / "profile.json"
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

    _reset_home_state()
    probes_dir = tmp_path / "probes"
    probes_dir.mkdir()
    shared, probe_home = probes_dir / "shared", probes_dir / "home"
    loader.set_config_path(shared / "config.json")
    for root in (shared, probe_home):
        instance_home.set_home_path(None if root == shared else probe_home)
        assert not any(probe.local_state_present({}) for probe in (linear, weixin, whatsapp))
        assert not root.exists()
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

    other = probes_dir / "other"
    instance_home.set_home_path(other)
    assert not any(probe.local_state_present({}) for probe in (linear, weixin, whatsapp))
    assert not other.exists()
    assert whatsapp.local_state_present({"databasePath": str(db)})
    assert weixin.local_state_present({"stateDir": str(account.parent)})


def test_gateway_instance_home_and_selector_propagation(tmp_path, monkeypatch):
    import shlex

    from nanobot.cli import webui_support
    from nanobot.cli.webui_support import _gateway_instance_command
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

    _reset_home_state()
    sel_dir = tmp_path / "selectors"
    sel_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(webui_support.shutil, "which", lambda name: "/usr/local/bin/nanobot" if name == "nanobot" else None)
        mp.setenv("USERPROFILE", str(sel_dir))
        mp.setenv("HOME", str(sel_dir))
        sel_home = sel_dir / "home with spaces"
        instance_home.set_home_path(sel_home)
        plain = GatewayInstance.resolve(config_path=sel_home / "config.json")
        external = Path.home() / ".nanobot" / "config.json"
        project = sel_dir / "project"
        overridden = GatewayInstance.resolve(config_path=external, workspace=str(project))
        assert overridden.paths == plain.paths
        assert overridden.paths.state_path == sel_home / "run" / "gateway.json"
        assert overridden.paths.log_path == sel_home / "logs" / "gateway.log"
        opts = overridden.start_options(port=1234)
        assert opts.config_path == str(external)
        assert opts.workspace == str(project)
        cmd = _gateway_instance_command("stop", config_path=external, workspace=str(project))
        assert shlex.split(cmd) == ["nanobot", "--home", str(sel_home), "gateway", "stop"]
