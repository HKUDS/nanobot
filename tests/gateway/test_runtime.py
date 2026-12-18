import asyncio
import json
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from nanobot.gateway import (
    GatewayClientLease,
    GatewayInstance,
    GatewayRuntime,
    GatewayRuntimePaths,
    GatewayStartOptions,
    GatewayStatus,
    RuntimeResult,
)
from nanobot.gateway.runtime import monitor_gateway_clients
from nanobot.process_runtime import ManagedProcessRuntime, process_is_running
from nanobot.utils.rotating_output import (
    BACKGROUND_LOG_BACKUP_COUNT_ENV,
    BACKGROUND_LOG_MAX_BYTES_ENV,
    BACKGROUND_LOG_PATH_ENV,
    DEFAULT_BACKUP_COUNT,
    DEFAULT_MAX_BYTES,
)


class FakeProcess:
    def __init__(self, pid: int = 12345):
        self.pid = pid


class PollableProcess(FakeProcess):
    def __init__(self, pid: int = 12345):
        super().__init__(pid)
        self.returncode: int | None = None

    def poll(self):
        return self.returncode


def _paths(tmp_path: Path) -> GatewayRuntimePaths:
    return GatewayRuntimePaths.for_instance(data_dir=tmp_path)


def _mark_ephemeral(lease: GatewayClientLease) -> None:
    with lease.transition_lock, lease.lifecycle_lock:
        lease._mark_ephemeral_locked()


def test_runtime_state_publish_keeps_existing_snapshot_readable(tmp_path):
    from nanobot.utils.atomic_file import _open_snapshot

    runtime = GatewayRuntime(paths=_paths(tmp_path / "网关 home"))
    previous = {"pid": os.getpid(), "identity": "fixture", "command": ["nanobot", "gateway"]}
    current = {**previous, "health_host": "127.0.0.1"}
    runtime._write_state(previous)
    with _open_snapshot(runtime.paths.state_path) as snapshot:
        runtime._write_state(current)
        assert json.loads(snapshot.read()) == previous
        assert runtime._read_state() == current
    assert list(runtime.paths.run_dir.glob("*.tmp")) == []
    if os.name != "nt":
        assert runtime.paths.state_path.stat().st_mode & 0o777 == 0o600


