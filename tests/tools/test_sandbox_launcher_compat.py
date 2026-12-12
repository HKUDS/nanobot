"""Regression coverage for nonstandard sandbox launcher installations."""

import asyncio
import os
import signal
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from nanobot.agent.tools.base import ToolResult
from nanobot.agent.tools.exec_session import ExecSessionManager
from nanobot.agent.tools.sandbox_check import check_sandbox, sandbox_settings_status
from nanobot.agent.tools.shell import ExecTool
from nanobot.agent.tools.shell_config import ExecToolConfig
from nanobot.config.loader import resolve_config_env_vars
from nanobot.security.sandbox_launcher import SandboxLauncherError, resolve_sandbox_launcher


@pytest.mark.asyncio
async def test_sandbox_settings_validation_and_non_launching_states(tmp_path, monkeypatch):
    # Copied custom launcher config does not assume Unix permissions on Windows
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.security.sandbox_launcher.os", SimpleNamespace(name="nt"))
        with pytest.raises(SandboxLauncherError, match="platform_unsupported"):
            resolve_sandbox_launcher("bwrap", "C:\\tools\\bwrap.exe")

    # Disabled / off settings do not launch a probe subprocess
    async def unexpected(*args, **kwargs):
        pytest.fail("non-runnable sandbox must not start a process")

    for settings, expected_state in (({"enable": False}, "disabled"), ({}, "off")):
        with monkeypatch.context() as mp:
            mp.setattr("asyncio.create_subprocess_exec", unexpected)
            assert (await check_sandbox(ExecToolConfig(**settings), tmp_path))["state"] == expected_state

    # Unsupported platform/backend combinations report unsupported without spawning
    for platform, backend, supported in (
        ("win32", "bwrap", None),
        ("linux", "seatbelt", "bwrap"),
        ("darwin", "bwrap", "seatbelt"),
    ):
        with monkeypatch.context() as mp:
            mp.setattr(sys, "platform", platform)
            mp.setattr(asyncio, "create_subprocess_exec", unexpected)
            status = await check_sandbox(ExecToolConfig(sandbox=backend), tmp_path)
            assert status["state"] == "unsupported", f"platform={platform}, backend={backend}"
            assert status["supported_backend"] == supported, f"platform={platform}, backend={backend}"

    # Unresolved environment variable launcher does not fall back or spawn
    with monkeypatch.context() as mp:
        mp.setattr(sys, "platform", "linux")
        mp.delenv("SANDBOX_TEST_MISSING_LAUNCHER", raising=False)
        mp.setattr(asyncio, "create_subprocess_exec", unexpected)
        config = ExecToolConfig(sandbox="bwrap", sandbox_launcher="${SANDBOX_TEST_MISSING_LAUNCHER}")
        status = await check_sandbox(config, tmp_path)
        assert status["state"] == "unavailable"
        assert status["reason"] == "path_unavailable"
        assert status["launcher"] is None

    # Probe revision changes when saved policy or workspace changes
    rev_config = ExecToolConfig(sandbox="bwrap")
    before = sandbox_settings_status(rev_config, tmp_path)["revision"]
    rev_config.sandbox_rw_binds = ["/opt/agent-cache"]
    assert sandbox_settings_status(rev_config, tmp_path)["revision"] != before
    assert sandbox_settings_status(ExecToolConfig(sandbox="bwrap"), tmp_path / "other")["revision"] != before


