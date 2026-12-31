import asyncio
import getpass
import json
import os
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.webui import remote_discovery, remote_ssh
from nanobot.webui.remote_instances import RemoteInstances
from nanobot.webui.remote_ssh import RemoteError, RemoteProfile, ssh_arguments
from nanobot.webui.ssh_config import discover_hosts

if sys.platform != "win32":
    import pwd


@pytest.fixture(autouse=True)
def local_probe_user(monkeypatch):
    monkeypatch.setattr(getpass, "getuser", lambda: "probe-user")


def locate(monkeypatch, capsys, path, units="", properties=""):
    calls = []

    def systemctl(args, **kwargs):
        calls.append(args)
        assert args[0] == "systemctl" and "sudo" not in args
        assert kwargs["timeout"] == 2
        return SimpleNamespace(returncode=0, stdout=units if "list-units" in args else properties)

    monkeypatch.setattr(sys, "argv", ["locate", str(path)])
    monkeypatch.setattr(subprocess, "run", systemctl)
    exec(remote_discovery._LOCATE, {})
    result = json.loads(capsys.readouterr().out.split("NANOBOT_REMOTE:")[1])
    assert "model-secret" not in json.dumps(result)
    return result, calls


def test_default_config_found_without_reading_contents(tmp_path, monkeypatch, capsys):
    path = tmp_path / "config.json"
    path.write_text("model-secret")
    result, calls = locate(monkeypatch, capsys, path)
    assert result["candidates"] == [{"config_path": str(path), "runtime_user": "", "service": ""}]
    assert len(calls) == 1


@pytest.mark.skipif(sys.platform == "win32", reason="systemd account discovery targets Unix servers")
def test_service_account_and_private_path_are_offered_without_sudo(tmp_path, monkeypatch, capsys):
    path = tmp_path / ".nanobot/config.json"
    original_stat = Path.stat

    def stat(self, *args, **kwargs):
        if self == path:
            raise PermissionError
        return original_stat(self, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", stat)
    monkeypatch.setattr(pwd, "getpwnam", lambda name: SimpleNamespace(pw_dir=str(tmp_path)))
    result, calls = locate(monkeypatch, capsys, tmp_path / "missing.json",
                           "nanobot-team.service loaded active running\n",
                           "Id=nanobot-team.service\nUser=nanobot\nWorkingDirectory=/opt/nanobot\nExecStart=/opt/nanobot/bin/nanobot gateway\n")
    assert result["candidates"] == [{"config_path": str(path), "runtime_user": "nanobot", "service": "nanobot-team.service"}]
    assert len(calls) == 2


@pytest.mark.skipif(sys.platform == "win32", reason="systemd account discovery targets Unix servers")
def test_multiple_configs_and_custom_service_path(tmp_path, monkeypatch, capsys):
    default = tmp_path / "default.json"
    custom = tmp_path / "custom config.json"
    default.touch()
    custom.touch()
    user = pwd.getpwuid(os.getuid()).pw_name
    result, _ = locate(monkeypatch, capsys, default, "nanobot.service loaded active running\n",
                       f'Id=nanobot.service\nUser={user}\nWorkingDirectory={tmp_path}\nExecStart=nanobot gateway --config "custom config.json"\n')
    assert [item["config_path"] for item in result["candidates"]] == [str(default), str(custom)]
    assert all(not item["runtime_user"] for item in result["candidates"])


def test_unavailable_systemctl_keeps_default_result(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["locate", str(tmp_path / "absent")])
    monkeypatch.setattr(subprocess, "run", MagicMock(side_effect=FileNotFoundError))
    exec(remote_discovery._LOCATE, {})
    result = json.loads(capsys.readouterr().out.split("NANOBOT_REMOTE:")[1])
    assert result["candidates"] == []
    assert result["incomplete"] is True


async def test_inspection_uses_login_user_and_strips_unexpected_data(monkeypatch):
    check = AsyncMock(return_value={"hostname": "server", "candidates": [{
        "config_path": "/srv/bot/config.json", "runtime_user": "nanobot", "service": "nanobot.service", "secret": "model-secret",
    }], "incomplete": False, "secret": "model-secret"})
    monkeypatch.setattr(remote_discovery, "run_check", check)
    result = await remote_discovery.inspect(RemoteProfile(name="Test", host="server", runtime_user="root"))
    assert check.call_args.args[0].runtime_user == ""
    assert "model-secret" not in json.dumps(result)


@pytest.mark.parametrize("result", [
    {"hostname": "server", "candidates": [{"config_path": "/tmp/x\n", "runtime_user": ""}], "incomplete": False},
    {"hostname": "server", "candidates": [{"config_path": "/tmp/x", "runtime_user": "-root"}], "incomplete": False},
    {"hostname": "server", "candidates": [{}] * 9, "incomplete": False},
    {"hostname": "server", "candidates": "bad", "incomplete": False},
])
async def test_malformed_inspection_is_rejected(monkeypatch, result):
    monkeypatch.setattr(remote_discovery, "run_check", AsyncMock(return_value=result))
    with pytest.raises(RemoteError, match="probe_failed"):
        await remote_discovery.inspect(RemoteProfile(name="Test", host="server"))


async def test_inspection_reuses_host_verification_without_opening_tunnel(tmp_path, monkeypatch):
    manager = RemoteInstances(tmp_path)
    key = (await manager.action("save", {"profile": {"name": "Test", "host": "server"}}))["id"]
    check = AsyncMock(side_effect=RemoteError("host_key_unknown"))
    monkeypatch.setattr(remote_discovery, "inspect", check)
    with pytest.raises(RemoteError, match="host_key_unknown"):
        await manager.action("inspect", {"id": key})
    assert key in manager._unknown_hosts
    assert not manager.connections
    check.side_effect = None
    check.return_value = {"hostname": "server", "candidates": [], "incomplete": False}
    before = manager.path.read_bytes()
    assert (await manager.action("inspect", {"id": key}))["candidates"] == []
    assert manager.path.read_bytes() == before


async def test_cancelled_inspection_reaps_remote_process(monkeypatch):
    process = MagicMock(returncode=None)
    process.communicate = AsyncMock(side_effect=asyncio.CancelledError)
    process.wait = AsyncMock(return_value=0)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=process))
    with pytest.raises(asyncio.CancelledError):
        await remote_discovery.inspect(RemoteProfile(name="Test", host="server"))
    process.terminate.assert_called_once()


