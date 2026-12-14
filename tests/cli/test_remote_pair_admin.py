import json
import subprocess
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from typer.testing import CliRunner

from nanobot.cli import remote
from nanobot.cli.remote import _default_ssh_user
from nanobot.webui import remote_pair_server
from nanobot.webui.remote_pairing import PairStore, read_request
from nanobot.webui.remote_ssh import RemoteError


def _setup_protected(mp: pytest.MonkeyPatch, case_dir: Path) -> SimpleNamespace:
    case_dir.mkdir(parents=True, exist_ok=True)
    request = PairStore(case_dir / "local").start()["command"].split()[-1]
    host_key = read_request(request).ssh_key
    config = case_dir / "service account" / "config.json"
    mp.setattr(remote.sys, "platform", "linux")
    mp.setattr(remote.os, "getuid", lambda: 1001, raising=False)
    mp.setattr(remote, "_default_ssh_user", lambda: "ubuntu")
    mp.setattr(remote, "_default_host", lambda: "8.8.8.8")
    mp.setattr(remote.shutil, "which", lambda _: "/usr/bin/sudo")
    original_read = Path.read_text
    mp.setattr(
        Path,
        "read_text",
        lambda path, *a, **kw: (
            host_key if path.name == "ssh_host_ed25519_key.pub" else original_read(path, *a, **kw)
        ),
    )
    metadata = Mock(side_effect=RemoteError("config_permission"))
    authorize = Mock()
    run = Mock(return_value=SimpleNamespace(returncode=0))
    mp.setattr(remote_pair_server, "metadata", metadata)
    mp.setattr(remote_pair_server, "authorize", authorize)
    mp.setattr(remote.subprocess, "run", run)
    return SimpleNamespace(
        request=request,
        config=config,
        metadata=metadata,
        authorize=authorize,
        run=run,
        args=["pair", request, "--config", str(config)],
    )


def test_admin_escalation_consent_options_and_service_discovery(tmp_path, monkeypatch):
    # Explicit admin consent keeps environment, config, and login.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "consent")
        python = str(protected.config.parent / ".venv" / "bin" / "python")
        mp.setattr(remote.sys, "executable", python)
        result = CliRunner().invoke(remote.app, protected.args, input="y\n")
        assert result.exit_code == 0, result.output
        assert "Continue as server administrator?" in result.output
        assert "File permissions will not change" in result.output
        protected.run.assert_called_once_with([
            "/usr/bin/sudo", "--", python, "-I", "-m", "nanobot",
            "remote", "pair", protected.request, "--config", str(protected.config), "--port", "22",
            "--host", "8.8.8.8", "--ssh-user", "ubuntu",
        ], check=False)
        protected.authorize.assert_not_called()

    # Explicit options survive sudo escalation.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "explicit_opts")
        result = CliRunner().invoke(
            remote.app,
            protected.args + ["--host", "server.example", "--ssh-user", "deploy", "--port", "2222"],
            input="y\n",
        )
        assert result.exit_code == 0, result.output
        argv = protected.run.call_args.args[0]
        assert argv[argv.index("--host") + 1] == "server.example"
        assert argv[argv.index("--ssh-user") + 1] == "deploy"
        assert argv[argv.index("--port") + 1] == "2222"

    # Discovered service config is carried into admin retry.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "service_discovery")
        protected.run.side_effect = [
            SimpleNamespace(stdout="NANOBOT_REMOTE:" + json.dumps({
                "hostname": "team",
                "incomplete": False,
                "candidates": [{
                    "config_path": str(protected.config),
                    "runtime_user": "nanobot",
                    "service": "nanobot-team.service",
                }],
            })),
            SimpleNamespace(returncode=0),
        ]
        result = CliRunner().invoke(remote.app, ["pair", protected.request], input="y\n")
        assert result.exit_code == 0, result.output
        argv = protected.run.call_args.args[0]
        assert argv[argv.index("--config") + 1] == str(protected.config)
        assert argv[argv.index("--ssh-user") + 1] == "ubuntu"
        assert protected.run.call_count == 2

    # Protected parent directory offers the same recovery path.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "protected_parent")
        original = Path.resolve

        def resolve(path, *args, **kwargs):
            if path == protected.config:
                raise PermissionError
            return original(path, *args, **kwargs)

        mp.setattr(Path, "resolve", resolve)
        result = CliRunner().invoke(remote.app, protected.args, input="n\n")
        assert result.exit_code == 0, result.output
        assert "Continue as server administrator?" in result.output
        protected.metadata.assert_not_called()
        protected.run.assert_not_called()