def test_resolve_sandbox_launcher_rejects_symlinks_in_writable_or_nonroot_ancestors(monkeypatch):
    import stat as stat_mod
    from pathlib import PurePosixPath

    import nanobot.security.sandbox_launcher as launcher_mod

    # Simulate a POSIX filesystem where:
    # - / -> root 0o755
    # - /usr, /usr/bin -> root 0o755
    # - /usr/bin/bwrap -> root 0o755 regular executable
    # - /bin -> symlink to /usr/bin (root-owned, mode 0o777, legitimate system symlink!)
    # - /home, /home/ws -> uid 1000, mode 0o755 (agent-writable workspace)
    # - /home/ws/bwrap -> symlink to /usr/bin/bwrap
    # - /home/ws/sysbin -> symlink to /usr/bin
    entries = {
        "/": SimpleNamespace(st_mode=stat_mod.S_IFDIR | 0o755, st_uid=0),
        "/usr": SimpleNamespace(st_mode=stat_mod.S_IFDIR | 0o755, st_uid=0),
        "/usr/bin": SimpleNamespace(st_mode=stat_mod.S_IFDIR | 0o755, st_uid=0),
        "/usr/bin/bwrap": SimpleNamespace(st_mode=stat_mod.S_IFREG | 0o755, st_uid=0),
        "/bin": SimpleNamespace(st_mode=stat_mod.S_IFLNK | 0o777, st_uid=0),
        "/home": SimpleNamespace(st_mode=stat_mod.S_IFDIR | 0o755, st_uid=0),
        "/home/ws": SimpleNamespace(st_mode=stat_mod.S_IFDIR | 0o755, st_uid=1000),
        "/home/ws/bwrap": SimpleNamespace(st_mode=stat_mod.S_IFLNK | 0o777, st_uid=1000),
        "/home/ws/sysbin": SimpleNamespace(st_mode=stat_mod.S_IFLNK | 0o777, st_uid=1000),
    }
    links = {
        "/bin": "/usr/bin",
        "/home/ws/bwrap": "/usr/bin/bwrap",
        "/home/ws/sysbin": "/usr/bin",
    }

    def _resolve_str(raw: str) -> str:
        cur = PurePosixPath(raw)
        out = PurePosixPath("/")
        parts = list(cur.parts[1:])
        while parts:
            part = parts.pop(0)
            if not part or part == ".":
                continue
            if part == "..":
                out = out.parent
                continue
            nxt = out / part
            key = str(nxt)
            if key in links:
                target = PurePosixPath(links[key])
                if target.is_absolute():
                    out = PurePosixPath("/")
                    parts = [*target.parts[1:], *parts]
                else:
                    parts = [*target.parts, *parts]
            else:
                out = nxt
        if str(out) not in entries:
            raise FileNotFoundError(raw)
        return str(out)

    class FakePosixPath:
        def __init__(self, raw: str | PurePosixPath) -> None:
            self._p = PurePosixPath(str(raw))

        def __str__(self) -> str:
            return str(self._p)

        def __fspath__(self) -> str:
            return str(self._p)

        def __eq__(self, other: object) -> bool:
            return isinstance(other, FakePosixPath) and self._p == other._p

        def __hash__(self) -> int:
            return hash(self._p)

        def __truediv__(self, other: str) -> "FakePosixPath":
            return FakePosixPath(self._p / other)

        @property
        def anchor(self) -> str:
            return self._p.anchor

        @property
        def parts(self) -> tuple[str, ...]:
            return self._p.parts

        @property
        def parent(self) -> "FakePosixPath":
            return FakePosixPath(self._p.parent)

        @property
        def parents(self) -> tuple["FakePosixPath", ...]:
            return tuple(FakePosixPath(p) for p in self._p.parents)

        def is_absolute(self) -> bool:
            return self._p.is_absolute()

        def expanduser(self) -> "FakePosixPath":
            return self

        def is_relative_to(self, other: "FakePosixPath") -> bool:
            return self._p.is_relative_to(other._p)

        def resolve(self, strict: bool = False) -> "FakePosixPath":
            return FakePosixPath(_resolve_str(str(self._p)))

        def lstat(self):
            key = str(self._p)
            if key not in entries:
                raise FileNotFoundError(key)
            return entries[key]

        def stat(self):
            return entries[_resolve_str(str(self._p))]

    fake_os = SimpleNamespace(
        name="posix",
        X_OK=os.X_OK,
        W_OK=os.W_OK,
        defpath="/bin:/usr/bin",
        geteuid=lambda: 1000,
        readlink=lambda p: links[str(p)],
        access=lambda p, mode: (
            True if mode == os.X_OK and str(p) == "/usr/bin/bwrap"
            else str(p).startswith("/home/ws")
        ),
        path=SimpleNamespace(
            expandvars=lambda s: s,
            abspath=lambda p: str(PurePosixPath(str(p))),
        ),
    )

    with monkeypatch.context() as mp:
        mp.setattr(launcher_mod, "os", fake_os)
        mp.setattr(launcher_mod, "Path", FakePosixPath)

        # Legitimate root-owned system symlink /bin/bwrap -> /usr/bin/bwrap is accepted
        assert resolve_sandbox_launcher("bwrap", "/bin/bwrap", writable_roots=(FakePosixPath("/home/ws"),)) == "/usr/bin/bwrap"

        # Symlink in agent-writable workspace pointing to root binary is rejected
        with pytest.raises(SandboxLauncherError, match="agent_writable|unprotected_installation"):
            resolve_sandbox_launcher("bwrap", "/home/ws/bwrap", writable_roots=(FakePosixPath("/home/ws"),))

        # Symlinked directory in agent-writable workspace pointing to /usr/bin is rejected
        with pytest.raises(SandboxLauncherError, match="agent_writable|unprotected_installation"):
            resolve_sandbox_launcher("bwrap", "/home/ws/sysbin/bwrap", writable_roots=(FakePosixPath("/home/ws"),))

        # Even without writable_roots, non-root-owned symlink / directory is rejected
        with pytest.raises(SandboxLauncherError, match="unprotected_installation"):
            resolve_sandbox_launcher("bwrap", "/home/ws/bwrap")