def test_runtime_state_reader_does_not_block_publish_while_decoding(tmp_path, monkeypatch):
    runtime = GatewayRuntime(paths=_paths(tmp_path))
    previous = {"pid": os.getpid(), "identity": "fixture"}
    current = {**previous, "health_host": "127.0.0.1"}
    runtime._write_state(previous)
    decode = json.loads

    def publish_during_decode(value, **kwargs):
        runtime._write_state(current)
        return decode(value, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr("nanobot.process_runtime.json.loads", publish_during_decode)
        assert runtime._read_state() == previous
    assert runtime._read_state() == current


_FOREGROUND_CHILD = r"""
import os
import signal
import sys
import time
from pathlib import Path

from nanobot.gateway import (
    GatewayAlreadyRunningError,
    GatewayRuntime,
    GatewayRuntimePaths,
    GatewayStartOptions,
)

root = Path(sys.argv[1])
duration = float(sys.argv[2])
marker = Path(sys.argv[3])
runtime = GatewayRuntime(paths=GatewayRuntimePaths.for_instance(data_dir=root))

def publish_marker(detail):
    pending = marker.with_suffix(".tmp")
    pending.write_text(detail, encoding="utf-8")
    pending.replace(marker)

def stop(*_args):
    raise SystemExit(0)

try:
    if os.name != "nt":
        signal.signal(signal.SIGTERM, stop)
    with runtime.foreground_instance(GatewayStartOptions(port=18790)):
        publish_marker(f"claimed:{os.getpid()}")
        time.sleep(duration)
except GatewayAlreadyRunningError:
    publish_marker("occupied")
    raise SystemExit(17)
except BaseException as exc:
    publish_marker(f"error:{type(exc).__name__}:{exc}")
    raise
"""


def _foreground_child(
    runtime_dir: Path,
    duration_s: float,
    marker: Path,
    *,
    process_group: int | None = None,
) -> subprocess.Popen[str]:
    env = os.environ.copy()
    root = str(Path(__file__).resolve().parents[2])
    env["PYTHONPATH"] = os.pathsep.join(filter(None, (root, env.get("PYTHONPATH"))))
    return subprocess.Popen(
        [
            sys.executable,
            "-c",
            _FOREGROUND_CHILD,
            str(runtime_dir),
            str(duration_s),
            str(marker),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=env,
        process_group=process_group,
        start_new_session=os.name != "nt" and process_group is None,
    )


def _wait_for_claim(
    process: subprocess.Popen[str],
    marker: Path,
) -> int:
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        if marker.exists():
            detail = marker.read_text(encoding="utf-8")
            if detail.startswith("claimed:"):
                return int(detail.partition(":")[2])
            pytest.fail(f"gateway claim failed: returncode={process.poll()}, {detail}")
        if process.poll() is not None:
            break
        time.sleep(0.01)
    detail = marker.read_text(encoding="utf-8") if marker.exists() else "no marker"
    pytest.fail(f"gateway claim failed: returncode={process.poll()}, {detail}")


class _ManagedForegroundChildRuntime(GatewayRuntime):
    """Launch the foreground claim helper through the managed-process path."""

    def __init__(self, *, data_dir: Path, marker: Path) -> None:
        super().__init__(
            paths=_paths(data_dir),
            platform_name="Windows",
            python_executable=sys.executable,
        )
        self._data_dir = data_dir
        self._marker = marker

    def _build_child_command(self, options: GatewayStartOptions) -> list[str]:
        return [
            self.python_executable,
            "-c",
            _FOREGROUND_CHILD,
            str(self._data_dir),
            "30",
            str(self._marker),
        ]


def test_instance_paths_selectors_mismatch_and_log_tail(tmp_path: Path) -> None:
    # Custom selectors produce stable distinct suffixes; default paths stay un-suffixed.
    paths_dir = tmp_path / "paths"
    default_paths = GatewayRuntimePaths.for_instance(data_dir=paths_dir)
    first_paths = GatewayRuntimePaths.for_instance(
        data_dir=paths_dir,
        workspace="/tmp/workspace-a",
        config_path="/tmp/config-a.json",
    )
    second_paths = GatewayRuntimePaths.for_instance(
        data_dir=paths_dir,
        workspace="/tmp/workspace-b",
        config_path="/tmp/config-b.json",
    )
    assert default_paths.state_path.name == "gateway.json"
    assert first_paths.state_path.name.startswith("gateway.")
    assert first_paths.state_path != second_paths.state_path
    assert first_paths.log_path != second_paths.log_path

    # Default instance preserves released gateway paths.
    default_config = Path.home() / ".nanobot" / "config.json"
    default_instance = GatewayInstance.resolve(config_path=default_config)
    assert default_instance.paths.state_path == default_config.parent / "run" / "gateway.json"
    assert default_instance.paths.log_path == default_config.parent / "logs" / "gateway.log"
    assert default_instance.start_options(port=18790) == GatewayStartOptions(port=18790)

    # Custom instance round-trips child selectors identically.
    custom_dir = tmp_path / "custom"
    config_path = custom_dir / "instance" / "config.json"
    workspace = custom_dir / "workspace"
    parent = GatewayInstance.resolve(config_path=config_path, workspace=str(workspace))
    options = parent.start_options(port=18790)
    child = GatewayInstance.resolve(
        config_path=options.config_path or "",
        workspace=options.workspace,
    )
    assert child == parent
    assert parent.paths.state_path.name.startswith("gateway.")

    # Live home selector mismatch never replaces or promotes a running gateway.
    for operation in ("start_background", "start_on_demand", "restart"):
        case_dir = tmp_path / f"mismatch-{operation}"
        case_dir.mkdir()
        paths = _paths(case_dir)
        runtime = GatewayRuntime(
            paths=paths,
            popen=lambda *_args, **_kwargs: pytest.fail("unexpected child"),
        )
        active = GatewayStartOptions(
            home=str(case_dir),
            config_path=str(case_dir / "external.json"),
            port=18790,
        )
        new = GatewayStartOptions(
            home=str(case_dir),
            workspace=str(case_dir / "project"),
            port=18790,
        )
        with runtime.foreground_instance(active):
            lease = GatewayClientLease(runtime, kind="test")
            _mark_ephemeral(lease)
            before = paths.state_path.read_bytes()
            result = getattr(runtime, operation)(new)
            assert not result.ok and "different --config or --workspace" in result.message, operation
            assert paths.state_path.read_bytes() == before, operation
            assert lease.snapshot().auto_stop, operation

    # Reading log tail spans rotated backup files in chronological order.
    log_runtime = GatewayRuntime(paths=_paths(tmp_path / "logs"))
    log_runtime.paths.logs_dir.mkdir(parents=True)
    log_runtime.paths.log_path.write_text("current-1\ncurrent-2\n", encoding="utf-8")
    log_runtime.paths.log_path.with_name("gateway.log.1").write_text(
        "backup-1\nbackup-2\n", encoding="utf-8"
    )
    log_runtime.paths.log_path.with_name("gateway.log.2").write_text(
        "oldest\n", encoding="utf-8"
    )
    assert log_runtime.read_log_tail(tail=5) == [
        "oldest",
        "backup-1",
        "backup-2",
        "current-1",
        "current-2",
    ]


def test_background_start_commands_platform_flags_and_idempotency(tmp_path, monkeypatch):
    # Linux background start writes state, child command, session flag, and rotating log env.
    linux_calls: list[dict] = []

    def fake_linux_popen(command, **kwargs):
        linux_calls.append({"command": command, "kwargs": kwargs})
        return FakeProcess()

    linux_runtime = GatewayRuntime(
        paths=_paths(tmp_path / "linux"),
        platform_name="Linux",
        python_executable="/python",
        popen=fake_linux_popen,
        sleep=lambda _seconds: None,
    )
    with monkeypatch.context() as mp:
        mp.setattr(linux_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(linux_runtime, "_process_identity", lambda _pid: 12345)
        result = linux_runtime.start_background(
            GatewayStartOptions(
                port=18790,
                verbose=True,
                workspace="/tmp/workspace",
                config_path="/tmp/config.json",
            )
        )
    assert result.ok is True
    assert result.status.running is True
    assert linux_calls[0]["command"] == [
        "/python",
        "-m",
        "nanobot",
        "gateway",
        "--foreground",
        "--port",
        "18790",
        "--verbose",
        "--workspace",
        "/tmp/workspace",
        "--config",
        "/tmp/config.json",
    ]
    assert linux_calls[0]["kwargs"]["start_new_session"] is True
    child_env = linux_calls[0]["kwargs"]["env"]
    assert child_env[BACKGROUND_LOG_PATH_ENV] == str(linux_runtime.paths.log_path)
    assert child_env[BACKGROUND_LOG_MAX_BYTES_ENV] == str(DEFAULT_MAX_BYTES)
    assert child_env[BACKGROUND_LOG_BACKUP_COUNT_ENV] == str(DEFAULT_BACKUP_COUNT)
    state = json.loads(linux_runtime.paths.state_path.read_text(encoding="utf-8"))
    assert state["pid"] == 12345
    assert state["identity"] == 12345
    assert state["port"] == 18790
    assert state["launch_mode"] == "background"
    assert result.status.launch_mode == "background"

    # Windows background start uses creationflags rather than start_new_session.
    win_calls: list[dict] = []

    def fake_win_popen(command, **kwargs):
        win_calls.append({"command": command, "kwargs": kwargs})
        return FakeProcess()

    win_runtime = GatewayRuntime(
        paths=_paths(tmp_path / "windows"),
        platform_name="Windows",
        python_executable="python.exe",
        popen=fake_win_popen,
        sleep=lambda _seconds: None,
    )
    with monkeypatch.context() as mp:
        mp.setattr(win_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(win_runtime, "_process_identity", lambda _pid: "created-at")
        win_result = win_runtime.start_background(GatewayStartOptions(port=18790))
    assert win_result.ok is True
    assert "creationflags" in win_calls[0]["kwargs"]
    assert "start_new_session" not in win_calls[0]["kwargs"]

    # Repeated background starts against the same paths spawn only one process.
    repeat_dir = tmp_path / "repeat"
    repeat_calls: list[list[str]] = []

    def fake_repeat_popen(command, **_kwargs):
        repeat_calls.append(command)
        return FakeProcess()

    first = GatewayRuntime(
        paths=_paths(repeat_dir),
        platform_name="Linux",
        popen=fake_repeat_popen,
        sleep=lambda _seconds: None,
    )
    second = GatewayRuntime(
        paths=_paths(repeat_dir),
        platform_name="Linux",
        popen=fake_repeat_popen,
        sleep=lambda _seconds: None,
    )
    with monkeypatch.context() as mp:
        for runtime in (first, second):
            mp.setattr(runtime, "_is_pid_running", lambda _pid: True)
            mp.setattr(runtime, "_process_identity", lambda _pid: 12345)
        results = [
            first.start_background(GatewayStartOptions(port=18790)),
            second.start_background(GatewayStartOptions(port=18790)),
        ]
    assert len(repeat_calls) == 1
    assert sorted((item.ok, item.message) for item in results) == [
        (False, "gateway_already_running"),
        (True, "gateway_started_background"),
    ]


def test_restart_respects_stopped_foreground_and_background_states(tmp_path, monkeypatch):
    # Restart does not start a gateway that is not running.
    spawned: list[list[str]] = []
    stopped_runtime = GatewayRuntime(
        paths=_paths(tmp_path / "not-running"),
        platform_name="Linux",
        popen=lambda command, **_kwargs: spawned.append(command),
    )
    stopped_result = stopped_runtime.restart(GatewayStartOptions(port=18790))
    assert stopped_result.ok is False
    assert stopped_result.message == "gateway_not_running"
    assert spawned == []

    # Restart refuses to stop or detach a foreground gateway.
    fg_runtime = GatewayRuntime(paths=_paths(tmp_path / "foreground"), platform_name="Linux")
    fg_status = GatewayStatus(
        running=True,
        pid=12345,
        state_path=fg_runtime.paths.state_path,
        log_path=fg_runtime.paths.log_path,
        launch_mode="foreground",
    )
    with monkeypatch.context() as mp:
        mp.setattr(fg_runtime, "status", lambda **_kwargs: fg_status)
        mp.setattr(
            fg_runtime,
            "_stop",
            lambda **_kwargs: pytest.fail("foreground gateway must not be stopped"),
        )
        fg_result = fg_runtime.restart(GatewayStartOptions(port=18790))
    assert fg_result.ok is False
    assert fg_result.message == "gateway_foreground_restart_required"

    # Restart stops then starts a background gateway with the default timeout.
    bg_runtime = GatewayRuntime(paths=_paths(tmp_path / "background"), platform_name="Linux")
    bg_status = GatewayStatus(
        running=True,
        pid=12345,
        state_path=bg_runtime.paths.state_path,
        log_path=bg_runtime.paths.log_path,
        launch_mode="background",
    )

    def stop(*, timeout_s: int):
        assert timeout_s == 20
        return SimpleNamespace(ok=True, message="gateway_stopped", status=bg_status)

    with monkeypatch.context() as mp:
        mp.setattr(bg_runtime, "status", lambda **_kwargs: bg_status)
        mp.setattr(bg_runtime, "_stop", stop)
        mp.setattr(
            bg_runtime,
            "_start_background",
            lambda _options: RuntimeResult(True, "gateway_started_background", bg_status),
        )
        bg_result = bg_runtime.restart(GatewayStartOptions(port=18790))
    assert bg_result.ok is True


def test_foreground_claim_discovery_cleanup_and_error_release(tmp_path, monkeypatch):
    # Foreground claim is discoverable via status and cleaned up on exit.
    discover_runtime = GatewayRuntime(
        paths=_paths(tmp_path / "discover"),
        platform_name="Darwin",
        python_executable="/python",
    )
    options = GatewayStartOptions(
        port=18790,
        workspace="/tmp/workspace",
        config_path="/tmp/config.json",
    )
    with monkeypatch.context() as mp:
        mp.setattr(discover_runtime, "_process_identity", lambda _pid: 54321)
        mp.setattr(discover_runtime, "_is_pid_running", lambda _pid: True)
        with discover_runtime.foreground_instance(options):
            status = discover_runtime.status()
            assert status.running is True
            assert status.pid == os.getpid()
            assert status.port == 18790
            assert status.launch_mode == "foreground"
            assert status.lifetime == "explicit"
            assert status.command == tuple(discover_runtime._build_child_command(options))
        assert discover_runtime.status().running is False
        assert not discover_runtime.paths.state_path.exists()

    # Explicit foreground gateway clears stale auto_stop lease state.
    stale_runtime = GatewayRuntime(paths=_paths(tmp_path / "stale"), platform_name="Darwin")
    with monkeypatch.context() as mp:
        mp.setattr(stale_runtime, "_process_identity", lambda pid: pid)
        lease = GatewayClientLease(stale_runtime, kind="stale")
        _mark_ephemeral(lease)
        with stale_runtime.foreground_instance(GatewayStartOptions(port=18790)):
            assert stale_runtime.status().lifetime == "explicit"
        assert not lease.state_path.exists()

    # Releasing a foreground gateway preserves state replaced by another PID.
    replace_runtime = GatewayRuntime(paths=_paths(tmp_path / "replace"), platform_name="Darwin")
    with monkeypatch.context() as mp:
        mp.setattr(replace_runtime, "_process_identity", lambda pid: pid)
        with replace_runtime.foreground_instance(GatewayStartOptions(port=18790)):
            replacement = json.loads(replace_runtime.paths.state_path.read_text(encoding="utf-8"))
            replacement["pid"] = os.getpid() + 1
            replacement["identity"] = replacement["pid"]
            replace_runtime.paths.state_path.write_text(json.dumps(replacement), encoding="utf-8")
        assert replace_runtime.paths.state_path.exists()

    # Foreground gateway clears its state after an exception during startup/run.
    err_runtime = GatewayRuntime(paths=_paths(tmp_path / "error"), platform_name="Darwin")
    with monkeypatch.context() as mp:
        mp.setattr(err_runtime, "_process_identity", lambda pid: pid)
        with pytest.raises(RuntimeError, match="startup failed"):
            with err_runtime.foreground_instance(GatewayStartOptions(port=18790)):
                raise RuntimeError("startup failed")
        assert not err_runtime.paths.state_path.exists()


@pytest.mark.skipif(os.name == "nt", reason="POSIX signal and process-group regression")
def test_posix_foreground_stop_and_sigkill_process_group_handling(tmp_path, monkeypatch):
    # Stop allows a foreground gateway to release cleanly before timeout.
    grace_dir = tmp_path / "graceful"
    grace_dir.mkdir()
    grace_runtime = GatewayRuntime(paths=_paths(grace_dir))
    grace_marker = grace_dir / "foreground.marker"
    child = _foreground_child(grace_dir, 30, grace_marker)
    try:
        _wait_for_claim(child, grace_marker)
        result = grace_runtime.stop(timeout_s=1)
        child.wait(timeout=3)
        assert result.ok is True
        assert child.returncode == 0
        assert not grace_runtime.paths.state_path.exists()
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=3)

    # Stopping a foreground gateway spares peer processes sharing the same process group.
    group_dir = tmp_path / "group"
    group_dir.mkdir()
    group_runtime = GatewayRuntime(paths=_paths(group_dir))
    group_marker = group_dir / "foreground.marker"
    # Model the launcher with a disposable group, never pytest's actual group.
    peer = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], process_group=0)
    try:
        grouped_child = _foreground_child(group_dir, 30, group_marker, process_group=peer.pid)
        try:
            assert _wait_for_claim(grouped_child, group_marker) == grouped_child.pid
            assert os.getpgid(grouped_child.pid) == peer.pid
            assert group_runtime.stop(timeout_s=2).ok
            assert grouped_child.wait(timeout=3) == 0
            assert peer.poll() is None
        finally:
            grouped_child.kill()
            grouped_child.wait(timeout=3)
    finally:
        peer.kill()
        peer.wait(timeout=3)

    # _terminate_posix tolerates a process group disappearing with PermissionError before SIGKILL.
    sigkill_runtime = GatewayRuntime(
        paths=_paths(tmp_path / "sigkill"),
        platform_name="Darwin",
        sleep=lambda _seconds: None,
    )
    waits = iter([False, True])

    def fake_killpg(_pgid, sent_signal):
        if sent_signal == signal.SIGKILL:
            raise PermissionError(1, "Operation not permitted")

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.process_runtime.os.getsid", lambda _pid: 1234, raising=False)
        mp.setattr("nanobot.process_runtime.os.killpg", fake_killpg, raising=False)
        mp.setattr(sigkill_runtime, "_wait_for_exit", lambda *_args: next(waits))
        assert sigkill_runtime._terminate_posix(1234, timeout_s=1) is True


def test_competing_foreground_claim_preserves_the_live_gateway(tmp_path):
    runtime = GatewayRuntime(paths=_paths(tmp_path))
    first_marker = tmp_path / "first.marker"
    first = _foreground_child(tmp_path, 30, first_marker)
    try:
        first_pid = _wait_for_claim(first, first_marker)
        second_marker = tmp_path / "second.marker"
        second = _foreground_child(tmp_path, 0, second_marker)
        try:
            second.wait(timeout=3)
            assert second_marker.read_text(encoding="utf-8") == "occupied"
            assert second.returncode == 17
        finally:
            if second.poll() is None:
                second.kill()
                second.wait(timeout=3)

        state = json.loads(runtime.paths.state_path.read_text(encoding="utf-8"))
        assert state["pid"] == first_pid
        assert runtime.status().pid == first_pid
    finally:
        if first.poll() is None:
            first.terminate()
            first.wait(timeout=3)
        runtime.status()


def test_client_lease_snapshot_on_demand_recording_and_explicit_promotion(tmp_path, monkeypatch):
    from contextlib import contextmanager

    from nanobot.utils import atomic_file

    # Client lease reader keeps a consistent snapshot during concurrent replacement.
    snap_runtime = GatewayRuntime(paths=_paths(tmp_path / "snapshot"))
    snap_client = GatewayClientLease(snap_runtime, kind="tui", token="client")
    snap_client.acquire()
    previous = snap_client._read_state()
    current = {**previous, "auto_stop": True}
    open_snapshot = atomic_file._open_snapshot

    @contextmanager
    def publish_while_reading(path):
        with open_snapshot(path) as snapshot:
            snap_client._write_state(current)
            yield snapshot

    with monkeypatch.context() as mp:
        mp.setattr(atomic_file, "_open_snapshot", publish_while_reading)
        assert snap_client._read_state() == previous
    assert snap_client._read_state() == current
    assert list(snap_runtime.paths.run_dir.glob("*.tmp")) == []

    # On-demand auto_stop lifetime is recorded before spawning the gateway child.
    observed_auto_stop: list[bool] = []
    spawn_runtime: GatewayRuntime

    def fake_popen(*_args, **_kwargs):
        lease_path = spawn_runtime.paths.state_path.with_name("gateway.clients.json")
        observed_auto_stop.append(
            json.loads(lease_path.read_text(encoding="utf-8"))["auto_stop"]
        )
        return FakeProcess()

    spawn_runtime = GatewayRuntime(
        paths=_paths(tmp_path / "on-demand"),
        platform_name="Linux",
        popen=fake_popen,
        sleep=lambda _seconds: None,
    )
    with monkeypatch.context() as mp:
        mp.setattr(spawn_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(spawn_runtime, "_process_identity", lambda _pid: 12345)
        spawn_client = GatewayClientLease(spawn_runtime, kind="tui", token="client")
        spawn_client.acquire()
        result = spawn_client.ensure_on_demand_gateway(GatewayStartOptions(port=18790))
    assert result.ok is True
    assert observed_auto_stop == [True]
    assert result.status.lifetime == "on_demand"

    # Promoting an ephemeral background gateway to explicit lets it survive the last client.
    promo_runtime = GatewayRuntime(paths=_paths(tmp_path / "promote"), platform_name="Linux")
    stopped: list[int] = []
    with monkeypatch.context() as mp:
        mp.setattr(promo_runtime, "_process_identity", lambda pid: pid)
        mp.setattr(promo_runtime, "_is_pid_running", lambda _pid: True)
        promo_runtime._write_state(
            {
                "pid": os.getpid(),
                "identity": os.getpid(),
                "launch_mode": "background",
            }
        )
        mp.setattr(promo_runtime, "_stop", lambda *, timeout_s: stopped.append(timeout_s))
        promo_client = GatewayClientLease(promo_runtime, kind="webui", pid=os.getpid())
        promo_client.acquire()
        _mark_ephemeral(promo_client)
        promo_result = promo_runtime.start_background(GatewayStartOptions(port=18790))
        assert promo_result.ok is False
        assert promo_result.message == "gateway_already_running"
        assert promo_result.promoted is True
        assert promo_client.release() is False
        assert stopped == []
        assert not promo_client.state_path.exists()


def test_last_client_release_stops_defers_or_remains_retryable(tmp_path, monkeypatch):
    # Releasing the last interactive client stops an on-demand gateway and removes lease state.
    stop_runtime = GatewayRuntime(paths=_paths(tmp_path / "stop"), platform_name="Linux")
    stopped: list[int] = []

    def stop(*, timeout_s: int):
        stopped.append(timeout_s)
        return SimpleNamespace(ok=True, message="gateway_stopped")

    with monkeypatch.context() as mp:
        mp.setattr(stop_runtime, "_process_identity", lambda pid: pid)
        mp.setattr(stop_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(stop_runtime, "_stop", stop)
        tui = GatewayClientLease(stop_runtime, kind="tui", pid=os.getpid(), token="tui")
        webui = GatewayClientLease(stop_runtime, kind="webui", pid=os.getpid(), token="webui")
        tui.acquire()
        _mark_ephemeral(tui)
        webui.acquire()
        assert tui.release() is False
        assert stopped == []
        assert webui.release() is True
        assert stopped == [20]
        assert not webui.state_path.exists()

    # Last client with wait_for_stop=False leaves shutdown to the gateway monitor.
    defer_runtime = GatewayRuntime(paths=_paths(tmp_path / "defer"), platform_name="Linux")
    with monkeypatch.context() as mp:
        mp.setattr(defer_runtime, "_process_identity", lambda pid: pid)
        mp.setattr(defer_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(
            defer_runtime,
            "_stop",
            lambda **_kwargs: pytest.fail("deferred release must not stop synchronously"),
        )
        defer_client = GatewayClientLease(defer_runtime, kind="tui", pid=os.getpid(), token="tui")
        defer_client.acquire()
        _mark_ephemeral(defer_client)
        assert defer_client.release(wait_for_stop=False) is False
        state = json.loads(defer_client.state_path.read_text(encoding="utf-8"))
        assert state == {"auto_stop": True, "clients": {}}

    # Failed last-client shutdown preserves auto_stop with empty clients so shutdown is retryable.
    retry_runtime = GatewayRuntime(paths=_paths(tmp_path / "retry"), platform_name="Linux")
    with monkeypatch.context() as mp:
        mp.setattr(retry_runtime, "_process_identity", lambda pid: pid)
        mp.setattr(retry_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(
            retry_runtime,
            "_stop",
            lambda *, timeout_s: SimpleNamespace(ok=False, message="gateway_stop_timeout"),
        )
        retry_client = GatewayClientLease(retry_runtime, kind="tui", pid=os.getpid())
        retry_client.acquire()
        _mark_ephemeral(retry_client)
        assert retry_client.release() is False
        retry_state = json.loads(retry_client.state_path.read_text(encoding="utf-8"))
        assert retry_state == {"auto_stop": True, "clients": {}}


def test_shutdown_serializes_replacement_lease_acquisition(tmp_path, monkeypatch):
    # Both last-client release shutdown and explicit runtime.stop block replacement acquisition
    # until shutdown completes, then preserve only the replacement lease.
    for trigger in ("last_client_release", "explicit_stop"):
        case_dir = tmp_path / trigger
        runtime = GatewayRuntime(paths=_paths(case_dir), platform_name="Linux")
        stop_started = threading.Event()
        finish_stop = threading.Event()
        replacement_acquired = threading.Event()

        def stop(*, timeout_s: int):
            assert timeout_s == 20
            stop_started.set()
            assert finish_stop.wait(timeout=2)
            return SimpleNamespace(
                ok=True,
                message="gateway_stopped",
                status=runtime.status(),
            )

        with monkeypatch.context() as mp:
            mp.setattr(runtime, "_process_identity", lambda pid: pid)
            mp.setattr(runtime, "_is_pid_running", lambda _pid: True)
            mp.setattr(runtime, "_stop", stop)

            initial = GatewayClientLease(runtime, kind="tui", token="initial")
            replacement = GatewayClientLease(runtime, kind="webui", token="replacement")
            initial.acquire()
            _mark_ephemeral(initial)

            target = initial.release if trigger == "last_client_release" else runtime.stop
            shutdown_thread = threading.Thread(target=target)
            shutdown_thread.start()
            assert stop_started.wait(timeout=2), trigger

            acquire_thread = threading.Thread(
                target=lambda: (replacement.acquire(), replacement_acquired.set())
            )
            acquire_thread.start()
            assert not replacement_acquired.wait(timeout=0.05), trigger

            finish_stop.set()
            shutdown_thread.join(timeout=2)
            acquire_thread.join(timeout=2)

            assert replacement_acquired.is_set(), trigger
            state = json.loads(replacement.state_path.read_text(encoding="utf-8"))
            assert set(state["clients"]) == {"replacement"}, trigger


def test_lease_snapshot_pid_reuse_and_identity_compatibility(tmp_path, monkeypatch):
    # Read-only lease queries filter a reused client PID without rewriting the lease file.
    for auto_stop in (False, True):
        runtime = GatewayRuntime(paths=_paths(tmp_path / f"readonly-{auto_stop}"), platform_name="Linux")
        identity = "same-pid:first-process"
        with monkeypatch.context() as mp:
            mp.setattr(runtime, "_is_pid_running", lambda _pid: True)
            mp.setattr(runtime, "_process_identity", lambda _pid: identity)
            client = GatewayClientLease(runtime, kind="tui", pid=12345, token="client")
            client.acquire()
            if auto_stop:
                _mark_ephemeral(client)
            original = client.state_path.read_bytes()
            os.utime(client.state_path, (1, 1))
            modified_at = client.state_path.stat().st_mtime_ns

            for identity, expected_clients in (
                ("same-pid:first-process", 1),
                ("same-pid:replacement-process", 0),
            ):
                snapshot = client.snapshot()
                status = runtime.status()
                assert snapshot.auto_stop is auto_stop
                assert snapshot.clients == status.clients == expected_clients
                assert status.lifetime == ("on_demand" if auto_stop else "explicit")
                assert client.state_path.read_bytes() == original
                assert client.state_path.stat().st_mtime_ns == modified_at

    # Legacy localized Darwin lease identity stays compatible with stable darwin:* identity.
    legacy_runtime = GatewayRuntime(paths=_paths(tmp_path / "darwin-legacy"), platform_name="Darwin")
    started_at = int(time.mktime((2026, 8, 18, 2, 17, 54, -1, -1, -1)))
    legacy_identity = "42:二  8/18 02:17:54 2026"
    with monkeypatch.context() as mp:
        mp.setattr(legacy_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(legacy_runtime, "_process_identity", lambda _pid: legacy_identity)
        legacy_client = GatewayClientLease(legacy_runtime, kind="webui", pid=12345, token="client")
        legacy_client.acquire()
        _mark_ephemeral(legacy_client)
        legacy_identity = f"darwin:42:{started_at}:123456"
        snapshot = legacy_client.snapshot()
        assert snapshot.auto_stop is True
        assert snapshot.clients == 1

    # Darwin lease keeps identity=None for old readers while using stable_identity to detect reuse.
    darwin_runtime = GatewayRuntime(paths=_paths(tmp_path / "darwin-reuse"), platform_name="Darwin")
    darwin_identity = "darwin:42:1786992348:123456"
    with monkeypatch.context() as mp:
        mp.setattr(darwin_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(darwin_runtime, "_process_identity", lambda _pid: darwin_identity)
        darwin_client = GatewayClientLease(darwin_runtime, kind="tui", pid=12345, token="client")
        darwin_client.acquire()
        _mark_ephemeral(darwin_client)
        record = json.loads(darwin_client.state_path.read_text(encoding="utf-8"))["clients"]["client"]
        assert record["identity"] is None
        assert record["stable_identity"] == darwin_identity
        darwin_identity = "darwin:42:1786992348:654321"
        assert darwin_client.snapshot().clients == 0

    # Unavailable identity probe keeps an otherwise running client lease intact.
    unavail_runtime = GatewayRuntime(paths=_paths(tmp_path / "unavail-probe"), platform_name="Darwin")
    probe_identity: str | None = "created-at"
    with monkeypatch.context() as mp:
        mp.setattr(unavail_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(unavail_runtime, "_process_identity", lambda _pid: probe_identity)
        unavail_client = GatewayClientLease(unavail_runtime, kind="tui", pid=12345, token="client")
        unavail_client.acquire()
        _mark_ephemeral(unavail_client)
        probe_identity = None
        snapshot = unavail_client.snapshot()
        assert snapshot.auto_stop is True
        assert snapshot.clients == 1

    # Windows lease prunes a reused PID when creation time changes.
    win_runtime = GatewayRuntime(paths=_paths(tmp_path / "win-reuse"), platform_name="Windows")
    win_identity = "filetime:first-process"
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.process_runtime._platform_name", lambda: "Windows")
        mp.setattr("nanobot.process_runtime._windows_process_identity", lambda _pid: win_identity)
        win_client = GatewayClientLease(win_runtime, kind="tui", pid=12345, token="client")
        win_client.acquire()
        _mark_ephemeral(win_client)
        win_identity = "filetime:replacement-process"
        snapshot = win_client.snapshot()
        assert snapshot.auto_stop is True
        assert snapshot.clients == 0


def test_client_monitor_persistence_and_transition_lock_yield(tmp_path, monkeypatch):
    # Monitor persists lease state only when live client membership changes.
    for auto_stop in (False, True):
        runtime = GatewayRuntime(paths=_paths(tmp_path / f"monitor-{auto_stop}"), platform_name="Linux")
        live_pids = {12345, 12346}
        with monkeypatch.context() as mp:
            mp.setattr(runtime, "_is_pid_running", lambda pid: pid in live_pids)
            mp.setattr(runtime, "_process_identity", lambda pid: pid)
            first = GatewayClientLease(runtime, kind="tui", pid=12345, token="first")
            second = GatewayClientLease(runtime, kind="webui", pid=12346, token="second")
            first.acquire()
            second.acquire()
            if auto_stop:
                _mark_ephemeral(first)
            monitor = GatewayClientLease(runtime, kind="gateway-monitor")

            def poll_without_writing(mon=monitor):
                before = mon.state_path.read_bytes()
                os.utime(mon.state_path, (1, 1))
                modified_at = mon.state_path.stat().st_mtime_ns
                assert mon.begin_orphan_shutdown() is False
                assert mon.state_path.read_bytes() == before
                assert mon.state_path.stat().st_mtime_ns == modified_at

            poll_without_writing()
            poll_without_writing()
            live_pids.remove(first.pid)
            assert monitor.begin_orphan_shutdown() is False
            state = json.loads(monitor.state_path.read_text(encoding="utf-8"))
            assert set(state["clients"]) == {"second"}
            assert bool(state.get("auto_stop")) is auto_stop
            poll_without_writing()

            live_pids.remove(second.pid)
            assert monitor.begin_orphan_shutdown() is auto_stop
            if auto_stop:
                assert json.loads(monitor.state_path.read_text(encoding="utf-8")) == {
                    "auto_stop": True,
                    "clients": {},
                    "stopping": True,
                }
            else:
                assert not monitor.state_path.exists()
                assert monitor.begin_orphan_shutdown() is False
                assert not monitor.state_path.exists()

    # Orphan shutdown yields while an explicit lifecycle transition holds the transition lock.
    lock_runtime = GatewayRuntime(paths=_paths(tmp_path / "lock-yield"))
    lock_lease = GatewayClientLease(lock_runtime, kind="gateway-monitor")
    _mark_ephemeral(lock_lease)
    with lock_runtime._transition_lock():
        assert lock_lease.begin_orphan_shutdown() is False
        assert "stopping" not in json.loads(lock_lease.state_path.read_text(encoding="utf-8"))
    assert lock_lease.begin_orphan_shutdown() is True


async def test_client_monitor_orphan_shutdown_and_replacement_blocking(tmp_path, monkeypatch):
    # Monitor sets shutdown_event and marks stopping when an on-demand gateway is orphaned.
    orphan_runtime = GatewayRuntime(paths=_paths(tmp_path / "orphan"), platform_name="Linux")
    orphan_lease = GatewayClientLease(orphan_runtime, kind="gateway-monitor")
    _mark_ephemeral(orphan_lease)
    shutdown_event = asyncio.Event()

    orphaned = await monitor_gateway_clients(
        orphan_lease,
        shutdown_event,
        poll_interval_s=0.001,
    )
    assert orphaned is True
    assert shutdown_event.is_set()
    assert json.loads(orphan_lease.state_path.read_text(encoding="utf-8"))["stopping"] is True

    # Monitor blocks replacement lease acquisition until the exiting gateway releases its state.
    block_runtime = GatewayRuntime(paths=_paths(tmp_path / "block"), platform_name="Linux")
    with monkeypatch.context() as mp:
        mp.setattr(block_runtime, "_process_identity", lambda pid: pid)
        mp.setattr(block_runtime, "_is_pid_running", lambda _pid: True)
        block_runtime._write_state({"pid": os.getpid(), "identity": os.getpid()})
        monitor = GatewayClientLease(block_runtime, kind="gateway-monitor")
        _mark_ephemeral(monitor)
        block_shutdown = asyncio.Event()

        assert await monitor_gateway_clients(
            monitor,
            block_shutdown,
            poll_interval_s=0.001,
        ) is True

        replacement = GatewayClientLease(block_runtime, kind="webui", token="replacement")
        replacement_acquired = threading.Event()
        acquire_thread = threading.Thread(
            target=lambda: (replacement.acquire(), replacement_acquired.set())
        )
        acquire_thread.start()
        assert not replacement_acquired.wait(timeout=0.05)

        block_runtime._release_current_process()
        acquire_thread.join(timeout=2)

        assert replacement_acquired.is_set()
        state = json.loads(replacement.state_path.read_text(encoding="utf-8"))
        assert set(state["clients"]) == {"replacement"}
        assert "stopping" not in state


def test_status_handles_stale_unavailable_and_degraded_gateway_states(tmp_path, monkeypatch):
    # Dead PID clears stale state.
    dead_runtime = GatewayRuntime(paths=_paths(tmp_path / "dead"), platform_name="Linux")
    dead_runtime.paths.run_dir.mkdir(parents=True)
    dead_runtime.paths.state_path.write_text('{"pid": 12345, "identity": 12345}', encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(dead_runtime, "_is_pid_running", lambda _pid: False)
        status = dead_runtime.status()
    assert status.running is False
    assert status.reason == "stale_state"
    assert not dead_runtime.paths.state_path.exists()

    # Changed PID identity clears stale state.
    reused_runtime = GatewayRuntime(paths=_paths(tmp_path / "reused"), platform_name="Linux")
    reused_runtime.paths.run_dir.mkdir(parents=True)
    reused_runtime.paths.state_path.write_text('{"pid": 12345, "identity": 111}', encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(reused_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(reused_runtime, "_process_identity", lambda _pid: 222)
        status = reused_runtime.status()
    assert status.running is False
    assert status.reason == "stale_state"
    assert not reused_runtime.paths.state_path.exists()

    # Temporarily unavailable identity probe keeps live state intact.
    unavail_runtime = GatewayRuntime(paths=_paths(tmp_path / "unavail"), platform_name="Darwin")
    unavail_runtime.paths.run_dir.mkdir(parents=True)
    unavail_runtime.paths.state_path.write_text(
        '{"pid": 12345, "identity": "created-at"}',
        encoding="utf-8",
    )
    with monkeypatch.context() as mp:
        mp.setattr(unavail_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(unavail_runtime, "_process_identity", lambda _pid: None)
        status = unavail_runtime.status()
    assert status.running is True
    assert status.reason == "identity_unavailable"
    assert unavail_runtime.paths.state_path.exists()

    # Live process with unhealthy websocket reports running=True, ready=False.
    degraded_runtime = GatewayRuntime(paths=_paths(tmp_path / "degraded"), platform_name="Linux")
    degraded_runtime.paths.run_dir.mkdir(parents=True)
    degraded_runtime.paths.state_path.write_text(
        json.dumps(
            {
                "pid": 12345,
                "identity": 42,
                "port": 18791,
                "health_host": "127.0.0.1",
            }
        ),
        encoding="utf-8",
    )
    with monkeypatch.context() as mp:
        mp.setattr(degraded_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(degraded_runtime, "_process_identity", lambda _pid: 42)
        mp.setattr("nanobot.gateway.runtime._gateway_health_ready", lambda _host, _port: False)
        status = degraded_runtime.status()
    assert status.running is True
    assert status.ready is False
    assert status.reason == "websocket_unavailable"


def test_posix_and_darwin_process_identity_and_legacy_status_matching(tmp_path, monkeypatch):
    # POSIX process identity includes start time and still matches legacy pgid-only state.
    posix_runtime = GatewayRuntime(paths=_paths(tmp_path / "posix"), platform_name="Linux")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.process_runtime._platform_name", lambda: "Linux")
        mp.setattr("nanobot.process_runtime.os.getpgid", lambda _pid: 42, raising=False)
        mp.setattr(posix_runtime, "_posix_process_started_at", lambda _pid: "987654")
        assert posix_runtime.process_identity(12345) == "42:987654"
        assert posix_runtime._record_matches_process({"identity": 42}, 12345) is True

    # Darwin process identity is locale-independent and avoids subprocess calls.
    darwin_runtime = GatewayRuntime(
        paths=_paths(tmp_path / "darwin-locale"),
        platform_name="Darwin",
        subprocess_run=lambda *_args, **_kwargs: pytest.fail(
            "Darwin identities must not depend on localized subprocess output"
        ),
    )
    started_at = int(time.mktime((2026, 8, 18, 2, 17, 54, -1, -1, -1)))
    with monkeypatch.context() as mp:
        mp.setenv("LANG", "zh_CN.UTF-8")
        mp.setenv("LC_ALL", "zh_CN.UTF-8")
        mp.setattr("nanobot.process_runtime._platform_name", lambda: "Darwin")
        mp.setattr(
            "nanobot.process_runtime._darwin_process_birth",
            lambda _pid: (42, started_at, 123456),
        )
        identity = f"darwin:42:{started_at}:123456"
        assert darwin_runtime.process_identity(12345) == identity
        assert darwin_runtime.process_identity_record(12345) == {
            "identity": 42,
            "stable_identity": identity,
        }
        assert darwin_runtime._record_matches_process({"identity": 42}, 12345) is True

    # Darwin status discovers a legacy localized state file.
    legacy_runtime = GatewayRuntime(paths=_paths(tmp_path / "darwin-legacy"), platform_name="Darwin")
    legacy_runtime.paths.run_dir.mkdir(parents=True)
    legacy_runtime.paths.state_path.write_text(
        '{"pid": 12345, "identity": "42:二  8/18 02:17:54 2026"}',
        encoding="utf-8",
    )
    with monkeypatch.context() as mp:
        mp.setattr(legacy_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(
            legacy_runtime,
            "_process_identity",
            lambda _pid: f"darwin:42:{started_at}:123456",
        )
        status = legacy_runtime.status()
    assert status.running is True
    assert status.reason == "running"
    assert legacy_runtime.paths.state_path.exists()

    # Darwin status prefers stable_identity over compatibility pgid to catch PID reuse.
    stable_runtime = GatewayRuntime(paths=_paths(tmp_path / "darwin-stable"), platform_name="Darwin")
    stable_runtime.paths.run_dir.mkdir(parents=True)
    stable_runtime.paths.state_path.write_text(
        json.dumps(
            {
                "pid": 12345,
                "identity": 42,
                "stable_identity": "darwin:42:1786992348:123456",
            }
        ),
        encoding="utf-8",
    )
    with monkeypatch.context() as mp:
        mp.setattr(stable_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(
            stable_runtime,
            "_process_identity",
            lambda _pid: "darwin:42:1786992348:654321",
        )
        status = stable_runtime.status()
    assert status.running is False
    assert status.reason == "stale_state"
    assert not stable_runtime.paths.state_path.exists()


def test_process_probes_respect_host_platform_safety_and_zombies(tmp_path, monkeypatch):
    # Windows process probe never calls os.kill(pid, 0) (which sends CTRL_C on Windows).
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.process_runtime._windows_process_identity",
            lambda pid: "created-at" if pid == 12345 else None,
        )
        mp.setattr(
            "nanobot.process_runtime.os.kill",
            lambda *_args: pytest.fail("Windows process probes must not call os.kill(pid, 0)"),
        )
        assert process_is_running(12345, platform_name="Windows") is True
        assert process_is_running(54321, platform_name="Windows") is False

        # Windows host remains safe even when target platform_name is POSIX.
        mp.setattr("nanobot.process_runtime._platform_name", lambda: "Windows")
        assert process_is_running(12345, platform_name="Linux") is True
        assert process_is_running(54321, platform_name="Darwin") is False

        # Windows host identity avoids POSIX os.getpgid even when target platform is Linux.
        runtime = GatewayRuntime(paths=_paths(tmp_path), platform_name="Linux")
        mp.setattr(
            "nanobot.process_runtime.os.getpgid",
            lambda *_args: pytest.fail("Windows process identities must not use POSIX APIs"),
            raising=False,
        )
        assert runtime.process_identity(12345) == "created-at"

    # POSIX process probe treats a zombie (Z+) process as stopped.
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.process_runtime._platform_name", lambda: "Darwin")
        mp.setattr("nanobot.process_runtime.os.kill", lambda *_args: None)
        mp.setattr(
            "nanobot.process_runtime.subprocess.run",
            lambda *_args, **_kwargs: SimpleNamespace(stdout="Z+"),
        )
        assert process_is_running(12345, platform_name="Darwin") is False


@pytest.mark.skipif(
    os.name != "nt" or sys.prefix == sys.base_prefix,
    reason="requires a Windows virtualenv launcher",
)
def test_managed_background_hands_off_virtualenv_launcher_pid(tmp_path: Path) -> None:
    marker = tmp_path / "managed-foreground.marker"
    runtime = _ManagedForegroundChildRuntime(data_dir=tmp_path, marker=marker)

    result = runtime.start_on_demand(GatewayStartOptions(port=18790))
    launcher = runtime._owned_process
    assert isinstance(launcher, subprocess.Popen)
    try:
        claimed_pid = _wait_for_claim(launcher, marker)

        status = runtime.status()
        assert result.ok is True
        assert claimed_pid != launcher.pid
        assert status.pid == claimed_pid
        assert status.launch_mode == "background"
        assert status.lifetime == "on_demand"
    finally:
        if runtime.status().running:
            runtime.stop(timeout_s=3)
        launcher.wait(timeout=3)


@pytest.mark.skipif(os.name != "nt", reason="requires Windows process identity APIs")
def test_windows_identity_polling_reuses_pointer_types(tmp_path, monkeypatch):
    import ctypes

    pointer_types = set()
    pointer = ctypes.POINTER

    def record_pointer_type(cls):
        result = pointer(cls)
        pointer_types.add(result)
        return result

    monkeypatch.setattr(ctypes, "POINTER", record_pointer_type)
    runtime = GatewayRuntime(paths=_paths(tmp_path))
    pid = os.getpid()
    identity = runtime.process_identity(pid)
    assert isinstance(identity, str) and identity.isdecimal()
    warmed_types = pointer_types.copy()

    for _ in range(100):
        assert runtime.process_identity(pid) == identity

    # Fresh pointer types remain cached on Python versions before 3.14.
    assert pointer_types == warmed_types


@pytest.mark.skipif(sys.platform != "darwin", reason="requires macOS proc_pidinfo")
def test_darwin_live_process_identity_is_stable(tmp_path):
    runtime = GatewayRuntime(paths=_paths(tmp_path), platform_name="Darwin")

    first = runtime.process_identity(os.getpid())
    second = runtime.process_identity(os.getpid())

    assert isinstance(first, str)
    assert first.startswith("darwin:")
    assert second == first


def test_stop_termination_timeout_boundary_reaping_and_unverified_pid(tmp_path, monkeypatch):
    # Reaps an owned child immediately without consuming shutdown timeout sleeps.
    process = PollableProcess()
    sleeps: list[float] = []
    reap_runtime = GatewayRuntime(
        paths=_paths(tmp_path / "reap"),
        platform_name="Darwin",
        popen=lambda *_args, **_kwargs: process,
        sleep=sleeps.append,
    )
    with monkeypatch.context() as mp:
        mp.setattr(reap_runtime, "_process_identity", lambda _pid: 12345)
        mp.setattr("nanobot.process_runtime.os.getsid", lambda _pid: process.pid, raising=False)
        mp.setattr(
            "nanobot.process_runtime.os.killpg",
            lambda _pgid, _signal: setattr(process, "returncode", -15),
            raising=False,
        )
        assert reap_runtime.start_background(GatewayStartOptions(port=18790)).ok is True
        sleeps.clear()
        reap_result = reap_runtime.stop(timeout_s=20)
    assert reap_result.ok is True
    assert sleeps == []

    # Refuses to signal a process when identity cannot be verified.
    unverified_runtime = GatewayRuntime(paths=_paths(tmp_path / "unverified"), platform_name="Darwin")
    unverified_runtime.paths.run_dir.mkdir(parents=True)
    unverified_runtime.paths.state_path.write_text(
        '{"pid": 12345, "identity": "created-at"}',
        encoding="utf-8",
    )
    with monkeypatch.context() as mp:
        mp.setattr(unverified_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(unverified_runtime, "_process_identity", lambda _pid: None)
        mp.setattr(
            unverified_runtime,
            "_terminate",
            lambda *_args, **_kwargs: pytest.fail("an unverified PID must not be signalled"),
        )
        unverified_result = unverified_runtime.stop()
    assert unverified_result.ok is False
    assert unverified_result.message == "gateway_identity_unavailable"
    assert unverified_result.status.running is True
    assert unverified_runtime.paths.state_path.exists()

    # Terminates recorded process and removes state file on success.
    term_runtime = GatewayRuntime(paths=_paths(tmp_path / "terminate"), platform_name="Linux")
    term_runtime.paths.run_dir.mkdir(parents=True)
    term_runtime.paths.state_path.write_text('{"pid": 12345, "identity": 12345}', encoding="utf-8")
    terminated: list[int] = []

    def fake_terminate(pid, timeout_s):
        terminated.append(pid)
        return True

    with monkeypatch.context() as mp:
        mp.setattr(term_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(term_runtime, "_process_identity", lambda _pid: 12345)
        mp.setattr(term_runtime, "_terminate", fake_terminate)
        term_result = term_runtime.stop()
    assert term_result.ok is True
    assert terminated == [12345]
    assert not term_runtime.paths.state_path.exists()

    # Keeps state when process survives past shutdown timeout.
    timeout_runtime = GatewayRuntime(paths=_paths(tmp_path / "timeout"), platform_name="Linux")
    timeout_runtime.paths.run_dir.mkdir(parents=True)
    timeout_runtime.paths.state_path.write_text('{"pid": 12345, "identity": 12345}', encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(timeout_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr(timeout_runtime, "_process_identity", lambda _pid: 12345)
        mp.setattr(timeout_runtime, "_terminate", lambda _pid, timeout_s: False)
        timeout_result = timeout_runtime.stop(timeout_s=0)
    assert timeout_result.ok is False
    assert timeout_result.message == "gateway_stop_timeout"
    assert timeout_result.status.running is True
    assert timeout_result.status.reason == "stop_timeout"
    assert timeout_runtime.paths.state_path.exists()

    # Succeeds when process finishes exiting right at the timeout boundary.
    boundary_runtime = GatewayRuntime(paths=_paths(tmp_path / "boundary"), platform_name="Linux")
    running = GatewayStatus(
        running=True,
        pid=12345,
        state_path=boundary_runtime.paths.state_path,
        log_path=boundary_runtime.paths.log_path,
    )
    stopped = GatewayStatus(
        running=False,
        pid=None,
        state_path=boundary_runtime.paths.state_path,
        log_path=boundary_runtime.paths.log_path,
        reason="stop_timeout",
    )
    statuses = iter([running, stopped])
    with monkeypatch.context() as mp:
        mp.setattr(boundary_runtime, "status", lambda **_kwargs: next(statuses))
        mp.setattr(boundary_runtime, "_read_state", lambda: {"pid": 12345, "identity": 12345})
        mp.setattr(boundary_runtime, "_process_identity_match", lambda *_args: "match")
        mp.setattr(boundary_runtime, "_terminate", lambda *_args, **_kwargs: False)
        boundary_result = boundary_runtime.stop(timeout_s=0)
    assert boundary_result.ok is True
    assert boundary_result.message == "gateway_stopped"
    assert boundary_result.status.running is False


def test_windows_termination_targets_process_tree_and_avoids_reused_pid(tmp_path, monkeypatch):
    # _terminate_windows uses taskkill on only the recorded process tree and avoids os.kill.
    taskkill_calls: list[dict] = []
    wait_timeouts: list[int | float] = []

    def fake_run(command, **kwargs):
        taskkill_calls.append({"command": command, "kwargs": kwargs})

    managed = ManagedProcessRuntime(
        paths=_paths(tmp_path / "tree"),
        platform_name="Windows",
        subprocess_run=fake_run,
        sleep=lambda _seconds: None,
    )

    def fake_wait_for_exit(_pid, _timeout_s):
        wait_timeouts.append(_timeout_s)
        return bool(taskkill_calls)

    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.process_runtime.os.kill",
            lambda *_args: pytest.fail("Windows termination must not broadcast a console event"),
        )
        mp.setattr(managed, "_wait_for_exit", fake_wait_for_exit)
        assert managed._terminate_windows(12345, timeout_s=20) is True
    assert wait_timeouts == [2]
    assert taskkill_calls == [
        {
            "command": ["taskkill", "/PID", "12345", "/T", "/F"],
            "kwargs": {
                "check": False,
                "stdout": subprocess.DEVNULL,
                "stderr": subprocess.DEVNULL,
                "timeout": 2,
            },
        }
    ]

    # Windows stop never force-kills a PID that was reused during the graceful shutdown window.
    killed = []
    grace_runtime = GatewayRuntime(
        paths=_paths(tmp_path / "grace-reuse"),
        platform_name="Windows",
        subprocess_run=lambda *args, **kwargs: killed.append(args),
    )
    identity = "original-process"
    grace_runtime._write_state({"pid": 12345, "identity": identity, "shutdown_token": "a" * 32})

    def exit_and_reuse_pid(_pid, _timeout):
        nonlocal identity
        identity = "replacement-process"
        return False

    with monkeypatch.context() as mp:
        mp.setattr(grace_runtime, "_process_identity", lambda _pid: identity)
        mp.setattr(grace_runtime, "_is_pid_running", lambda _pid: True)
        mp.setattr("nanobot.gateway.runtime.request_windows_shutdown", lambda *_args: True)
        mp.setattr(grace_runtime, "_wait_for_exit", exit_and_reuse_pid)
        result = grace_runtime.stop(timeout_s=1)
    assert result.status.running is False
    assert killed == []
