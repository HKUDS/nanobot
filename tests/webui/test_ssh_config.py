import asyncio
import json
import subprocess
from contextlib import contextmanager

import pytest

from nanobot.webui.remote_instances import RemoteInstances
from nanobot.webui.remote_ssh import RemoteError, RemoteProfile, ssh_arguments
from nanobot.webui.ssh_config import discover_hosts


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
    # Host names, quotes, equals, multiple aliases, patterns, and redaction of sensitive directives.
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

    # Recursive includes are sorted relative to .ssh root and deduplicated across cycles.
    with _isolated_ssh_home(tmp_path, monkeypatch, "includes") as folder:
        (folder / "hosts").mkdir()
        (folder / "config").write_text('Include "hosts/*.conf"\nHost final\n')
        (folder / "hosts" / "b.conf").write_text("Host second\nInclude config\n")
        (folder / "hosts" / "a.conf").write_text("Host first\nInclude hosts/b.conf\n")
        result = discover_hosts(str(folder / "config"))
        assert [host["host"] for host in result["hosts"]] == ["first", "second", "final"]
        assert len(result["files"]) == 3
        assert not result["incomplete"]

    # Default ~/.ssh/config is found without pinning a custom ssh_config path.
    with _isolated_ssh_home(tmp_path, monkeypatch, "default") as folder:
        (folder / "config").write_text("Host default-test\n  Port 2222\n")
        result = discover_hosts()
        host = next(host for host in result["hosts"] if host["host"] == "default-test")
        assert host["ssh_config"] == ""
        assert host["source"] == str(folder / "config")

    # Discovery never executes Match exec or ProxyCommand directives.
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
    # Unresolvable includes and invalid lines mark incomplete without hiding other hosts.
    with _isolated_ssh_home(tmp_path, monkeypatch, "partial") as folder:
        config = folder / "config"
        config.write_text('Host ok\nInclude ${UNSET}/config %h.conf\nHost "unterminated\nHost good\n')
        result = discover_hosts(str(config))
        assert [host["host"] for host in result["hosts"]] == ["ok", "good"]
        assert result["incomplete"]

    # Unreadable (invalid UTF-8) or oversized custom config raises explicit error.
    for label, contents in (("invalid-utf8", b"\xff"), ("oversized", b"x" * 262145)):
        with _isolated_ssh_home(tmp_path, monkeypatch, f"bad_{label}") as folder:
            path = folder / "config"
            path.write_bytes(contents)
            with pytest.raises(RemoteError, match="ssh_config_unreadable"):
                discover_hosts(str(path))

    # Missing explicit config is not silently treated as empty.
    with _isolated_ssh_home(tmp_path, monkeypatch, "missing") as folder:
        with pytest.raises(RemoteError, match="local_file_not_found"):
            discover_hosts(str(folder / "missing"))

    # Host count limit is bounded at 200 and reported.
    with _isolated_ssh_home(tmp_path, monkeypatch, "host_limit") as folder:
        config = folder / "config"
        config.write_text("\n".join(f"Host host-{n}" for n in range(250)))
        result = discover_hosts(str(config))
        assert len(result["hosts"]) == 200
        assert result["incomplete"]

    # Include read budget is bounded and reported while still reading trailing root hosts.
    with _isolated_ssh_home(tmp_path, monkeypatch, "include_budget") as folder:
        config = folder / "config"
        config.write_text("Include large-*\nHost final\n")
        for index in range(6):
            (folder / f"large-{index}").write_text(f"Host host-{index}\n#" + "x" * 250000)
        result = discover_hosts(str(config))
        assert result["incomplete"]
        assert len(result["files"]) == 5
        assert result["hosts"][-1]["host"] == "final"

    # Invalid paths are rejected before reading.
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
        # This controlled fixture has no Match exec; -G makes no network connections.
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