@pytest.mark.asyncio
@pytest.mark.skipif(os.name != "posix", reason="requires Unix launcher preparation and permissions")
async def test_posix_launcher_resolution_and_rejection(tmp_path, monkeypatch):
    # Nonstandard bwrap only on PATH (not os.defpath) is not silently run without sandbox
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "nonstandard"
        workspace = case_dir / "workspace"
        extra_bin = case_dir / "extra-bin"
        default_bin = case_dir / "system-bin"
        workspace.mkdir(parents=True)
        extra_bin.mkdir()
        default_bin.mkdir()
        launcher = extra_bin / "bwrap"
        launcher.write_text("#!/bin/sh\nprintf launched > launcher-ran\n")
        launcher.chmod(0o700)
        marker = workspace / "command-ran"

        mp.setattr(os, "defpath", str(default_bin))
        mp.setattr(sys, "platform", "linux")
        mp.setenv("PATH", str(extra_bin))
        mp.setattr("nanobot.execution.sandbox.get_media_dir", lambda: workspace)
        tool = ExecTool(working_dir=str(workspace), sandbox="bwrap")

        result = await tool.execute(command="printf ran > command-ran")
        assert "sandbox launcher not found: bwrap" in result
        assert isinstance(result, ToolResult) and result.error_code == "sandbox_launcher_missing"
        status = await check_sandbox(ExecToolConfig(sandbox="bwrap"), workspace)
        assert status["state"] == "unavailable"
        assert status["reason"] == "launcher_missing"
        assert not (workspace / "launcher-ran").exists()
        assert not marker.exists()

    # Writable custom launcher in workspace or apphome is rejected before execution
    for location in ("workspace", "apphome"):
        case_dir = tmp_path / f"writable_{location}"
        workspace = case_dir / "workspace"
        workspace.mkdir(parents=True)
        installation = workspace if location == "workspace" else case_dir / "apphome" / "nanobot" / "bin"
        installation.mkdir(parents=True, exist_ok=True)
        launcher = installation / "bwrap"
        marker = case_dir / "launcher-ran"
        launcher.write_text(f"#!/bin/sh\ntouch {marker}\n")
        launcher.chmod(0o755)
        config = ExecToolConfig(sandbox="bwrap", sandbox_launcher=str(launcher))
        # Rejection is independent of the selected shell and PATH.
        tool = ExecTool(working_dir=str(workspace), sandbox="bwrap", sandbox_launcher=str(launcher))
        response = await tool.execute(command="echo command-ran", shell="/bin/sh", login=True)
        assert "sandbox launcher rejected" in response, f"location={location}"
        assert isinstance(response, ToolResult) and response.error_code in {
            "sandbox_agent_writable", "sandbox_unprotected_installation",
        }, f"location={location}"
        assert not marker.exists()
        if sys.platform.startswith("linux"):
            status = await check_sandbox(config, workspace)
            assert status["state"] == "unavailable"
            assert status["reason"] in {"agent_writable", "unprotected_installation"}
            assert not marker.exists()

    # Root-owned override accepted unless covered by expanded writable bind
    with monkeypatch.context() as mp:
        root_launcher = Path("/bin/sh").resolve()
        assert resolve_sandbox_launcher("bwrap", str(root_launcher)) == str(root_launcher)
        mp.setenv("SANDBOX_TEST_BIND", str(root_launcher.parent))
        with pytest.raises(SandboxLauncherError, match="agent_writable"):
            resolve_sandbox_launcher("bwrap", str(root_launcher), writable_roots=(Path("$SANDBOX_TEST_BIND"),))

    # Symlink or symlinked ancestor inside agent-writable directory pointing to root binary is rejected
    sym_case = tmp_path / "symlink_launcher"
    sym_ws = sym_case / "workspace"
    sym_ws.mkdir(parents=True)
    root_sh = Path("/bin/sh").resolve()
    direct_link = sym_ws / "bwrap"
    direct_link.symlink_to(root_sh)
    dir_link = sym_ws / "sysbin"
    dir_link.symlink_to(root_sh.parent, target_is_directory=True)
    with pytest.raises(SandboxLauncherError, match="agent_writable|unprotected_installation"):
        resolve_sandbox_launcher("bwrap", str(direct_link), writable_roots=(sym_ws,))
    with pytest.raises(SandboxLauncherError, match="agent_writable|unprotected_installation"):
        resolve_sandbox_launcher("bwrap", str(dir_link / root_sh.name), writable_roots=(sym_ws,))

    # Custom launcher requires an existing absolute file
    for path, reason in (
        ("bin/bwrap", "path_not_absolute"),
        ("/nonexistent-nanobot-launcher", "path_unavailable"),
    ):
        with pytest.raises(SandboxLauncherError, match=reason):
            resolve_sandbox_launcher("bwrap", path)


