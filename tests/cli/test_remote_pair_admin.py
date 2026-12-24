import http.client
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
    for idx, answer in enumerate(("n\n", "\n", "")):
        with monkeypatch.context() as mp:
            protected = _setup_protected(mp, tmp_path / f"decline_{idx}")
            result = CliRunner().invoke(remote.app, protected.args, input=answer)
            assert result.exit_code in (0, 1), (answer, result.output)
            assert "Continue as server administrator?" in result.output, answer
            protected.run.assert_not_called()
            protected.authorize.assert_not_called()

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

    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "sudo_nonzero")
        protected.run.return_value.returncode = 1
        result = CliRunner().invoke(remote.app, protected.args, input="y\n")
        assert result.exit_code == 1, result.output
        assert "Pairing did not finish" in result.output
        assert "get a new command if it has expired" in result.output
        protected.authorize.assert_not_called()

    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "sudo_error")
        protected.run.side_effect = subprocess.SubprocessError()
        result = CliRunner().invoke(remote.app, protected.args, input="y\n")
        assert result.exit_code == 1, result.output
        protected.authorize.assert_not_called()


def test_errors_and_invalid_requests_never_offer_sudo(tmp_path, monkeypatch):
    from nanobot.webui import remote_pairing

    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "other_error")
        protected.metadata.side_effect = RemoteError("pair_webui_auth_required")
        result = CliRunner().invoke(remote.app, protected.args)
        assert result.exit_code == 1, result.output
        assert "Continue as server administrator?" not in result.output
        protected.run.assert_not_called()

    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "invalid_request")
        result = CliRunner().invoke(remote.app, ["pair", "not-a-request", "--config", str(protected.config)])
        assert result.exit_code == 1, result.output
        protected.metadata.assert_not_called()
        protected.run.assert_not_called()

    with monkeypatch.context() as mp:
        protected = _setup_protected(mp, tmp_path / "expired_request")
        now = remote_pairing.time.time()
        mp.setattr(remote_pairing.time, "time", lambda: now + 601)
        result = CliRunner().invoke(remote.app, protected.args)
        assert result.exit_code == 1, result.output
        assert "pair_expired" in result.output
        protected.run.assert_not_called()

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


@pytest.mark.parametrize(
    ("uid", "sudo_user", "expected"),
    [(1001, "other", "ubuntu"), (0, "ubuntu", "ubuntu"),
     (0, "missing", None), (0, "nanobot", None), (0, "root", None)],
)
def test_pair_suggests_existing_login_account(monkeypatch, uid, sudo_user, expected):
    pwd = pytest.importorskip("pwd")
    monkeypatch.setattr(remote, "_cloud_ssh_user", lambda: None)
    users = [SimpleNamespace(pw_name=name, pw_uid=user_uid, pw_shell=shell) for name, user_uid, shell in
             [("root", 0, "/bin/bash"), ("ubuntu", 1001, "/bin/bash"),
              ("other", 1002, "/bin/bash"), ("nanobot", 1003, "/usr/sbin/nologin")]]
    monkeypatch.setattr(remote.os, "getuid", lambda: uid)
    monkeypatch.setattr(pwd, "getpwuid", lambda _: users[1] if uid else users[0])
    monkeypatch.setattr(pwd, "getpwall", lambda: users)
    monkeypatch.setenv("SUDO_USER", sudo_user)
    assert remote._default_ssh_user() == expected


@pytest.mark.parametrize("configured, expected", [
    ("ubuntu", "ubuntu"), ("lighthouse", "lighthouse"), ("root", None),
    ("nanobot", None), ("missing", None), ("ubuntu\nlighthouse", None), (None, None),
])
def test_root_cloud_console_uses_only_an_existing_regular_cloud_account(monkeypatch, configured, expected):
    pwd = pytest.importorskip("pwd")
    monkeypatch.setattr(remote.os, "getuid", lambda: 0)
    monkeypatch.setattr(pwd, "getpwuid", lambda _: SimpleNamespace(pw_uid=0, pw_name="root"))
    monkeypatch.delenv("SUDO_USER", raising=False)
    monkeypatch.setattr(remote, "_ssh_login_users", lambda: ["lighthouse", "ubuntu"])
    monkeypatch.setattr(remote, "_cloud_ssh_user", lambda: configured)
    assert remote._default_ssh_user() == expected