def test_admin_escalation_decline_and_sudo_failures(tmp_path, monkeypatch):
    # Decline or closed stdin never escalates.
    for idx, answer in enumerate(("n\n", "\n", "")):
        with monkeypatch.context() as mp:
            protected = _setup_protected(mp, tmp_path / f"decline_{idx}")
            result = CliRunner().invoke(remote.app, protected.args, input=answer)
            assert result.exit_code in (0, 1), (answer, result.output)
            assert "Continue as server administrator?" in result.output, answer
            protected.run.assert_not_called()
            protected.authorize.assert_not_called()

    # Missing sudo or already-root denied access offers manual recovery without recursion.
    for root in (False, True):
        with monkeypatch.context() as mp:
            protected = _setup_protected(mp, tmp_path / f"manual_recovery_{root}")
            mp.setattr(remote.os, "getuid", lambda r=root: 0 if r else 1001)
            if not root:
                mp.setattr(remote.shutil, "which", lambda _: None)
            result = CliRunner().invoke(remote.app, protected.args)
            assert result.exit_code == 1, (root, result.output)
            assert "Ask the administrator" in result.output, root
            assert "Do not make the config publicly readable" in result.output, root
            assert "Continue as server administrator?" not in result.output, root
            protected.run.assert_not_called()

    # Sudo non-zero exit keeps error and gives retry guidance.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "sudo_nonzero")
        protected.run.return_value.returncode = 1
        result = CliRunner().invoke(remote.app, protected.args, input="y\n")
        assert result.exit_code == 1, result.output
        assert "Pairing did not finish" in result.output
        assert "get a new command if it has expired" in result.output
        protected.authorize.assert_not_called()

    # Unavailable sudo subprocess fails without authorizing.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "sudo_error")
        protected.run.side_effect = subprocess.SubprocessError()
        result = CliRunner().invoke(remote.app, protected.args, input="y\n")
        assert result.exit_code == 1, result.output
        protected.authorize.assert_not_called()


def test_errors_and_invalid_requests_never_offer_sudo(tmp_path, monkeypatch):
    from nanobot.webui import remote_pairing

    # Other config errors do not offer sudo.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "other_error")
        protected.metadata.side_effect = RemoteError("pair_webui_auth_required")
        result = CliRunner().invoke(remote.app, protected.args)
        assert result.exit_code == 1, result.output
        assert "Continue as server administrator?" not in result.output
        protected.run.assert_not_called()

    # Invalid request never reads metadata or offers sudo.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "invalid_request")
        result = CliRunner().invoke(remote.app, ["pair", "not-a-request", "--config", str(protected.config)])
        assert result.exit_code == 1, result.output
        protected.metadata.assert_not_called()
        protected.run.assert_not_called()

    # Expired request never offers sudo.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "expired_request")
        now = remote_pairing.time.time()
        mp.setattr(remote_pairing.time, "time", lambda: now + 601)
        result = CliRunner().invoke(remote.app, protected.args)
        assert result.exit_code == 1, result.output
        assert "pair_expired" in result.output
        protected.run.assert_not_called()

    # Readable config still requires explicit device authorization without offering sudo.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "readable_config")
        protected.metadata.side_effect = None
        protected.metadata.return_value = {"port": 8765}
        result = CliRunner().invoke(remote.app, protected.args + ["--host", "example.com"], input="n\n")
        assert result.exit_code == 0, result.output
        assert "Authorize this computer?" in result.output
        assert "Cancelled. No device was authorized" in result.output
        assert "Continue as server administrator?" not in result.output
        protected.run.assert_not_called()
        protected.authorize.assert_not_called()


def test_host_detection_manual_fallback_and_explicit_host(tmp_path, monkeypatch):
    # Detected address skips IP prompt and identifies this server.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "detected_host")
        protected.metadata.side_effect = None
        protected.metadata.return_value = {"port": 8765}
        result = CliRunner().invoke(remote.app, protected.args, input="n\n")
        assert result.exit_code == 0, result.output
        assert "on this server (ubuntu@8.8.8.8)" in result.output
        assert "This server's public IP or hostname:" not in result.output
        assert "Could not detect" not in result.output
        protected.authorize.assert_not_called()

    # Manual fallback names this server rather than the local computer.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "manual_host")
        protected.metadata.side_effect = None
        protected.metadata.return_value = {"port": 8765}
        mp.setattr(remote, "_default_host", lambda: "")
        result = CliRunner().invoke(remote.app, protected.args, input="43.156.243.141\nn\n")
        assert result.exit_code == 0, result.output
        assert "This server's public IP or hostname:" in result.output
        assert "not your computer's IP" in result.output
        assert "on this server (ubuntu@43.156.243.141)" in result.output
        protected.authorize.assert_not_called()

    # Explicit --host skips address detection.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "explicit_host")
        protected.metadata.side_effect = None
        protected.metadata.return_value = {"port": 8765}
        detect = Mock()
        mp.setattr(remote, "_default_host", detect)
        result = CliRunner().invoke(remote.app, protected.args + ["--host", "server.example"], input="n\n")
        assert result.exit_code == 0, result.output
        assert "on this server (ubuntu@server.example)" in result.output
        detect.assert_not_called()