@pytest.mark.asyncio
@pytest.mark.skipif(os.name != "posix", reason="Unix native sandbox")
async def test_native_probe_checks_isolation_without_touching_workspace(tmp_path, monkeypatch):
    backend = "seatbelt" if sys.platform == "darwin" else "bwrap"
    for env_refs in (False, True):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"env_refs_{int(env_refs)}"
            case_dir.mkdir()
            config = ExecToolConfig(sandbox=backend)
            status = sandbox_settings_status(config, case_dir)
            if status["state"] == "unavailable":
                pytest.skip("native sandbox launcher is not installed")
            workspace = case_dir
            if env_refs:
                mp.setenv("SANDBOX_TEST_LAUNCHER", status["launcher"])
                mp.setenv("SANDBOX_TEST_WORKSPACE", str(case_dir))
                config.sandbox_launcher = "${SANDBOX_TEST_LAUNCHER}"
                workspace = Path("${SANDBOX_TEST_WORKSPACE}")
                status = sandbox_settings_status(config, workspace)
                assert status == sandbox_settings_status(resolve_config_env_vars(config), case_dir)
            original = case_dir / "keep.txt"
            original.write_text("user data")
            result = await check_sandbox(config, workspace)
            if backend == "bwrap":
                # An installed launcher is not proof that the host permits namespaces.
                # Establish this independently of nanobot's wrapper and probe. In that
                # environment, detection must report failure and execution stay closed.
                baseline = subprocess.run(
                    [status["launcher"], "--ro-bind", "/", "/", "--", "/bin/true"],
                    capture_output=True, text=True, timeout=5,
                )
                if baseline.returncode:
                    assert "namespace" in baseline.stderr.lower(), baseline.stderr
                    assert any(
                        word in baseline.stderr.lower() for word in ("permission denied", "not permitted")
                    ), baseline.stderr
                    assert result["state"] == "unavailable"
                    assert result["reason"] == "probe_failed"
                    tool = ExecTool(working_dir=str(case_dir), sandbox=backend)
                    await tool.execute(command="printf unconfined > command-ran")
                    assert not (case_dir / "command-ran").exists()
                    assert original.read_text() == "user data"
                    continue
            assert result["state"] == "passed", result
            assert sorted(p.name for p in case_dir.iterdir()) == ["keep.txt"]
            assert original.read_text() == "user data"
            if env_refs:
                assert config.sandbox_launcher == "${SANDBOX_TEST_LAUNCHER}"
                mp.setenv("SANDBOX_TEST_WORKSPACE", str(case_dir / "other"))
                assert sandbox_settings_status(config, workspace)["revision"] != result["revision"]
            # The same resolver and backend must work for actual command execution.
            tool = ExecTool(working_dir=str(case_dir), sandbox=backend, sandbox_launcher=result["launcher"])
            assert "actual-command" in await tool.execute(command="printf actual-command")
            clock = await tool.execute(command="date +%s")
            assert clock.splitlines()[0].isdigit()
            assert "Exit code: 0" in clock
            failed_command = await tool.execute(command="printf 'sandbox launcher not found: bwrap'; exit 1")
            assert "Exit code: 1" in failed_command
            assert (failed_command.error_code if isinstance(failed_command, ToolResult) else None) is None


