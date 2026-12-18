import hashlib
import io
import json
import os
import subprocess
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest
import typer

import nanobot.cli.tui_launcher as tui_launcher
from nanobot.cli.agent import agent
from nanobot.cli.tui_launcher import (
    TuiSessionError,
    TuiUnavailableError,
    _download_release_tui,
    _ensure_gateway,
    _initial_tui_chat_id,
    _initial_tui_workspace,
    _resolve_source_tui_command,
    _websocket_chat_id,
    launch_tui,
    resolve_tui_command,
)
from nanobot.config.schema import Config, ModelPresetConfig


def _release_archive(
    asset: str,
    *,
    binary: bytes = b"native-tui",
    omit: str | None = None,
) -> tuple[bytes, bytes]:
    files = {
        asset: binary,
        **{name: f"contents of {name}\n".encode() for name in tui_launcher._TUI_RELEASE_FILES},
    }
    if omit:
        files.pop(omit)
    manifest = "".join(
        f"{hashlib.sha256(content).hexdigest()}  {name}\n" for name, content in files.items()
    ).encode()
    files["MANIFEST.sha256"] = manifest
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    payload = output.getvalue()
    archive_name = f"{asset}.zip"
    checksum = f"{hashlib.sha256(payload).hexdigest()}  {archive_name}\n".encode()
    return payload, checksum


