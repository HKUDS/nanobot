"""The gateway owns the selected ports from allocation through actual serving."""

import errno
import json
import socket
import subprocess
import sys
import time
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from nanobot.gateway.home_endpoints import ListenerSpec, reserve_home_endpoints

HOST = "127.0.0.1"


def _listener():
    sock = socket.socket()
    sock.bind((HOST, 0))
    sock.listen()
    return sock


@pytest.mark.parametrize("busy_role", ["health", "webui"])
def test_only_conflicting_port_falls_back_and_sticks(tmp_path, busy_role):
    path = tmp_path / "ports.json"
    with closing(_listener()) as busy, closing(_listener()) as free:
        busy_port, free_port = busy.getsockname()[1], free.getsockname()[1]
        free.close()
        specs = {
            role: ListenerSpec(HOST, busy_port if role == busy_role else free_port)
            for role in ("health", "webui")
        }
        with reserve_home_endpoints(path, **specs) as first:
            chosen = {role: getattr(first, role).getsockname()[1] for role in specs}
            assert busy_port not in chosen.values()
            assert free_port in chosen.values()
            for port in chosen.values():
                with closing(socket.socket()) as competitor, pytest.raises(OSError):
                    competitor.bind((HOST, port))
            first.remember_ports(path)
        assert json.loads(path.read_text()) == chosen
        with reserve_home_endpoints(path, **specs) as second:
            assert {role: getattr(second, role).getsockname()[1] for role in specs} == chosen


@pytest.mark.parametrize("busy_role", ["health", "webui"])
def test_pin_conflict_fails_and_releases_other_socket(tmp_path, busy_role):
    with closing(_listener()) as busy, closing(_listener()) as free:
        free_port = free.getsockname()[1]
        free.close()
        specs = {
            role: ListenerSpec(HOST, busy.getsockname()[1] if role == busy_role else free_port, pinned=True)
            for role in ("health", "webui")
        }
        with pytest.raises(OSError), reserve_home_endpoints(tmp_path / "ports.json", **specs):
            pytest.fail("must not move a pinned port")
        with closing(socket.socket()) as competitor:
            competitor.bind((HOST, free_port))


def test_invalid_bind_is_not_treated_as_a_port_conflict(tmp_path):
    with pytest.raises(OSError) as exc, reserve_home_endpoints(
        tmp_path / "ports.json", health=ListenerSpec("192.0.2.17", 12345), webui=None,
    ):
        pytest.fail("must not hide a bad address")
    assert exc.value.errno in (errno.EADDRNOTAVAIL, 10049)


def test_gateway_child_serves_on_its_published_sockets(tmp_path, monkeypatch):
    from nanobot.gateway.runtime import GatewayRuntime, GatewayRuntimePaths
    from nanobot.update_profiles import inspect_profiles

    # Keep the installation inventory as well as the config/workspace private.
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    home = tmp_path / "gateway home"
    home.mkdir()
    runtime = GatewayRuntime(paths=GatewayRuntimePaths.for_instance(data_dir=home))
    config_path = home / "config.json"
    with closing(_listener()) as foreign_health, closing(_listener()) as foreign_webui:
        occupied = {foreign_health.getsockname()[1], foreign_webui.getsockname()[1]}
        config = json.dumps({
            "gateway": {"port": foreign_health.getsockname()[1], "heartbeat": {"enabled": False}},
            "agents": {"defaults": {"workspace": str(home / "workspace"), "dream": {"enabled": False}}},
            "channels": {"websocket": {"port": foreign_webui.getsockname()[1], "tokenIssueSecret": "test-only"}},
        })
        config_path.write_text(config, encoding="utf-8")
        log = tmp_path / "child.log"
        with log.open("wb") as output:
            child = subprocess.Popen([
                sys.executable, "-B", "-m", "nanobot", "--home", str(home), "gateway", "--foreground",
                "--port", str(foreign_health.getsockname()[1]), "--auto-gateway-port",
            ], cwd=Path(__file__).resolve().parents[2], stdout=output, stderr=subprocess.STDOUT)
        try:
            deadline = time.monotonic() + 30
            endpoint = None
            while time.monotonic() < deadline and child.poll() is None:
                endpoint = runtime.wait_for_home_webui(timeout_s=0.2)
                if endpoint is not None:
                    break
                time.sleep(0.05)
            assert endpoint is not None, log.read_text(encoding="utf-8", errors="replace")
            assert endpoint.host == endpoint.health_host == HOST
            assert len(occupied | {endpoint.port, endpoint.health_port}) == 4
            status = runtime.status()
            assert status.ready and status.port == endpoint.health_port and status.webui_port == endpoint.port
            profiles = inspect_profiles(sys.prefix)
            assert len(profiles) == 1 and profiles[0].receipt.port == endpoint.health_port
            with closing(HTTPConnection(HOST, endpoint.port, timeout=2)) as http:
                http.request("GET", "/webui/bootstrap", headers={"X-Nanobot-Auth": "test-only"})
                response = http.getresponse()
                assert response.status == 200
                assert urlsplit(json.loads(response.read())["ws_url"]).port == endpoint.port
            assert config_path.read_text(encoding="utf-8") == config
            # The foreign processes never even received a probe at their ports.
            for foreign in (foreign_health, foreign_webui):
                foreign.setblocking(False)
                with pytest.raises(BlockingIOError):
                    foreign.accept()
        finally:
            if runtime.status().running:
                runtime.stop(timeout_s=5)
            if child.poll() is None:
                child.terminate()
            child.wait(timeout=10)