@pytest.mark.asyncio
@pytest.mark.skipif(os.name != "posix", reason="Unix launch boundary and process-group cleanup")
async def test_posix_launch_error_classification_and_probe_reaping(tmp_path, monkeypatch):
    # Only an OSError for the launcher itself is classified as a sandbox failure
    backend = "seatbelt" if sys.platform == "darwin" else "bwrap"
    launcher = "/usr/bin/sandbox-exec" if backend == "seatbelt" else "/bin/sh"
    for failure_target in ("launcher", "cwd"):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"err_{failure_target}"
            case_dir.mkdir()

            async def start(*, command, cwd, _target=failure_target, **kwargs):
                raise PermissionError(13, "launch rejected", command[0] if _target == "launcher" else cwd)

            manager = ExecSessionManager()
            mp.setattr(manager, "start", start)
            tool = ExecTool(
                working_dir=str(case_dir),
                sandbox=backend,
                sandbox_launcher=launcher,
                session_manager=manager,
            )
            result = await tool.execute(command="printf not-run")
            assert isinstance(result, ToolResult) and result.is_error, f"target={failure_target}"
            assert result.error_code == (
                "sandbox_start_failed" if failure_target == "launcher" else None
            ), f"target={failure_target}"

    # Probe reaps its process group on timeout and request cancellation
    for finish in ("timeout", "cancel"):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"reap_{finish}"
            case_dir.mkdir()
            started, exited = asyncio.Event(), asyncio.Event()
            trusted_launcher = case_dir / "bwrap"
            trusted_launcher.touch(mode=0o700)
            mp.setattr(os, "defpath", str(case_dir))
            mp.setattr(sys, "platform", "linux")

            class Process:
                pid = 12345
                returncode = None

                async def wait(self):
                    await exited.wait()
                    return self.returncode

            process = Process()

            async def spawn(*args, _launcher=trusted_launcher, _dir=case_dir, _started=started, _proc=process, **kwargs):
                assert kwargs["start_new_session"]
                assert args[0] == str(_launcher)
                assert kwargs["stdin"] == kwargs["stdout"] == kwargs["stderr"] == asyncio.subprocess.DEVNULL
                assert kwargs["env"] == {"PATH": str(_dir), "HOME": kwargs["cwd"]}
                _started.set()
                return _proc

            def kill(pid, sig, _proc=process, _exited=exited):
                assert (pid, sig) == (_proc.pid, signal.SIGKILL)
                _proc.returncode = -9
                _exited.set()

            mp.setattr("nanobot.agent.tools.sandbox_check._PROBE_TIMEOUT_S", 0.01)
            mp.setattr(asyncio, "create_subprocess_exec", spawn)
            mp.setattr(os, "killpg", kill)
            task = asyncio.create_task(check_sandbox(ExecToolConfig(sandbox="bwrap"), case_dir))
            await asyncio.wait_for(started.wait(), 1)
            if finish == "cancel":
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            else:
                assert (await task)["reason"] == "probe_timeout"
            assert exited.is_set(), f"finish={finish}"
            assert process.returncode == -9, f"finish={finish}"