def test_ssh_account_and_nanobot_selection_flows(tmp_path, monkeypatch):
    # Ambiguous accounts are numbered, explained, and reprompt on invalid inputs.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "ambiguous_accounts")
        protected.metadata.side_effect = None
        protected.metadata.return_value = {"port": 8765}
        mp.setattr(remote, "_default_ssh_user", lambda: None)
        mp.setattr(remote, "_ssh_login_users", lambda: ["deploy", "ubuntu"])
        result = CliRunner().invoke(remote.app, protected.args, input="not-a-number\n0\n3\n2\nn\n")
        assert result.exit_code == 0, result.output
        assert "1. deploy" in result.output and "2. ubuntu" in result.output
        assert "not your cloud website account" in result.output
        assert "No password is needed here" in result.output
        assert "on this server (ubuntu@8.8.8.8)" in result.output
        assert "SSH login account:" not in result.output
        assert result.output.count("Choose an account number") == 4
        assert result.output.count("Please choose a number from 1 to 2") == 2
        protected.authorize.assert_not_called()

    # Account picker can be cancelled via EOF without authorizing.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "cancel_picker")
        protected.metadata.side_effect = None
        protected.metadata.return_value = {"port": 8765}
        mp.setattr(remote, "_default_ssh_user", lambda: None)
        mp.setattr(remote, "_ssh_login_users", lambda: ["deploy", "ubuntu"])
        result = CliRunner().invoke(remote.app, protected.args, input="")
        assert result.exit_code == 1, result.output
        assert "Authorize this computer?" not in result.output
        protected.authorize.assert_not_called()

    # Missing login accounts explains recovery without prompting for a name.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "no_accounts")
        protected.metadata.side_effect = None
        protected.metadata.return_value = {"port": 8765}
        mp.setattr(remote, "_default_ssh_user", lambda: None)
        mp.setattr(remote, "_ssh_login_users", lambda: [])
        result = CliRunner().invoke(remote.app, protected.args)
        assert result.exit_code == 1, result.output
        assert "No regular login account was found on this server" in result.output
        assert "No device was authorized" in result.output
        assert "Choose an account number" not in result.output
        assert "Authorize this computer?" not in result.output
        protected.authorize.assert_not_called()

    # Explicit --ssh-user skips account discovery and selection.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "explicit_account")
        protected.metadata.side_effect = None
        protected.metadata.return_value = {"port": 8765}
        choose = Mock(side_effect=AssertionError("explicit account must win"))
        mp.setattr(remote, "_choose_ssh_user", choose)
        result = CliRunner().invoke(remote.app, protected.args + ["--ssh-user", "deploy"], input="n\n")
        assert result.exit_code == 0, result.output
        assert "on this server (deploy@8.8.8.8)" in result.output
        choose.assert_not_called()
        protected.authorize.assert_not_called()

    # Multiple nanobots keep invalid choices in the selection step.
    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "multi_nanobots")
        protected.metadata.side_effect = None
        protected.metadata.return_value = {"port": 8765}
        protected.run.return_value = SimpleNamespace(stdout="NANOBOT_REMOTE:" + json.dumps({
            "hostname": "team",
            "incomplete": False,
            "candidates": [
                {"config_path": str(protected.config), "runtime_user": "nanobot", "service": "nanobot-team.service"},
                {"config_path": str(protected.config.parent / "other.json"), "runtime_user": "nanobot", "service": "other.service"},
            ],
        }))
        result = CliRunner().invoke(remote.app, ["pair", protected.request], input="0\n3\n1\nn\n")
        assert result.exit_code == 0, result.output
        assert result.output.count("Which nanobot?") == 3
        assert result.output.count("Please choose a number from 1 to 2") == 2
        protected.metadata.assert_called_once_with(protected.config)
        protected.authorize.assert_not_called()


def test_root_console_with_two_accounts_goes_straight_to_device_consent(tmp_path, monkeypatch):
    pwd = pytest.importorskip("pwd")
    protected = _setup_protected(monkeypatch, tmp_path / "root_console")
    protected.metadata.side_effect = None
    protected.metadata.return_value = {"port": 8765}
    monkeypatch.setattr(remote.os, "getuid", lambda: 0)
    monkeypatch.setattr(pwd, "getpwuid", lambda _: SimpleNamespace(pw_uid=0, pw_name="root"))
    monkeypatch.delenv("SUDO_USER", raising=False)
    monkeypatch.setattr(remote, "_ssh_login_users", lambda: ["lighthouse", "ubuntu"])
    monkeypatch.setattr(remote, "_cloud_ssh_user", lambda: "ubuntu")
    monkeypatch.setattr(remote, "_default_ssh_user", _default_ssh_user)
    result = CliRunner().invoke(remote.app, protected.args, input="n\n")
    assert result.exit_code == 0, result.output
    assert "on this server (ubuntu@8.8.8.8)" in result.output
    assert "Authorize this computer?" in result.output
    assert "SSH login account" not in result.output
    assert "Choose an account" not in result.output
    protected.authorize.assert_not_called()