def test_tui_session_and_workspace_resolution(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    for session_id, expected in (("websocket:abc", "abc"), ("abc", "abc")):
        assert _websocket_chat_id(session_id) == expected

    with pytest.raises(TuiSessionError, match="only WebSocket sessions"):
        _websocket_chat_id("telegram:123")

    assert _initial_tui_chat_id(None) is None
    assert _initial_tui_chat_id("websocket:chosen") == "chosen"

    launch_directory = tmp_path / "project"
    override = tmp_path / "override"
    launch_directory.mkdir()
    monkeypatch.chdir(launch_directory)
    assert _initial_tui_workspace(None) == launch_directory.resolve()
    assert _initial_tui_workspace(str(override)) == override.resolve()


def test_launch_tui_env_failure_recovery_and_detach(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from nanobot.cli import webui_support

    # 1. Passes canonical model preset and expected env vars, releases lease without waiting
    with monkeypatch.context() as mp:
        config = Config(channels={"websocket": {"tokenIssueSecret": "bootstrap-secret"}})
        config.model_presets["Deep Research"] = ModelPresetConfig(model="openai/gpt-5.6")
        config.agents.defaults.model_preset = "Deep Research"
        captured: dict[str, str] = {}
        events: list[str] = []
        released: list[bool] = []

        class FakeLease:
            def release(self, *, wait_for_stop: bool = True) -> None:
                assert wait_for_stop is False
                released.append(True)

        def ensure_gateway(*args: object, **kwargs: object) -> SimpleNamespace:
            assert events == ["spawned"]
            return SimpleNamespace(base_url="http://127.0.0.1:8765", lease=FakeLease())

        class FakeProcess:
            def wait(self) -> int:
                events.append("waited")
                return 0

        def popen(command: list[str], *, env: dict[str, str]) -> FakeProcess:
            assert command == ["nanobot-tui"]
            captured.update(env)
            events.append("spawned")
            return FakeProcess()

        mp.setattr("nanobot.cli.tui_launcher.resolve_tui_command", lambda: ["nanobot-tui"])
        mp.setattr("nanobot.cli.tui_launcher._ensure_gateway", ensure_gateway)
        mp.setattr("nanobot.cli.tui_launcher.subprocess.Popen", popen)

        result = launch_tui(
            config, config_path=tmp_path / "config.json",
            workspace_override=None, session_id=None, theme="auto",
        )
        assert result == 0
        assert captured["NANOBOT_TUI_MODEL"] == "openai/gpt-5.6"
        assert captured["NANOBOT_TUI_MODEL_PRESET"] == "Deep Research"
        assert captured["NANOBOT_TUI_WORKSPACE"] == str(Path.cwd().resolve())
        assert captured["NANOBOT_TUI_BOOTSTRAP_URL"] == "http://127.0.0.1:8765/webui/bootstrap"
        assert captured["NANOBOT_TUI_HEALTH_URL"] == "http://127.0.0.1:18790/health"
        assert captured["NANOBOT_TUI_BOOTSTRAP_SECRET"] == "bootstrap-secret"
        for absent in ("NANOBOT_TUI_WS_URL", "NANOBOT_TUI_API_TOKEN", "NANOBOT_TUI_CHAT_ID", "NANOBOT_TUI_STATE_PATH"):
            assert absent not in captured
        assert events == ["spawned", "waited"]
        assert released == [True]

    # 2. Terminates TUI process when gateway startup fails
    with monkeypatch.context() as mp:
        terminated: list[bool] = []

        class FakeFailProcess:
            def poll(self) -> None:
                return None

            def terminate(self) -> None:
                terminated.append(True)

            def wait(self, timeout: float | None = None) -> int:
                assert timeout == 5
                return 1

        def fail_gateway(*args: object, **kwargs: object) -> None:
            raise RuntimeError("gateway failed")

        mp.setattr("nanobot.cli.tui_launcher.resolve_tui_command", lambda: ["nanobot-tui"])
        mp.setattr("nanobot.cli.tui_launcher.subprocess.Popen", lambda *args, **kwargs: FakeFailProcess())
        mp.setattr("nanobot.cli.tui_launcher._ensure_gateway", fail_gateway)

        with pytest.raises(RuntimeError, match="gateway failed"):
            launch_tui(
                Config(), config_path=tmp_path / "config.json",
                workspace_override=None, session_id=None, theme="dark",
            )
        assert terminated == [True]

    # 3. Keeps TUI alive while existing gateway is recovering without readiness probing
    with monkeypatch.context() as mp:
        cfg3 = Config()
        events3: list[str] = []
        status_calls = 0

        class FakeRecoverRuntime:
            def __init__(self, *, paths: object) -> None:
                self.paths = paths

            def status(self) -> SimpleNamespace:
                nonlocal status_calls
                status_calls += 1
                return SimpleNamespace(
                    running=True, port=cfg3.gateway.port, ready=False, log_path=tmp_path / "gateway.log",
                )

        class FakeRecoverProcess:
            def poll(self) -> None:
                return None

            def terminate(self) -> None:
                events3.append("terminated")

            def wait(self, timeout: float | None = None) -> int:
                assert timeout is None
                events3.append("waited")
                return 0

        mp.setattr("nanobot.gateway.GatewayRuntime", FakeRecoverRuntime)
        mp.setattr("nanobot.cli.tui_launcher.resolve_tui_command", lambda: ["nanobot-tui"])
        mp.setattr(
            tui_launcher, "subprocess",
            SimpleNamespace(Popen=lambda *args, **kwargs: FakeRecoverProcess(), TimeoutExpired=subprocess.TimeoutExpired),
        )
        mp.setattr(
            "nanobot.cli.tui_launcher._webui_endpoint_reachable",
            lambda _url: pytest.fail("launcher must not probe readiness for a live recovering gateway"),
        )
        res3 = launch_tui(cfg3, config_path=tmp_path / "config.json", workspace_override=None, session_id=None, theme="auto")
        assert res3 == 0
        assert status_calls == 1
        assert events3 == ["waited"]

    # 4. Promotes gateway to persistent on detach exit code and handles stop/resume/OSC7577_TOKEN
    with monkeypatch.context() as mp:
        events4: list[str] = []
        captured4: dict[str, str] = {}

        class FakeDetachLease:
            def mark_persistent(self) -> bool:
                events4.append("promoted")
                return True

            def release(self, *, wait_for_stop: bool = True) -> None:
                assert wait_for_stop is False
                events4.append("released")

        class FakeDetachProcess:
            def wait(self) -> int:
                events4.append("waited")
                return tui_launcher._TUI_DETACH_EXIT_CODE

        def popen4(command: list[str], *, env: dict[str, str]) -> FakeDetachProcess:
            assert command == ["nanobot-tui"]
            captured4.update(env)
            return FakeDetachProcess()

        mp.setattr("nanobot.cli.tui_launcher.resolve_tui_command", lambda: ["nanobot-tui"])
        mp.setattr("nanobot.cli.tui_launcher.subprocess.Popen", popen4)
        mp.setattr(
            "nanobot.cli.tui_launcher._ensure_gateway",
            lambda *args, **kwargs: SimpleNamespace(base_url="http://127.0.0.1:8765", lease=FakeDetachLease()),
        )
        mp.setattr(webui_support.shutil, "which", lambda name: "/usr/local/bin/nanobot" if name == "nanobot" else None)
        config_path = tmp_path / "custom config" / "config.json"
        workspace = tmp_path / "custom workspace"
        mp.setenv("OSC7577_TOKEN", "test-pane-token")
        res4 = launch_tui(
            Config(), config_path=config_path, workspace_override=str(workspace), session_id=None, theme="auto",
        )
        assert res4 == 0
        assert events4 == ["waited", "promoted", "released"]
        expected_stop = (
            f'nanobot gateway stop --config "{config_path}" --workspace "{workspace.resolve()}"'
            if webui_support.sys.platform == "win32"
            else f"nanobot gateway stop --config '{config_path}' --workspace '{workspace.resolve()}'"
        )
        assert captured4["NANOBOT_TUI_GATEWAY_STOP_COMMAND"] == expected_stop
        assert captured4["OSC7577_TOKEN"] == "test-pane-token"
        assert "OSC7577_TOKEN" not in os.environ
        assert json.loads(captured4["NANOBOT_TUI_RESUME_ARGS"]) == [
            "agent", "--config", str(config_path), "--workspace", str(workspace.resolve()),
        ]


def test_resolve_tui_command_and_source_checkout(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # 1. Explicit NANOBOT_TUI_BIN must exist
    with monkeypatch.context() as mp:
        mp.setenv("NANOBOT_TUI_BIN", str(tmp_path / "missing"))
        with pytest.raises(TuiUnavailableError, match="does not exist"):
            resolve_tui_command()

    # 2. Windows ARM64 fails explicitly
    with monkeypatch.context() as mp:
        mp.delenv("NANOBOT_TUI_BIN", raising=False)
        mp.setattr("nanobot.cli.tui_launcher.platform.system", lambda: "Windows")
        mp.setattr("nanobot.cli.tui_launcher.platform.machine", lambda: "ARM64")
        with pytest.raises(TuiUnavailableError, match="Windows ARM64"):
            resolve_tui_command()

    # 3. Source checkout does not fall back to release TUI when bun is unavailable
    with monkeypatch.context() as mp:
        src1 = tmp_path / "tui_no_bun"
        src1.mkdir()
        mp.delenv("NANOBOT_TUI_BIN", raising=False)
        mp.setattr("nanobot.cli.tui_launcher._source_checkout_tui_dir", lambda: src1)

        def unavailable(*, source_tui):
            assert source_tui
            raise tui_launcher.BunUnavailableError("Bun download failed")

        mp.setattr(tui_launcher, "ensure_bun", unavailable)
        mp.setattr(
            "nanobot.cli.tui_launcher._download_release_tui",
            lambda _asset: pytest.fail("a source checkout must not download a release TUI"),
        )
        with pytest.raises(TuiUnavailableError, match="Bun download failed"):
            resolve_tui_command()

    # 4. Source checkout detection requires both tui/package.json and pyproject.toml
    with monkeypatch.context() as mp:
        project_root = tmp_path / "project"
        module_path = project_root / "nanobot" / "cli" / "tui_launcher.py"
        src2 = project_root / "tui"
        module_path.parent.mkdir(parents=True)
        src2.mkdir()
        mp.setattr(tui_launcher, "__file__", str(module_path))
        assert tui_launcher._source_checkout_tui_dir() is None
        (src2 / "package.json").write_text("{}", encoding="utf-8")
        assert tui_launcher._source_checkout_tui_dir() is None
        (project_root / "pyproject.toml").write_text("[project]\n", encoding="utf-8")
        assert tui_launcher._source_checkout_tui_dir() == src2

    # 5. Source checkout refreshes locked dependencies with bun install --frozen-lockfile
    with monkeypatch.context() as mp:
        src3 = tmp_path / "tui_install_ok"
        (src3 / "node_modules" / "@opentui" / "core").mkdir(parents=True)
        bun = str(tmp_path / "bun")
        Path(bun).write_bytes(b"runtime")

        def install(command: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            assert command == [bun, "install", "--frozen-lockfile"]
            assert kwargs["cwd"] == src3
            return subprocess.CompletedProcess(command, 0, "", "")

        mp.setattr("nanobot.cli.tui_launcher.subprocess.run", install)
        mp.setattr("nanobot.cli.tui_launcher.named_executable", lambda executable, **_kwargs: f"{executable}-named")
        assert _resolve_source_tui_command(src3, bun) == [f"{bun}-named", str(src3 / "src" / "index.ts")]

    # 6. Source checkout fails when lockfile refresh returns nonzero
    with monkeypatch.context() as mp:
        src4 = tmp_path / "tui_install_fail"
        src4.mkdir()
        bun4 = tmp_path / "bun4"
        bun4.write_bytes(b"runtime")
        mp.setattr(
            "nanobot.cli.tui_launcher.subprocess.run",
            lambda *args, **kwargs: subprocess.CompletedProcess(args, 1, "", "lockfile mismatch"),
        )
        with pytest.raises(TuiUnavailableError, match="lockfile mismatch"):
            _resolve_source_tui_command(src4, str(bun4))


def test_cli_agent_tui_dispatch_and_validation(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # 1. Interactive agent launches native TUI with forwarded options
    with monkeypatch.context() as mp:
        config = Config()
        config_path = tmp_path / "config.json"
        config_path.write_text("{}", encoding="utf-8")
        launched: dict[str, object] = {}

        def launch(*args: object, **kwargs: object) -> int:
            launched["args"] = args
            launched["kwargs"] = kwargs
            return 0

        mp.setattr("nanobot.cli.agent._load_runtime_config", lambda *_args: config)
        mp.setattr("nanobot.cli.tui_launcher.launch_tui", launch)
        mp.setattr("nanobot.config.loader.get_config_path", lambda: config_path)
        mp.setattr("nanobot.cli.agent.sys.stdin", SimpleNamespace(isatty=lambda: True))
        mp.setattr("nanobot.cli.agent.sys.stdout", SimpleNamespace(isatty=lambda: True))

        agent(
            message=None, session_id="websocket:terminal-chat", workspace=None, config=None,
            markdown=True, logs=False, classic=False, theme="light",
        )
        assert launched["args"] == (config,)
        assert launched["kwargs"] == {
            "config_path": config_path, "workspace_override": None,
            "session_id": "websocket:terminal-chat", "theme": "light",
        }

    # 2. Interactive agent reports TuiUnavailableError without silent fallback
    with monkeypatch.context() as mp:
        output: list[str] = []

        def unavailable(*_args: object, **_kwargs: object) -> int:
            raise TuiUnavailableError("missing sidecar")

        mp.setattr("nanobot.cli.agent._load_runtime_config", lambda *_args: Config())
        mp.setattr("nanobot.cli.agent.console.print", lambda value: output.append(value))
        mp.setattr("nanobot.cli.tui_launcher.launch_tui", unavailable)
        mp.setattr("nanobot.config.loader.get_config_path", lambda: tmp_path / "config.json")
        mp.setattr("nanobot.cli.agent.sys.stdin", SimpleNamespace(isatty=lambda: True))
        mp.setattr("nanobot.cli.agent.sys.stdout", SimpleNamespace(isatty=lambda: True))

        with pytest.raises(typer.Exit) as exc_info:
            agent(
                message=None, session_id=None, workspace=None, config=None,
                markdown=True, logs=False, classic=False, theme="auto",
            )
        assert exc_info.value.exit_code == 1
        assert output == [
            "[red]Native TUI unavailable: missing sidecar[/red]",
            "[dim]Use `nanobot agent --classic` only if you want the old prompt.[/dim]",
        ]

    # 3. Rejects classic session selector, non-TTY, and classic-only options without --classic
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.cli.agent._load_runtime_config", lambda *_args: Config())
        mp.setattr("nanobot.config.loader.get_config_path", lambda: tmp_path / "config.json")
        mp.setattr("nanobot.cli.agent.sys.stdin", SimpleNamespace(isatty=lambda: True))
        mp.setattr("nanobot.cli.agent.sys.stdout", SimpleNamespace(isatty=lambda: True))

        with pytest.raises(typer.BadParameter, match="only WebSocket sessions"):
            agent(
                message=None, session_id="cli:direct", workspace=None, config=None,
                markdown=True, logs=False, classic=False, theme="auto",
            )

        for markdown, logs, option in ((False, False, "--no-markdown"), (True, True, "--logs")):
            with pytest.raises(typer.BadParameter, match=f"{option} requires --classic"):
                agent(
                    message=None, session_id=None, workspace=None, config=None,
                    markdown=markdown, logs=logs, classic=False, theme="auto",
                )

        mp.setattr("nanobot.cli.agent.sys.stdin", SimpleNamespace(isatty=lambda: False))
        with pytest.raises(typer.BadParameter, match="requires an interactive terminal"):
            agent(
                message=None, session_id=None, workspace=None, config=None,
                markdown=True, logs=False, classic=False, theme="auto",
            )


def test_release_tui_download_verification_and_corruption_recovery(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    asset = "nanobot-tui-linux-x64"
    binary = b"native-tui"

    # 1. Verified, cached, and redownloaded on binary or notice corruption
    for mode in ("cached", "corrupt_binary", "corrupt_notices"):
        case_dir = tmp_path / f"release_{mode}"
        case_dir.mkdir()
        archive, checksum = _release_archive(asset, binary=binary)
        downloads: list[str] = []

        def read_asset(url: str, *, max_bytes: int, _cs=checksum, _ar=archive, _dl=downloads) -> bytes:
            _dl.append(url)
            return _cs if url.endswith(".sha256") else _ar

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.cli.tui_launcher.__version__", "9.9.9")
            mp.setattr("nanobot.cli.tui_launcher.get_data_dir", lambda _d=case_dir: _d)
            mp.setattr("nanobot.cli.tui_launcher._read_release_asset", read_asset)

            target = _download_release_tui(asset)
            assert target == case_dir / "bin" / "tui" / "9.9.9" / asset
            assert target.read_bytes() == binary
            for name in (*tui_launcher._TUI_RELEASE_FILES, "MANIFEST.sha256"):
                assert (target.parent / name).is_file()
            assert len(downloads) == 2

            if mode == "cached":
                assert _download_release_tui(asset) == target
                assert len(downloads) == 2
            elif mode == "corrupt_binary":
                target.write_bytes(b"corrupted")
                assert _download_release_tui(asset) == target
                assert target.read_bytes() == binary
                assert len(downloads) == 4
            else:
                notices = target.parent / "THIRD_PARTY_NOTICES.txt"
                notices.write_text("corrupted", encoding="utf-8")
                assert _download_release_tui(asset) == target
                assert notices.read_bytes() == b"contents of THIRD_PARTY_NOTICES.txt\n"
                assert len(downloads) == 4

    # 2. Rejects bad checksum, missing notices, and empty required file
    archive_ok, _ = _release_archive(asset)
    archive_omit, checksum_omit = _release_archive(asset, omit="THIRD_PARTY_NOTICES.txt")
    source = io.BytesIO(archive_ok)
    output = io.BytesIO()
    with zipfile.ZipFile(source) as original, zipfile.ZipFile(output, "w") as rebuilt:
        for entry in original.infolist():
            content = b"" if entry.filename == "SOURCE_OFFER.md" else original.read(entry)
            rebuilt.writestr(entry.filename, content)
    empty_payload = output.getvalue()
    empty_checksum = f"{hashlib.sha256(empty_payload).hexdigest()}  {asset}.zip\n".encode()

    rejection_cases = [
        ("bad_checksum", archive_ok, f"{'0' * 64}  {asset}.zip\n".encode(), "checksum"),
        ("missing_notices", archive_omit, checksum_omit, "archive is incomplete"),
        ("empty_required", empty_payload, empty_checksum, "invalid size"),
    ]
    for name, ar, cs, match in rejection_cases:
        case_dir = tmp_path / f"reject_{name}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.cli.tui_launcher.__version__", "9.9.9")
            mp.setattr("nanobot.cli.tui_launcher.get_data_dir", lambda _d=case_dir: _d)
            mp.setattr(
                "nanobot.cli.tui_launcher._read_release_asset",
                lambda url, *, max_bytes, _ar=ar, _cs=cs: _cs if url.endswith(".sha256") else _ar,
            )
            with pytest.raises(TuiUnavailableError, match=match):
                _download_release_tui(asset)


def test_ensure_gateway_reuse_degraded_and_ephemeral_lease(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # 1. Rejects foreign running gateway on the port
    c1 = tmp_path / "foreign"
    workspace1 = c1 / "workspace"
    workspace1.mkdir(parents=True)
    with monkeypatch.context() as mp:
        cfg = Config()
        cfg.agents.defaults.workspace = str(workspace1)

        class ForeignRuntime:
            def __init__(self, *, paths: object) -> None:
                self.paths = paths

            def status(self) -> SimpleNamespace:
                return SimpleNamespace(running=False, port=None)

        mp.setattr("nanobot.gateway.GatewayRuntime", ForeignRuntime)
        mp.setattr("nanobot.cli.tui_launcher._webui_endpoint_reachable", lambda _url: True)
        with pytest.raises(TuiUnavailableError, match="different nanobot instance"):
            _ensure_gateway(cfg, config_path=c1 / "config.json", workspace_override=str(workspace1))

    # 2. Reuses matching managed instance without stopping it
    c2 = tmp_path / "matching"
    workspace2 = c2 / "workspace"
    workspace2.mkdir(parents=True)
    with monkeypatch.context() as mp:
        cfg = Config()
        cfg.agents.defaults.workspace = str(workspace2)

        class MatchingRuntime:
            def __init__(self, *, paths: object) -> None:
                self.paths = paths

            def status(self) -> SimpleNamespace:
                return SimpleNamespace(running=True, port=cfg.gateway.port)

            def stop(self, *, timeout_s: int) -> None:
                raise AssertionError(f"unowned gateway stopped with timeout {timeout_s}")

        mp.setattr("nanobot.gateway.GatewayRuntime", MatchingRuntime)
        gw = _ensure_gateway(cfg, config_path=c2 / "config.json", workspace_override=str(workspace2))
        assert gw.base_url == "http://127.0.0.1:8765"

    # 3. Reuses degraded live gateway without blocking on readiness probe
    c3 = tmp_path / "degraded"
    c3.mkdir()
    with monkeypatch.context() as mp:
        cfg = Config()
        status_calls = 0

        class DegradedRuntime:
            def __init__(self, *, paths: object) -> None:
                self.paths = paths

            def status(self) -> SimpleNamespace:
                nonlocal status_calls
                status_calls += 1
                return SimpleNamespace(
                    running=True, port=cfg.gateway.port, ready=False, log_path=c3 / "gateway.log",
                )

        mp.setattr("nanobot.gateway.GatewayRuntime", DegradedRuntime)
        mp.setattr(
            "nanobot.cli.tui_launcher._webui_endpoint_reachable",
            lambda _url: pytest.fail("non-blocking reuse must not probe readiness"),
        )
        gw = _ensure_gateway(cfg, config_path=c3 / "config.json", workspace_override=None)
        assert gw.base_url == "http://127.0.0.1:8765"
        assert gw.lease is not None
        assert status_calls == 1
        gw.lease.release(wait_for_stop=False)

    # 4. On-demand gateway started for TUI stops when its last lease exits
    c4 = tmp_path / "ondemand"
    c4.mkdir()
    with monkeypatch.context() as mp:
        cfg = Config()
        started = False
        stopped = False

        class OnDemandRuntime:
            def __init__(self, *, paths: object) -> None:
                self.paths = paths

            def status(self) -> SimpleNamespace:
                return SimpleNamespace(running=started, port=cfg.gateway.port if started else None)

            def start_background(self, _options: object) -> SimpleNamespace:
                nonlocal started
                started = True
                return SimpleNamespace(
                    ok=True, message="gateway_started",
                    status=SimpleNamespace(log_path=c4 / "gateway.log"),
                )

            def start_on_demand(self, options: object) -> SimpleNamespace:
                from nanobot.gateway import GatewayClientLease

                lease = GatewayClientLease(self, kind="test-tui")
                with lease.transition_lock, lease.lifecycle_lock:
                    lease._mark_ephemeral_locked()
                return self.start_background(options)

            def stop(self, *, timeout_s: int) -> SimpleNamespace:
                nonlocal stopped
                assert timeout_s == 20
                stopped = True
                return SimpleNamespace(ok=True, message="gateway_stopped")

            _stop = stop

        mp.setattr("nanobot.gateway.GatewayRuntime", OnDemandRuntime)
        mp.setattr("nanobot.cli.tui_launcher._webui_endpoint_reachable", lambda _url: started)
        gw = _ensure_gateway(cfg, config_path=c4 / "config.json", workspace_override=None)
        assert gw.base_url == "http://127.0.0.1:8765"
        assert started is True
        assert gw.lease is not None
        assert gw.lease.release() is True
        assert stopped is True


def test_launch_tui_and_agent_open_config_view(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    captured_env: dict[str, str] = {}

    class FakeProcess:
        def wait(self) -> int:
            return 0

    def popen(command: list[str], *, env: dict[str, str]) -> FakeProcess:
        assert command == ["nanobot-tui"]
        captured_env.update(env)
        return FakeProcess()

    with monkeypatch.context() as mp:
        mp.setenv("NANOBOT_TUI_OPEN", "stale")
        mp.setattr("nanobot.cli.tui_launcher.resolve_tui_command", lambda: ["nanobot-tui"])
        mp.setattr(
            "nanobot.cli.tui_launcher._ensure_gateway",
            lambda *_a, **_kw: SimpleNamespace(base_url="http://127.0.0.1:8765", lease=None, health_url=None),
        )
        mp.setattr("nanobot.cli.tui_launcher.subprocess.Popen", popen)

        assert launch_tui(
            Config(),
            config_path=tmp_path / "config.json",
            workspace_override=None,
            session_id=None,
            theme="auto",
            initial_view="config",
        ) == 0
        assert captured_env["NANOBOT_TUI_OPEN"] == "config"

        captured_env.clear()
        assert launch_tui(
            Config(),
            config_path=tmp_path / "config.json",
            workspace_override=None,
            session_id=None,
            theme="auto",
        ) == 0
        assert "NANOBOT_TUI_OPEN" not in captured_env

    # Agent command forwards --open config and rejects invalid or non-TUI combinations.
    calls: list[dict[str, object]] = []
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.cli.agent._load_runtime_config", lambda *_a, **_kw: Config())
        existing_cfg = tmp_path / "open_config.json"
        existing_cfg.write_text("{}", encoding="utf-8")
        mp.setattr("nanobot.config.loader.get_config_path", lambda: existing_cfg)
        mp.setattr("nanobot.cli.agent.sys.stdin", SimpleNamespace(isatty=lambda: True))
        mp.setattr("nanobot.cli.agent.sys.stdout", SimpleNamespace(isatty=lambda: True))
        mp.setattr(
            "nanobot.cli.tui_launcher.launch_tui",
            lambda _cfg, **kwargs: (calls.append(kwargs), 0)[1],
        )
        agent(
            message=None,
            session_id=None,
            workspace=None,
            config=None,
            markdown=True,
            logs=False,
            classic=False,
            theme="auto",
            open_view="config",
        )
        assert calls[0]["initial_view"] == "config"

        with pytest.raises(typer.BadParameter, match="must be config"):
            agent(
                message=None, session_id=None, workspace=None, config=None,
                markdown=True, logs=False, classic=False, theme="auto", open_view="other",
            )
        with pytest.raises(typer.BadParameter, match="cannot be combined"):
            agent(
                message="hi", session_id=None, workspace=None, config=None,
                markdown=True, logs=False, classic=False, theme="auto", open_view="config",
            )


def test_cli_agent_bootstraps_fresh_home_and_opens_config(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    from typer.testing import CliRunner

    from nanobot.cli.commands import app
    from nanobot.config import home as instance_home
    from nanobot.config import loader

    monkeypatch.setattr(loader, "_current_config_path", None)
    monkeypatch.setattr(instance_home, "_home_path", None)

    runner = CliRunner()
    fresh_home = tmp_path / "fresh-home"

    # 1. Non-TTY fails cleanly BEFORE creating config or workspace files.
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.cli.agent._interactive_terminal", lambda: False)
        res_non_tty = runner.invoke(app, ["--home", str(fresh_home), "agent"])
    assert res_non_tty.exit_code != 0
    assert not fresh_home.exists()

    # 2. Nested workspace inside home is rejected BEFORE writing config.json.
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.cli.agent._interactive_terminal", lambda: True)
        res_nested = runner.invoke(
            app, ["--home", str(fresh_home), "agent", "--workspace", str(fresh_home)],
        )
    assert res_nested.exit_code == 1, res_nested.output
    assert "chat history must be outside" in "".join(res_nested.output.splitlines())
    assert not (fresh_home / "config.json").exists()

    # 3. First interactive `nanobot --home <fresh> agent` creates config.json,
    #    enables local WebSocket with tokenIssueSecret, syncs workspace templates,
    #    and opens the TUI directly into Quick Start (`initial_view="config"`).
    launched: list[tuple[Config, dict[str, object]]] = []

    def fake_launch(cfg: Config, **kwargs: object) -> int:
        launched.append((cfg, kwargs))
        return 0

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.cli.agent._interactive_terminal", lambda: True)
        mp.setattr("nanobot.cli.tui_launcher.launch_tui", fake_launch)
        res_first = runner.invoke(app, ["--home", str(fresh_home), "agent"])

    assert res_first.exit_code == 0, res_first.output
    assert (fresh_home / "config.json").is_file()
    persisted = json.loads((fresh_home / "config.json").read_text(encoding="utf-8"))
    assert persisted["tools"]["restrictToWorkspace"] is True
    assert persisted["channels"]["websocket"]["enabled"] is True
    assert persisted["channels"]["websocket"]["tokenIssueSecret"]
    assert (fresh_home / "workspace" / "AGENTS.md").is_file()
    assert len(launched) == 1
    assert launched[0][1]["config_path"] == (fresh_home / "config.json").resolve(strict=False)
    assert launched[0][1]["initial_view"] == "config"

    # 4. Second launch against the initialized home goes straight to chat (no forced config view).
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.cli.agent._interactive_terminal", lambda: True)
        mp.setattr("nanobot.cli.tui_launcher.launch_tui", fake_launch)
        res_second = runner.invoke(app, ["--home", str(fresh_home), "agent"])

    assert res_second.exit_code == 0, res_second.output
    assert len(launched) == 2
    assert "initial_view" not in launched[1][1]

    # 5. Explicit `--config <missing>` still fails cleanly without creating files.
    missing_cfg = tmp_path / "does-not-exist" / "config.json"
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.cli.agent._interactive_terminal", lambda: True)
        res_missing = runner.invoke(app, ["agent", "--config", str(missing_cfg)])
    assert res_missing.exit_code == 1
    assert "Config file not found" in res_missing.output
    assert not missing_cfg.exists()