@pytest.mark.parametrize(("message", "code"), [
    (b"kex_exchange_identification: Connection closed by remote host", "ssh_connection_closed"),
    (b"Connection reset by peer", "ssh_connection_closed"),
    (b"connect to host server port 22: Connection refused", "ssh_refused"),
    (b"Could not resolve hostname server", "ssh_host_not_found"),
    (b"Too many authentication failures", "ssh_too_many_keys"),
])
def test_setup_errors_are_actionable_without_leaking_server_output(message, code):
    assert remote_ssh.ssh_error(message) == code


@pytest.fixture
def ssh_home(tmp_path, monkeypatch):
    monkeypatch.setattr("pathlib.Path.home", lambda: tmp_path)
    folder = tmp_path / ".ssh"
    folder.mkdir()
    return folder


@contextmanager
def _isolated_ssh_home(tmp_path, monkeypatch, name):
    case_root = tmp_path / name
    folder = case_root / ".ssh"
    folder.mkdir(parents=True)
    with monkeypatch.context() as mp:
        mp.setattr("pathlib.Path.home", lambda: case_root)
        yield folder


def test_discover_hosts_parsing_includes_defaults_and_safety(tmp_path, monkeypatch):
    with _isolated_ssh_home(tmp_path, monkeypatch, "parsing") as folder:
        config = folder / "config"
        config.write_text('''# Host ignored
Host=one two "three" # comment
  HostName not-returned.example
  IdentityFile private-key-not-returned
Host * !excluded jump? [ab]bad -unsafe one
Host TWO
Host ipv6:alias
''')
        result = discover_hosts(str(config))
        assert [host["host"] for host in result["hosts"]] == ["one", "two", "three", "ipv6:alias"]
        assert {host["ssh_config"] for host in result["hosts"]} == {str(config)}
        assert "private-key-not-returned" not in json.dumps(result)
        assert "not-returned.example" not in json.dumps(result)

    with _isolated_ssh_home(tmp_path, monkeypatch, "includes") as folder:
        (folder / "hosts").mkdir()
        (folder / "config").write_text('Include "hosts/*.conf"\nHost final\n')
        (folder / "hosts" / "b.conf").write_text("Host second\nInclude config\n")
        (folder / "hosts" / "a.conf").write_text("Host first\nInclude hosts/b.conf\n")
        result = discover_hosts(str(folder / "config"))
        assert [host["host"] for host in result["hosts"]] == ["first", "second", "final"]
        assert len(result["files"]) == 3
        assert not result["incomplete"]

    with _isolated_ssh_home(tmp_path, monkeypatch, "default") as folder:
        (folder / "config").write_text("Host default-test\n  Port 2222\n")
        result = discover_hosts()
        host = next(host for host in result["hosts"] if host["host"] == "default-test")
        assert host["ssh_config"] == ""
        assert host["source"] == str(folder / "config")

    with _isolated_ssh_home(tmp_path, monkeypatch, "safety") as folder:
        with monkeypatch.context() as mp:
            def forbidden(*args, **kwargs):
                pytest.fail("Discovery must not execute anything")

            mp.setattr(subprocess, "run", forbidden)
            mp.setattr(subprocess, "Popen", forbidden)
            mp.setattr(asyncio, "create_subprocess_exec", forbidden)
            config = folder / "config"
            config.write_text('Host safe\n Match exec "touch dangerous"\nProxyCommand command-not-returned\n')
            assert [host["host"] for host in discover_hosts(str(config))["hosts"]] == ["safe"]