@pytest.mark.parametrize("uid,sudo_user,users,expected", [
    (1001, "", ["deploy", "ubuntu"], "deploy"),
    (0, "deploy", ["deploy", "ubuntu"], "deploy"),
    (0, "", ["deploy"], "deploy"), (0, "", [], None),
])
def test_known_login_and_single_account_do_not_need_cloud_lookup(monkeypatch, uid, sudo_user, users, expected):
    pwd = pytest.importorskip("pwd")
    monkeypatch.setattr(remote.os, "getuid", lambda: uid)
    monkeypatch.setattr(pwd, "getpwuid", lambda _: SimpleNamespace(pw_uid=uid, pw_name="deploy" if uid else "root"))
    monkeypatch.setenv("SUDO_USER", sudo_user)
    monkeypatch.setattr(remote, "_ssh_login_users", lambda: users)
    lookup = Mock(side_effect=AssertionError("unnecessary cloud lookup"))
    monkeypatch.setattr(remote, "_cloud_ssh_user", lookup)
    assert remote._default_ssh_user() == expected
    lookup.assert_not_called()


def test_cloud_lookup_reads_only_the_configured_username_with_a_timeout(monkeypatch):
    monkeypatch.setattr(remote.shutil, "which", lambda _: "/usr/bin/cloud-init")
    run = Mock(return_value=SimpleNamespace(returncode=0, stdout="ubuntu\n"))
    monkeypatch.setattr(remote.subprocess, "run", run)
    assert remote._cloud_ssh_user() == "ubuntu"
    run.assert_called_once_with(["/usr/bin/cloud-init", "query", "system_info.default_user.name"],
                                capture_output=True, text=True, timeout=2, check=False)


@pytest.mark.parametrize("failure", [OSError(), UnicodeError(), subprocess.TimeoutExpired("cloud-init", 2)])
def test_unavailable_cloud_data_keeps_the_account_picker(monkeypatch, failure):
    monkeypatch.setattr(remote.shutil, "which", lambda _: "/usr/bin/cloud-init")
    monkeypatch.setattr(remote.subprocess, "run", Mock(side_effect=failure))
    assert remote._cloud_ssh_user() is None


def test_failed_cloud_query_does_not_use_error_output_as_an_account(monkeypatch):
    monkeypatch.setattr(remote.shutil, "which", lambda _: "/usr/bin/cloud-init")
    monkeypatch.setattr(remote.subprocess, "run", Mock(return_value=SimpleNamespace(returncode=1, stdout="ubuntu")))
    assert remote._cloud_ssh_user() is None


def test_missing_cloud_init_does_not_run_an_external_command(monkeypatch):
    monkeypatch.setattr(remote.shutil, "which", lambda _: None)
    run = Mock()
    monkeypatch.setattr(remote.subprocess, "run", run)
    assert remote._cloud_ssh_user() is None
    run.assert_not_called()


@pytest.mark.parametrize(("connection", "expected"), [
    ("1.1.1.1 50000 8.8.8.8 22", "8.8.8.8"),
    ("1.1.1.1 50000 10.0.0.8 22", ""),
    ("1.1.1.1 50000 127.0.0.1 22", ""),
    ("1.1.1.1 50000 not-an-ip 22", ""), ("", ""),
])
def test_only_global_ssh_server_address_can_be_suggested(monkeypatch, connection, expected):
    monkeypatch.setenv("SSH_CONNECTION", connection)
    monkeypatch.setattr(remote, "_tencent_public_host", lambda: "")
    assert remote._default_host() == expected


