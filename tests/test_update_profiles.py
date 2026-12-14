import json
import os
import signal
import socket
import subprocess
import sys
import time
from contextlib import contextmanager, nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from nanobot.data_access import data_access
from nanobot.installation_lock import (
    InstallationBusyError,
    installation_access,
    installation_state_dir,
    pending_update_path,
)
from nanobot.release_feed import ReleaseTarget
from nanobot.releases import ReleaseArtifact
from nanobot.update_plan import InstallationSnapshot, UpdatePlans, describe_plan
from nanobot.update_profiles import (
    inspect_profiles,
    require_stopped_profiles,
    verify_restarted_profile,
)

_CHILD = """
import os, sys
from pathlib import Path
from nanobot.config.home import set_home_path
from nanobot.gateway.runtime import GatewayInstance, GatewayRuntime
from nanobot.installation_lock import installation_access
from nanobot.update_profiles import record_gateway_profile

profile, environment, marker, workspace = map(Path, sys.argv[1:])
sys.prefix = str(environment)
set_home_path(profile)
instance = GatewayInstance.resolve(config_path=profile / 'config.json')
runtime = GatewayRuntime(paths=instance.paths)
with installation_access(), runtime.foreground_instance(instance.start_options(port=18790)):
    with record_gateway_profile(instance, runtime, data_dir=profile, workspace=workspace, port=18790):
        marker.write_text(str(os.getpid()))
        sys.stdin.read(1)
"""


@pytest.fixture
def private_home(tmp_path, monkeypatch):
    root = tmp_path / "private home"
    root.mkdir()
    monkeypatch.setenv("HOME", str(root))
    monkeypatch.setenv("USERPROFILE", str(root))
    return root


def _configure_startup_profile(case_dir: Path, monkeypatch: pytest.MonkeyPatch):
    from nanobot.config.schema import Config

    home = case_dir / "private home"
    home.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    profile = case_dir / "startup profile"
    monkeypatch.setattr("nanobot.config.home._home_path", profile)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", profile / "config.json")
    config = Config.model_validate({
        "agents": {"defaults": {"workspace": str(profile / "workspace"),
                                "dream": {"enabled": False}}},
        "gateway": {"heartbeat": {"enabled": False}},
    })
    return profile, config