def test_discover_hosts_errors_validation_and_limits(tmp_path, monkeypatch):
    with _isolated_ssh_home(tmp_path, monkeypatch, "partial") as folder:
        config = folder / "config"
        config.write_text('Host ok\nInclude ${UNSET}/config %h.conf\nHost "unterminated\nHost good\n')
        result = discover_hosts(str(config))
        assert [host["host"] for host in result["hosts"]] == ["ok", "good"]
        assert result["incomplete"]

    for label, contents in (("invalid-utf8", b"\xff"), ("oversized", b"x" * 262145)):
        with _isolated_ssh_home(tmp_path, monkeypatch, f"bad_{label}") as folder:
            path = folder / "config"
            path.write_bytes(contents)
            with pytest.raises(RemoteError, match="ssh_config_unreadable"):
                discover_hosts(str(path))

    with _isolated_ssh_home(tmp_path, monkeypatch, "missing") as folder:
        with pytest.raises(RemoteError, match="local_file_not_found"):
            discover_hosts(str(folder / "missing"))

    with _isolated_ssh_home(tmp_path, monkeypatch, "host_limit") as folder:
        config = folder / "config"
        config.write_text("\n".join(f"Host host-{n}" for n in range(250)))
        result = discover_hosts(str(config))
        assert len(result["hosts"]) == 200
        assert result["incomplete"]

    with _isolated_ssh_home(tmp_path, monkeypatch, "include_budget") as folder:
        config = folder / "config"
        config.write_text("Include large-*\nHost final\n")
        for index in range(6):
            (folder / f"large-{index}").write_text(f"Host host-{index}\n#" + "x" * 250000)
        result = discover_hosts(str(config))
        assert result["incomplete"]
        assert len(result["files"]) == 5
        assert result["hosts"][-1]["host"] == "final"

    for path in ("\nsecret", "\x00bad", "x" * 2049):
        with pytest.raises(RemoteError, match="invalid_profile"):
            discover_hosts(path)


def test_system_ssh_inherits_config_port_user_and_identity(ssh_home):
    config = ssh_home / "config"
    config.write_text(
        "Host example-test\n HostName 192.0.2.10\n User tester\n Port 2222\n"
        " IdentityFile /tmp/test-key\n RemoteCommand tmux attach\n RequestTTY force\n"
    )
    for override, expected in ((None, "2222"), (2200, "2200")):
        profile = RemoteProfile(name="Test", host="example-test", ssh_config=str(config), port=override)
        result = subprocess.run([*ssh_arguments(profile), "-G", profile.host],
                                capture_output=True, text=True, check=True)
        settings = dict(line.split(" ", 1) for line in result.stdout.splitlines() if " " in line)
        assert settings["port"] == expected, f"override={override!r}"
        assert settings["user"] == "tester"
        assert settings["identityfile"] == "/tmp/test-key"
        assert settings.get("remotecommand", "none") == "none"
        assert settings["requesttty"] == "false"


async def test_manager_discovery_does_not_save_profiles_or_connect(ssh_home):
    config = ssh_home / "config"
    config.write_text("Host one\n")
    manager = RemoteInstances(ssh_home / "webui")
    result = await manager.action("discover", {"ssh_config": str(config)})
    assert result["hosts"][0]["host"] == "one"
    assert not manager.path.exists()
    assert not manager.connections