@pytest.fixture
def metadata(monkeypatch):
    monkeypatch.setattr(remote.sys, "platform", "linux")
    monkeypatch.setattr(Path, "read_text", lambda _: "Tencent Cloud\n")
    response = Mock(status=200)
    response.read.return_value = b"43.156.243.141\n"
    connection = Mock()
    connection.getresponse.return_value = response
    factory = Mock(return_value=connection)
    monkeypatch.setattr(remote.http.client, "HTTPConnection", factory)
    return factory, connection, response


def test_tencent_uses_only_fixed_public_address_field(metadata, monkeypatch):
    factory, connection, response = metadata
    monkeypatch.setenv("HTTP_PROXY", "http://proxy.invalid:8888")
    assert remote._tencent_public_host() == "43.156.243.141"
    factory.assert_called_once_with("169.254.0.23", timeout=1)
    connection.request.assert_called_once_with("GET", "/latest/meta-data/public-ipv4",
                                              headers={"Host": "metadata.tencentyun.com"})
    response.read.assert_called_once_with(64)
    connection.close.assert_called_once()


@pytest.mark.parametrize("vendor", ["Amazon EC2", "Google", "QEMU", "", "Tencent Cloud impostor"])
def test_other_machines_do_not_probe_metadata(metadata, monkeypatch, vendor):
    factory, _, _ = metadata
    monkeypatch.setattr(Path, "read_text", lambda _: vendor)
    assert remote._tencent_public_host() == ""
    factory.assert_not_called()


@pytest.mark.parametrize("platform", ["darwin", "win32"])
def test_non_linux_never_probes(metadata, monkeypatch, platform):
    factory, _, _ = metadata
    monkeypatch.setattr(remote.sys, "platform", platform)
    assert remote._tencent_public_host() == ""
    factory.assert_not_called()


@pytest.mark.parametrize("error", [PermissionError(), FileNotFoundError(), UnicodeError()])
def test_unreadable_machine_identity_falls_back(metadata, monkeypatch, error):
    factory, _, _ = metadata
    monkeypatch.setattr(Path, "read_text", Mock(side_effect=error))
    assert remote._tencent_public_host() == ""
    factory.assert_not_called()


@pytest.mark.parametrize("value", [b"10.0.0.8", b"127.0.0.1", b"169.254.0.23", b"100.64.0.1",
    b"0.0.0.0", b"224.0.0.1", b"255.255.255.255", b"::1", b"2606:4700::1111",
    b"8.8.8.8\n1.1.1.1", b"host.example", b"", b"\xff", b"x" * 64,
    b"8.8.8.8" + b" " * 57, b"{\"credentials\":\"never-used\"}"])
def test_only_one_bounded_global_ipv4_is_accepted(metadata, value):
    _, connection, response = metadata
    response.read.return_value = value
    assert remote._tencent_public_host() == ""
    connection.close.assert_called_once()


@pytest.mark.parametrize("status", [301, 302, 401, 403, 404, 500])
def test_redirects_and_errors_are_not_followed(metadata, status):
    _, connection, response = metadata
    response.status = status
    assert remote._tencent_public_host() == ""
    response.read.assert_not_called()
    assert connection.request.call_count == 1
    connection.close.assert_called_once()


@pytest.mark.parametrize("error", [TimeoutError(), ConnectionRefusedError(), http.client.HTTPException()])
def test_failed_lookup_falls_back_and_closes_connection(metadata, error):
    _, connection, _ = metadata
    connection.getresponse.side_effect = error
    assert remote._tencent_public_host() == ""
    connection.close.assert_called_once()


@pytest.mark.parametrize("ssh_connection", ["", "proxy 50000 10.0.0.8 22", "invalid",
                                           "proxy 50000 224.0.0.1 22"])
def test_cloud_console_without_public_ssh_address_uses_instance_metadata(metadata, monkeypatch, ssh_connection):
    monkeypatch.setenv("SSH_CONNECTION", ssh_connection)
    assert remote._default_host() == "43.156.243.141"


def test_public_ssh_address_takes_precedence(metadata, monkeypatch):
    factory, _, _ = metadata
    monkeypatch.setenv("SSH_CONNECTION", "1.1.1.1 50000 8.8.8.8 22")
    assert remote._default_host() == "8.8.8.8"
    factory.assert_not_called()