@contextmanager
def gateway(profile, environment, *, workspace=None):
    profile.mkdir(parents=True, exist_ok=True)
    (profile / "config.json").write_text('{"credential":"must-not-be-in-receipt"}')
    marker = profile / "started"
    marker.unlink(missing_ok=True)
    process = subprocess.Popen([sys.executable, "-c", _CHILD, str(profile), str(environment), str(marker),
                                str(workspace or profile / "user project")],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        deadline = time.monotonic() + 8
        while not marker.exists():
            if process.poll() is not None:
                pytest.fail(process.stderr.read())
            assert time.monotonic() < deadline, "Runtime registration did not start"
            time.sleep(0.02)
        yield process
    finally:
        if process.poll() is None:
            process.stdin.write("x")
            process.stdin.flush()
        process.communicate(timeout=10)


def test_profile_inventory_lifecycle_and_receipt_validation(private_home, tmp_path):
    # Retains profiles after shutdown and crash, strips secrets, checks permissions
    case_life = tmp_path / "lifecycle"
    environment = case_life / "environment"
    with gateway(case_life / "profile one", environment):
        with gateway(case_life / "profile two", environment) as second:
            observed = inspect_profiles(str(environment))
            assert len(observed) == 2
            assert {item.state for item in observed} == {"running"}
            # Windows venv python.exe is a redirector, not the runtime owner.
            first_pid = int((case_life / "profile one/started").read_text())
            second_pid = int((case_life / "profile two/started").read_text())
            assert {item.receipt.pid for item in observed} == {first_pid, second_pid}
            assert {item.receipt.config for item in observed} == {
                str(case_life / "profile one/config.json"), str(case_life / "profile two/config.json"),
            }
            assert all(item.receipt.launch_mode == "foreground" for item in observed)
            encoded = "".join(path.read_text() for path in (installation_state_dir(environment) / "profiles").glob("*.json"))
            assert "must-not-be-in-receipt" not in encoded
            os.kill(second_pid, signal.SIGTERM if os.name == "nt" else signal.SIGKILL)
            second.wait(timeout=5)
            assert sorted(item.state for item in inspect_profiles(str(environment))) == ["running", "stopped"]
    observed = inspect_profiles(str(environment))
    assert len(observed) == 2 and all(item.state == "stopped" for item in observed)
    assert inspect_profiles(str(case_life / "another environment")) == []
    if os.name != "nt":
        for path in (installation_state_dir(environment) / "profiles").glob("*.json"):
            assert path.stat().st_mode & 0o777 == 0o600

    # Missing process_identity cannot become PID-only confirmation; foreign environment rejected
    case_identity = tmp_path / "identity"
    env_identity = case_identity / "environment"
    with gateway(case_identity / "profile", env_identity):
        observed = inspect_profiles(str(env_identity))[0]
        path = installation_state_dir(env_identity) / "profiles" / f"{observed.receipt.id}.json"
        payload = json.loads(path.read_text())
        payload["process_identity"] = None
        path.write_text(json.dumps(payload))
        assert inspect_profiles(str(env_identity))[0].state == "unconfirmed"
        payload["environment"] = str(case_identity / "foreign environment")
        path.write_text(json.dumps(payload))
        with pytest.raises(ValueError, match="different installation"):
            inspect_profiles(str(env_identity))

    # Older receipt without launch field keeps inventory without inventing launch options
    case_legacy = tmp_path / "legacy"
    env_legacy = case_legacy / "environment"
    with gateway(case_legacy / "profile", env_legacy):
        observed = inspect_profiles(str(env_legacy))[0]
        path = installation_state_dir(env_legacy) / "profiles" / f"{observed.receipt.id}.json"
        payload = json.loads(path.read_text())
        payload.pop("launch")
        path.write_text(json.dumps(payload))
        legacy = inspect_profiles(str(env_legacy))[0]
        assert legacy.state == "running"
        assert legacy.receipt.config == observed.receipt.config
        assert legacy.receipt.launch is None


def test_cross_installation_profile_reuse_and_shared_workspace_isolation(private_home, tmp_path):
    # Profile reused by another installation is not reported idle
    case_reuse = tmp_path / "reuse"
    profile, first_env, other_env = (case_reuse / name for name in ("profile", "first", "other"))
    with gateway(profile, first_env):
        assert inspect_profiles(str(first_env))[0].state == "running"
        reviewed = inspect_profiles(str(first_env))
        with pytest.raises(ValueError, match="still in use"):
            require_stopped_profiles(reviewed, str(first_env))
    require_stopped_profiles(reviewed, str(first_env))
    with gateway(profile, other_env):
        assert inspect_profiles(str(first_env))[0].state == "unconfirmed"
        assert inspect_profiles(str(other_env))[0].state == "running"
        with pytest.raises(ValueError, match="unconfirmed"):
            require_stopped_profiles(reviewed, str(first_env))
    assert inspect_profiles(str(first_env))[0].state == "stopped"
    with gateway(profile, first_env):
        with pytest.raises(ValueError, match="profiles changed"):
            require_stopped_profiles(reviewed, str(first_env))

    # Separate profile and environment cannot hide a shared workspace writer
    case_shared = tmp_path / "shared"
    first, other = case_shared / "first environment", case_shared / "other environment"
    workspace = case_shared / "shared user project"
    with gateway(case_shared / "profile one", first, workspace=workspace):
        reviewed = inspect_profiles(str(first))
    with gateway(case_shared / "profile two", other, workspace=workspace):
        require_stopped_profiles(reviewed, str(first))
        with pytest.raises(InstallationBusyError, match="data is in use"):
            with data_access([workspace / "sessions"], updating=True):
                pytest.fail("Another profile's shared workspace writer was ignored")
    with data_access([workspace / "sessions"], updating=True):
        pass


def test_gateway_and_cli_startup_admission_and_lock_guards(tmp_path, monkeypatch):
    from nanobot.cli import agent as cli_agent
    from nanobot.cli import gateway_runtime
    from nanobot.gateway.runtime import (
        GatewayAlreadyRunningError,
        GatewayInstance,
        GatewayRuntime,
    )

    # 1. Startup is visible and protected before workspace writes, and cleans up across retries
    with monkeypatch.context() as mp:
        profile, config = _configure_startup_profile(tmp_path / "visible", mp)
        seen = []

        def fail_initialization(workspace):
            observed = inspect_profiles(sys.prefix)
            assert len(observed) == 1 and observed[0].state == "running"
            assert observed[0].receipt.workspace == str(workspace)
            assert observed[0].receipt.pid == os.getpid()
            with pytest.raises(InstallationBusyError, match="installation is in use"):
                with installation_access(updating=True):
                    pytest.fail("An update entered while gateway initialization was writing")
            with pytest.raises(InstallationBusyError, match="data is in use"):
                with data_access([workspace / "sessions"], updating=True):
                    pytest.fail("A different installation could back up live gateway data")
            seen.append(observed[0].receipt.run_id)
            raise RuntimeError("workspace initialization failed")

        mp.setattr(gateway_runtime, "sync_workspace_templates", fail_initialization)
        for _ in range(2):
            with pytest.raises(RuntimeError, match="workspace initialization failed"):
                gateway_runtime._run_gateway(config, health_server_enabled=False,
                                             webui_static_dist=False)
            observed = inspect_profiles(sys.prefix)
            assert len(observed) == 1 and observed[0].state == "stopped"
            assert not observed[0].receipt.active
            instance = GatewayInstance.resolve(config_path=profile / "config.json")
            assert not GatewayRuntime(paths=instance.paths).status().running
            with installation_access(updating=True):
                pass
        assert seen[0] != seen[1]

    # 2. Duplicate gateway cannot initialize workspace before claim
    with monkeypatch.context() as mp:
        profile, config = _configure_startup_profile(tmp_path / "duplicate", mp)
        mp.setattr(gateway_runtime, "sync_workspace_templates",
                   lambda _path: pytest.fail("Duplicate startup touched the workspace"))
        with gateway(profile, sys.prefix):
            original = inspect_profiles(sys.prefix)
            with pytest.raises(GatewayAlreadyRunningError):
                gateway_runtime._run_gateway(config, health_server_enabled=False,
                                             webui_static_dist=False)
            assert inspect_profiles(sys.prefix) == original

    # 3. Gateway entrypoint refuses active update or interrupted pending update before initialization
    for interrupted in (False, True):
        with monkeypatch.context() as mp:
            profile, config = _configure_startup_profile(tmp_path / f"blocked_{interrupted}", mp)
            mp.setattr(gateway_runtime, "sync_workspace_templates",
                       lambda _path: pytest.fail("Blocked startup touched the workspace"))
            if interrupted:
                pending = pending_update_path()
                pending.parent.mkdir(parents=True, exist_ok=True)
                pending.write_text("interrupted")
            with nullcontext() if interrupted else installation_access(updating=True):
                with pytest.raises(InstallationBusyError):
                    gateway_runtime._run_gateway(config, health_server_enabled=False,
                                                 webui_static_dist=False)
            assert inspect_profiles(sys.prefix) == [], f"interrupted={interrupted}"
            assert not (profile / "workspace").exists(), f"interrupted={interrupted}"

    # 4. Gateway refuses shared data maintenance before initializing writers
    with monkeypatch.context() as mp:
        profile, config = _configure_startup_profile(tmp_path / "data_maintenance", mp)
        mp.setattr(gateway_runtime, "sync_workspace_templates",
                   lambda _path: pytest.fail("Startup wrote to a store under maintenance"))
        with data_access([config.workspace_path / "sessions"], updating=True):
            with pytest.raises(InstallationBusyError, match="data is in use"):
                gateway_runtime._run_gateway(config, health_server_enabled=False, webui_static_dist=False)
        assert inspect_profiles(sys.prefix) == []
        assert not (profile / "workspace").exists()

    # 5. Classic CLI holds data lease before writers and releases on exit
    with monkeypatch.context() as mp:
        _, config = _configure_startup_profile(tmp_path / "classic_cli", mp)
        mp.setattr(cli_agent, "_load_runtime_config", lambda *_args: config)
        reached = []

        def run_classic(_config, **_kwargs):
            with pytest.raises(InstallationBusyError):
                with data_access([config.workspace_path / "sessions"], updating=True):
                    pytest.fail("Classic CLI did not protect its shared data")
            reached.append(True)
            raise RuntimeError("simulated classic runtime exit")

        mp.setattr(cli_agent, "_run_classic", run_classic)
        with data_access([config.workspace_path / "sessions"], updating=True):
            with pytest.raises(InstallationBusyError, match="data is in use"):
                cli_agent.agent(message="hello", classic=True, theme="auto")
        assert not reached
        with pytest.raises(RuntimeError, match="simulated classic runtime exit"):
            cli_agent.agent(message="hello", classic=True, theme="auto")
        with data_access([config.workspace_path / "sessions"], updating=True):
            pass
        assert reached == [True]


@pytest.mark.skipif(os.name == "nt", reason="Graceful SIGTERM and recorded launch lifecycle use POSIX gateway handling")
def test_actual_gateway_lifecycle_and_recorded_launch_restart(tmp_path, monkeypatch):
    import http.client

    from nanobot.config.home import set_home_path
    from nanobot.gateway.runtime import GatewayInstance, GatewayRuntime

    # 1. Foreground gateway startup records custom home and handles graceful SIGTERM
    with monkeypatch.context() as mp:
        fg_dir = tmp_path / "foreground"
        fg_home = fg_dir / "private home"
        fg_home.mkdir(parents=True)
        mp.setenv("HOME", str(fg_home))
        mp.setenv("USERPROFILE", str(fg_home))
        source = """
import sys
from pathlib import Path
from nanobot.config.home import set_home_path
from nanobot.config.loader import set_config_path
from nanobot.config.schema import Config
from nanobot.installation_lock import installation_access
from nanobot.cli import gateway_runtime
from nanobot.agent.loop import AgentLoop
original_from_config = AgentLoop.from_config
def create_agent(config, bus, **kwargs):
    assert kwargs['cron_service'].admission is bus.admission
    return original_from_config(config, bus, **kwargs)
AgentLoop.from_config = create_agent
profile, port = Path(sys.argv[1]), int(sys.argv[2])
set_home_path(profile)
set_config_path(profile / 'config data' / 'config.json')
config = Config.model_validate({'agents': {'defaults': {'workspace': str(profile / 'workspace'),
    'dream': {'enabled': False}}}, 'gateway': {'host': '127.0.0.1', 'port': port,
    'heartbeat': {'enabled': False}}})
with installation_access():
    gateway_runtime._run_gateway(config, webui_static_dist=False, unconfigured_provider_error='No provider for lifecycle test')
"""
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        profile = fg_dir / "actual gateway"
        profile.mkdir()
        process = subprocess.Popen([sys.executable, "-c", source, str(profile), str(port)],
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            deadline = time.monotonic() + 20
            while True:
                if process.poll() is not None:
                    pytest.fail(process.stdout.read())
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=0.2)
                try:
                    connection.request("GET", "/health")
                    response = connection.getresponse()
                    if response.status == 200 and json.loads(response.read())["ready"]:
                        break
                except (OSError, http.client.HTTPException):
                    pass
                finally:
                    connection.close()
                assert time.monotonic() < deadline, "Isolated gateway did not become ready"
                time.sleep(0.05)
            observed = inspect_profiles(sys.prefix)
            assert len(observed) == 1 and observed[0].state == "running"
            assert observed[0].receipt.home == str(profile)
            assert observed[0].receipt.config == str(profile / "config data/config.json")
            assert observed[0].receipt.data_dir == str(profile)
            assert observed[0].receipt.state_path == str(profile / "run" / "gateway.json")
            assert observed[0].receipt.workspace == str(profile / "workspace")
            assert observed[0].receipt.pid == process.pid
            process.send_signal(signal.SIGTERM)
            output, _ = process.communicate(timeout=15)
            assert process.returncode == 0, output
            after = inspect_profiles(sys.prefix)
            assert after[0].state == "stopped" and not after[0].receipt.active
            assert after[0].receipt.run_id == observed[0].receipt.run_id
        finally:
            if process.poll() is None:
                process.terminate()
                process.communicate(timeout=15)

    # 2. Recorded launch restarts the same actual gateway across home/workspace configurations
    for idx, (selected_home, explicit_workspace) in enumerate([(False, False), (True, False), (True, True)]):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"restart_{idx}"
            case_home = case_dir / "private home"
            case_home.mkdir(parents=True)
            mp.setenv("HOME", str(case_home))
            mp.setenv("USERPROFILE", str(case_home))
            profile = case_dir / "gateway home" if selected_home else case_home / ".nanobot"
            workspace = case_dir / "中文 user project"
            config_path = profile / "config data/config.json" if selected_home else profile / "config.json"
            working_directory = case_dir / "original working directory"
            config_path.parent.mkdir(parents=True)
            working_directory.mkdir()
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
            config_path.write_text(json.dumps({
                "agents": {"defaults": {"workspace": str(workspace), "dream": {"enabled": False},
                                        "provider": "custom", "model": "lifecycle-fixture"}},
                "providers": {"custom": {"apiKey": "fixture-not-a-secret", "apiBase": "http://127.0.0.1:1/v1"}},
                "gateway": {"host": "127.0.0.1", "port": port, "heartbeat": {"enabled": False}},
                "channels": {"websocket": {"enabled": False}},
            }))
            mp.setattr("nanobot.config.home._home_path", None)
            if selected_home:
                set_home_path(profile)
            instance = GatewayInstance.resolve(config_path=config_path,
                                               workspace=str(workspace) if explicit_workspace else None)
            source_root = str(Path(__file__).resolve().parents[1])
            bootstrap = (
                f"import sys; sys.path.insert(0, {source_root!r})\n"
                "from nanobot.cli.entry import main\nmain()\n"
            )
            processes = []
            launch_directory = working_directory

            def launch(command, **kwargs):
                child = subprocess.Popen([command[0], "-c", bootstrap, *command[3:]],
                                         cwd=launch_directory, **kwargs)
                processes.append(child)
                return child

            runtime = GatewayRuntime(paths=instance.paths, python_executable=sys.executable, popen=launch)

            def ready_profile():
                deadline = time.monotonic() + 20
                while True:
                    assert processes[-1].poll() is None, "\n".join(runtime.read_log_tail(tail=20))
                    observed = inspect_profiles(sys.prefix)
                    if runtime.status().ready and observed and observed[0].state == "running":
                        return observed[0].receipt
                    assert time.monotonic() < deadline, "Isolated gateway did not become ready"
                    time.sleep(0.05)

            try:
                assert runtime.start_background(instance.start_options(port=port, verbose=True)).ok
                before = ready_profile()
                assert before.launch is not None
                assert before.launch.home == (str(profile) if selected_home else None)
                assert before.launch.config_path == (str(config_path) if selected_home else None)
                assert before.launch.workspace == (str(workspace) if explicit_workspace else None)
                assert before.launch.working_directory == str(working_directory)
                assert before.launch.verbose
                assert before.launch_mode == "background" and before.launch.lifetime == "explicit"
                assert "fixture-not-a-secret" not in before.model_dump_json()
                with pytest.raises(ValueError, match="reviewed instance"):
                    verify_restarted_profile(before, version=before.version)
                assert runtime.stop(timeout_s=10).ok
                assert processes[-1].wait(timeout=10) == 0
                stopped = inspect_profiles(sys.prefix)[0].receipt
                assert stopped.launch == before.launch and not stopped.active

                mp.chdir(case_dir)
                launch_directory = Path(before.launch.working_directory)
                assert runtime.start_background(before.launch.options(port=before.port)).ok
                after = ready_profile()
                assert verify_restarted_profile(before, version=after.version) == after
                assert not runtime.verify_ready(before.health_identity)
                with pytest.raises(ValueError, match="target version"):
                    verify_restarted_profile(before, version="999.0.0")
                assert after.run_id != before.run_id and after.pid != before.pid
                assert after.launch == before.launch
                for field in ("id", "environment", "python", "package", "version", "home", "data_dir",
                              "config", "workspace", "state_path", "log_path", "port", "launch_mode"):
                    assert getattr(after, field) == getattr(before, field), field
                assert runtime.stop(timeout_s=10).ok
                assert processes[-1].wait(timeout=10) == 0
                assert inspect_profiles(sys.prefix)[0].state == "stopped"
                with pytest.raises(ValueError, match="not running"):
                    verify_restarted_profile(before, version=after.version)
            finally:
                if runtime.status().running:
                    runtime.stop(timeout_s=10)
                for process in processes:
                    if process.poll() is None:
                        process.terminate()
                    process.wait(timeout=10)


@pytest.mark.asyncio
async def test_plan_lists_profiles_and_rejects_new_instance_before_confirmation(private_home, tmp_path):
    environment = tmp_path / "environment"
    snapshot = InstallationSnapshot(
        environment=str(environment), python=str(environment / "python"), installed_version="0.3.4",
        package_path=str(environment / "nanobot/__init__.py"), running_version="0.3.4",
        running_package=str(environment / "nanobot/__init__.py"), owner="venv", records={},
    )
    filename = "nanobot_ai-0.3.5-py3-none-win_amd64.whl"
    target = ReleaseTarget(version="0.3.5", source="pypi", url=f"https://files.pythonhosted.org/packages/{filename}",
                           artifact=ReleaseArtifact(filename=filename, size=123, sha256="a" * 64))
    feed = SimpleNamespace(latest=AsyncMock(return_value=target), revalidate=AsyncMock())
    plans = UpdatePlans(tmp_path / "plans")
    with gateway(tmp_path / "profile one", environment):
        plan = await plans.prepare(snapshot, "stable", feed, now=100)
        assert len(plan.profiles) == 1
        assert json.loads(describe_plan(plan))["profiles"][0]["state"] == "running"
        await plans.revalidate(plan.id, snapshot, feed, now=101)
        feed.revalidate.reset_mock()
        with gateway(tmp_path / "profile two", environment):
            with pytest.raises(ValueError, match="Gateway profiles changed"):
                await plans.revalidate(plan.id, snapshot, feed, now=102)
            feed.revalidate.assert_not_awaited()
