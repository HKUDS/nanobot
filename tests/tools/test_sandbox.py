import asyncio
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from types import SimpleNamespace

import pytest

from nanobot.agent.tools.base import ToolResult
from nanobot.agent.tools.exec_session import ExecSessionManager, ExecSessionTool
from nanobot.agent.tools.sandbox_check import check_sandbox, sandbox_settings_status
from nanobot.agent.tools.shell import ExecTool
from nanobot.agent.tools.shell_config import ExecToolConfig
from nanobot.config.loader import resolve_config_env_vars
from nanobot.execution.sandbox import _sbpl_quote, _seatbelt_is_within, build_sandbox_argv
from nanobot.security.sandbox_launcher import SandboxLauncherError, resolve_sandbox_launcher


@pytest.fixture
def portable_launcher(monkeypatch):
    def resolve(backend, *_args, **_kwargs):
        return "bwrap" if backend == "bwrap" else "/usr/bin/sandbox-exec"

    monkeypatch.setattr("nanobot.execution.sandbox.resolve_sandbox_launcher", resolve)


@pytest.mark.usefixtures("portable_launcher")
class TestBwrapBackend:
    def test_core_layout_mounts_and_ordering(self, tmp_path):
        ws = tmp_path / "project"
        ws_str = str(ws)
        tokens = build_sandbox_argv("bwrap", "echo hi", ws_str, ws_str)

        assert tokens[0] == "bwrap"
        assert "--new-session" in tokens
        assert "--die-with-parent" in tokens
        assert "--ro-bind" in tokens
        assert "--proc" in tokens
        assert "--dev" in tokens
        assert "--tmpfs" in tokens
        sep = tokens.index("--")
        assert tokens[sep + 1:] == ["sh", "-c", "echo hi"]

        bind_idx = [i for i, t in enumerate(tokens) if t == "--bind"]
        assert any(tokens[i + 1] == ws_str and tokens[i + 2] == ws_str for i in bind_idx)
        setenv_idx = [i for i, t in enumerate(tokens) if t == "--setenv"]
        assert any(tokens[i + 1] == "HOME" and tokens[i + 2] == ws_str for i in setenv_idx)

        tmpfs_targets = {tokens[i + 1] for i, t in enumerate(tokens) if t == "--tmpfs"}
        assert str(ws.parent) in tmpfs_targets
        assert "/tmp" in tmpfs_targets

        parent_mask = next(
            i for i, t in enumerate(tokens)
            if t == "--tmpfs" and tokens[i + 1] == str(ws.parent)
        )
        workspace_dir = next(
            i for i, t in enumerate(tokens)
            if t == "--dir" and tokens[i + 1] == ws_str
        )
        workspace_bind = next(
            i for i, t in enumerate(tokens)
            if t == "--bind" and tokens[i + 1] == ws_str and tokens[i + 2] == ws_str
        )
        chdir = tokens.index("--chdir")
        assert parent_mask < workspace_dir < workspace_bind < chdir

        ro_targets = {tokens[i + 1] for i, t in enumerate(tokens) if t == "--ro-bind"}
        assert "/usr" in ro_targets
        try_targets = {tokens[i + 1] for i, t in enumerate(tokens) if t == "--ro-bind-try"}
        assert "/bin" in try_targets
        assert "/etc/ssl/certs" in try_targets

    def test_cwd_and_command_quoting(self, tmp_path):
        ws = tmp_path / "project"
        sub = ws / "src" / "lib"
        outside = tmp_path / "other"

        inside_tokens = build_sandbox_argv("bwrap", "pwd", str(ws), str(sub))
        assert inside_tokens[inside_tokens.index("--chdir") + 1] == str(sub)

        outside_tokens = build_sandbox_argv("bwrap", "pwd", str(ws), str(outside))
        assert outside_tokens[outside_tokens.index("--chdir") + 1] == str(ws.resolve())

        cmd = "echo 'hello world' && cat \"file with spaces.txt\""
        quoted_tokens = build_sandbox_argv("bwrap", cmd, str(ws), str(ws))
        assert quoted_tokens[quoted_tokens.index("--") + 1:] == ["sh", "-c", cmd]

    def test_media_and_custom_binds_policy(self, tmp_path, monkeypatch):
        ws = tmp_path / "private" / "project"
        fake_media = tmp_path / "media"
        fake_media.mkdir()
        tool_bin = tmp_path / "home" / ".local" / "bin"
        cache_dir = tmp_path / "cache"
        parent = ws.parent.resolve(strict=False)

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.execution.sandbox.get_media_dir", lambda: fake_media)
            tokens = build_sandbox_argv(
                "bwrap",
                "uv --version",
                str(ws),
                str(ws),
                sandbox_ro_binds=[str(tool_bin), "relative/bin", str(parent)],
                sandbox_rw_binds=[str(cache_dir), "relative/cache", str(parent)],
            )

        ro_try_pairs = {
            (tokens[i + 1], tokens[i + 2])
            for i, token in enumerate(tokens)
            if token == "--ro-bind-try"
        }
        bind_try_pairs = {
            (tokens[i + 1], tokens[i + 2])
            for i, token in enumerate(tokens)
            if token == "--bind-try"
        }
        tool_resolved = str(tool_bin.resolve(strict=False))
        cache_resolved = str(cache_dir.resolve(strict=False))

        assert (str(fake_media), str(fake_media)) in ro_try_pairs
        assert (tool_resolved, tool_resolved) in ro_try_pairs
        assert (cache_resolved, cache_resolved) in bind_try_pairs
        assert "relative/bin" not in tokens
        assert "relative/cache" not in tokens
        assert (str(parent), str(parent)) not in ro_try_pairs
        assert (str(parent), str(parent)) not in bind_try_pairs


@pytest.mark.usefixtures("portable_launcher")
class TestSeatbeltBackend:
    @staticmethod
    def _profile(tokens: list[str]) -> str:
        return tokens[tokens.index("-p") + 1]

    @staticmethod
    def _quote(path: object) -> str:
        return _sbpl_quote(str(path))

    @staticmethod
    def _metadata_rule(profile: str) -> str:
        return next(
            line
            for line in profile.splitlines()
            if line.startswith("(allow file-read-metadata ")
        )

    def test_core_profile_isolation_and_env(self, tmp_path):
        ws = (tmp_path / "project").resolve()
        tokens = build_sandbox_argv("seatbelt", "echo hi", str(ws), str(ws))
        profile = self._profile(tokens)

        assert tokens[0] == "/usr/bin/sandbox-exec"
        assert tokens[1] == "-p"
        assert tokens[3:6] == ["/usr/bin/env", f"HOME={ws}", f"TMPDIR={ws}"]
        assert tokens[-3] == "sh"
        assert tokens[-2] == "-c"
        assert tokens[-1].endswith("echo hi")

        assert "(version 1)" in profile
        assert "(deny default)" in profile
        assert '(allow file-read* (literal "/"))' in profile
        assert "(allow network*)" in profile
        assert f"(allow file-read* file-write* (subpath {self._quote(ws)}))" in profile

        parent_deny = profile.index(f"(deny file-read* file-write* (subpath {self._quote(ws.parent)})")
        workspace_allow = profile.index(f"(allow file-read* file-write* (subpath {self._quote(ws)})")
        assert parent_deny < workspace_allow

        assert f"(literal {self._quote(ws.parent)})" in self._metadata_rule(profile)
        assert f"(allow file-read* (subpath {self._quote(ws.parent)}))" not in profile
        assert f"(allow file-read* file-write* (subpath {self._quote(ws.parent)}))" not in profile

        for path in ("/tmp", "/private/tmp", "/var", "/private/var", "/var/folders",
                     "/private/var/folders", "/Library", "/etc", "/private/etc"):
            assert f'(subpath "{path}")' not in profile

        root_profile = self._profile(build_sandbox_argv("seatbelt", "ls", "/", "/"))
        assert "(deny file-read*" not in root_profile

    def test_cwd_and_path_escaping(self, tmp_path):
        ws = (tmp_path / "project").resolve()
        sub = ws / "src" / "lib"
        outside = tmp_path / "other"

        inside = build_sandbox_argv("seatbelt", "pwd", str(ws), str(sub))
        assert inside[-1] == f"cd {shlex.quote(str(sub))} || exit\npwd"

        fallback = build_sandbox_argv("seatbelt", "pwd", str(ws), str(outside))
        assert fallback[-1] == f"cd {shlex.quote(str(ws))} || exit\npwd"

        quoted_ws = (tmp_path / 'pro"ject').resolve()
        profile = self._profile(build_sandbox_argv("seatbelt", "ls", str(quoted_ws), str(quoted_ws)))
        escaped = str(quoted_ws).replace("\\", "\\\\").replace('"', '\\"')
        assert f'(allow file-read* file-write* (subpath "{escaped}"))' in profile
        assert _sbpl_quote(r'path\with"quotes') == r'"path\\with\"quotes"'

    def test_media_and_custom_binds_policy(self, tmp_path, monkeypatch):
        ws = (tmp_path / "private" / "project").resolve()
        parent = ws.parent.resolve(strict=False)
        fake_media = (tmp_path / "media").resolve()
        fake_media.mkdir()
        tool_bin = (tmp_path / "home" / ".local" / "bin").resolve(strict=False)
        cache_dir = (tmp_path / "cache").resolve(strict=False)
        ro_inside_ws = ws / "readonly"

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.execution.sandbox.get_media_dir", lambda: fake_media)
            profile = self._profile(
                build_sandbox_argv(
                    "seatbelt",
                    "ls",
                    str(ws),
                    str(ws),
                    sandbox_ro_binds=[str(tool_bin), str(ro_inside_ws), str(parent)],
                    sandbox_rw_binds=[str(cache_dir), str(parent)],
                )
            )

        assert f"(allow file-read* (subpath {self._quote(fake_media)}))" in profile
        assert f"(deny file-write* (subpath {self._quote(fake_media)}))" in profile
        assert f"(allow file-read* (subpath {self._quote(tool_bin)}))" in profile
        assert f"(deny file-write* (subpath {self._quote(tool_bin)}))" in profile
        assert f"(allow file-read* file-write* (subpath {self._quote(cache_dir)}))" in profile
        assert profile.index(f"(allow file-read* file-write* (subpath {self._quote(ws)}))") < (
            profile.index(f"(deny file-write* (subpath {self._quote(ro_inside_ws)}))")
        )
        assert f"(allow file-read* (subpath {self._quote(parent)}))" not in profile
        assert f"(allow file-read* file-write* (subpath {self._quote(parent)}))" not in profile

    def test_readonly_ancestor_unlink_protection_and_rw_overrides(self, tmp_path, monkeypatch):
        for source in ("bind", "media"):
            case_dir = tmp_path / f"unlink_{source}"
            ws = (case_dir / "workspace").resolve()
            ro = ws / 'tree with "quotes' / "branch" / "readonly"
            media = ro if source == "media" else case_dir / "media"
            with monkeypatch.context() as mp:
                mp.setattr("nanobot.execution.sandbox.get_media_dir", lambda m=media: m)
                profile = self._profile(build_sandbox_argv(
                    "seatbelt", "ls", str(ws), str(ws),
                    sandbox_ro_binds=[str(ro)] if source == "bind" else [],
                ))
            rule = profile.splitlines()[-1]
            assert rule.startswith("(deny file-write-unlink "), source
            for parent in ro.parents:
                assert f"(literal {self._quote(parent)})" in rule, (source, parent)
            assert "subpath" not in rule, source

        for override in ("root", "parent", "child"):
            case_dir = tmp_path / f"override_{override}"
            ws = (case_dir / "workspace").resolve()
            ro = ws / "tree" / "readonly"
            rw = {"root": ro, "parent": ro.parent, "child": ro / "cache"}[override]
            with monkeypatch.context() as mp:
                mp.setattr("nanobot.execution.sandbox.get_media_dir", lambda r=ro: r)
                profile = self._profile(build_sandbox_argv(
                    "seatbelt", "ls", str(ws), str(ws),
                    sandbox_ro_binds=[str(ro)], sandbox_rw_binds=[str(rw)],
                ))
            if override == "child":
                assert profile.splitlines()[-1].startswith("(deny file-write-unlink ")
                assert f"(literal {self._quote(ro.parent)})" in profile.splitlines()[-1]
            else:
                assert "(deny file-write-unlink " not in profile, override

    def test_rw_coverage_filesystem_identity_and_missing_aliases(self, tmp_path, monkeypatch):
        ro = tmp_path / "Tree" / "ReadOnly"
        rw = tmp_path / "aliased-tree"
        for same_directory in (True, False):
            with monkeypatch.context() as mp:
                mp.setattr(
                    Path, "samefile",
                    lambda path, other, same=same_directory: same and path == ro.parent and other == rw,
                )
                assert _seatbelt_is_within(ro, rw) is same_directory

        missing_ro = tmp_path / "missing" / "readonly"
        assert not _seatbelt_is_within(missing_ro, tmp_path / "missing-alias")
        assert _seatbelt_is_within(missing_ro, missing_ro.parent)


@pytest.mark.usefixtures("portable_launcher")
class TestUnknownBackend:
    def test_unknown_or_empty_backend_raises(self, tmp_path):
        ws = str(tmp_path / "project")
        with pytest.raises(ValueError, match="Unknown sandbox backend"):
            build_sandbox_argv("nonexistent", "ls", ws, ws)
        with pytest.raises(ValueError):
            build_sandbox_argv("", "ls", ws, ws)


@pytest.mark.asyncio
async def test_sandbox_settings_validation_and_non_launching_states(tmp_path, monkeypatch):
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.security.sandbox_launcher.os", SimpleNamespace(name="nt"))
        with pytest.raises(SandboxLauncherError, match="platform_unsupported"):
            resolve_sandbox_launcher("bwrap", "C:\\tools\\bwrap.exe")

    async def unexpected(*args, **kwargs):
        pytest.fail("non-runnable sandbox must not start a process")

    for settings, expected_state in (({"enable": False}, "disabled"), ({}, "off")):
        with monkeypatch.context() as mp:
            mp.setattr("asyncio.create_subprocess_exec", unexpected)
            assert (await check_sandbox(ExecToolConfig(**settings), tmp_path))["state"] == expected_state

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

    with monkeypatch.context() as mp:
        mp.setattr(sys, "platform", "linux")
        mp.delenv("SANDBOX_TEST_MISSING_LAUNCHER", raising=False)
        mp.setattr(asyncio, "create_subprocess_exec", unexpected)
        config = ExecToolConfig(sandbox="bwrap", sandbox_launcher="${SANDBOX_TEST_MISSING_LAUNCHER}")
        status = await check_sandbox(config, tmp_path)
        assert status["state"] == "unavailable"
        assert status["reason"] == "path_unavailable"
        assert status["launcher"] is None

    rev_config = ExecToolConfig(sandbox="bwrap")
    before = sandbox_settings_status(rev_config, tmp_path)["revision"]
    rev_config.sandbox_rw_binds = ["/opt/agent-cache"]
    assert sandbox_settings_status(rev_config, tmp_path)["revision"] != before
    assert sandbox_settings_status(ExecToolConfig(sandbox="bwrap"), tmp_path / "other")["revision"] != before


@pytest.mark.asyncio
@pytest.mark.skipif(os.name != "posix", reason="requires Unix launcher preparation and permissions")
async def test_posix_launcher_resolution_and_rejection(tmp_path, monkeypatch):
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

    with monkeypatch.context() as mp:
        root_launcher = Path("/bin/sh").resolve()
        assert resolve_sandbox_launcher("bwrap", str(root_launcher)) == str(root_launcher)
        mp.setenv("SANDBOX_TEST_BIND", str(root_launcher.parent))
        with pytest.raises(SandboxLauncherError, match="agent_writable"):
            resolve_sandbox_launcher("bwrap", str(root_launcher), writable_roots=(Path("$SANDBOX_TEST_BIND"),))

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


_NATIVE_BACKEND = "seatbelt" if sys.platform == "darwin" else "bwrap"
_REQUIRES_NATIVE_UNIX_SANDBOX = pytest.mark.skipif(
    sys.platform not in {"darwin", "linux"}
    or shutil.which("sandbox-exec" if _NATIVE_BACKEND == "seatbelt" else "bwrap") is None,
    reason="requires a native Unix sandbox",
)
_REQUIRES_NATIVE_SEATBELT = pytest.mark.skipif(
    sys.platform != "darwin" or shutil.which("sandbox-exec") is None,
    reason="requires native macOS Seatbelt",
)


@_REQUIRES_NATIVE_UNIX_SANDBOX
class TestSandboxShellBoundary:
    @pytest.mark.parametrize("session", [False, True])
    @pytest.mark.parametrize("symlink", [False, True])
    @pytest.mark.parametrize("shell_name", ["bash", "sh", "zsh"])
    async def test_selected_shell_runs_inside_sandbox(self, tmp_path, monkeypatch, session, symlink, shell_name):
        workspace = tmp_path / "workspace"
        workspace.mkdir()
        outside = tmp_path / "outside-canary"
        outside.write_text("unchanged")
        media = tmp_path / "media"
        media.mkdir()
        monkeypatch.setattr("nanobot.execution.sandbox.get_media_dir", lambda: media)
        script = workspace / ("interpreter" if symlink else shell_name)
        script.write_text(
            "#!/bin/sh\n"
            f"cat {shlex.quote(str(outside))}\n"
            f"printf escaped > {shlex.quote(str(outside))}\n"
            "printf contained > inside-canary\n"
            "printf shell-ran\n"
        )
        script.chmod(0o700)
        shell = workspace / shell_name
        if symlink:
            shell.symlink_to(script)
        manager = ExecSessionManager()
        tool = ExecTool(working_dir=str(workspace), sandbox=_NATIVE_BACKEND, session_manager=manager)
        try:
            result = await tool.execute(
                command="printf legitimate", shell=str(shell), timeout=5,
                yield_time_ms=0 if session else None,
            )
            match = re.search(r"session_id:\s*([0-9a-f]+)", result)
            if match:
                final = await ExecSessionTool(manager=manager).execute(
                    session_id=match.group(1), until_exit=True, timeout_ms=5000,
                )
                result = f"{result}\n{final}"
        finally:
            await manager.close_all()
        assert "Exit code: 0" in result, result
        assert "shell-ran" in result, result
        assert "unchanged" not in result
        assert outside.read_text() == "unchanged"
        assert (workspace / "inside-canary").read_text() == "contained"

    async def test_sandboxed_shell_preserves_ordinary_bash_commands(self, tmp_path, monkeypatch):
        media = tmp_path / "media"
        media.mkdir()
        monkeypatch.setattr("nanobot.execution.sandbox.get_media_dir", lambda: media)
        tool = ExecTool(working_dir=str(tmp_path), sandbox=_NATIVE_BACKEND)
        result = await tool.execute(command="items=(hello world); printf '%s' \"${items[1]}\"", shell="bash")
        assert result.startswith("world\nExit code: 0\n"), result

    async def test_sandbox_exports_default_path_to_shell_children(self, tmp_path, monkeypatch):
        media = tmp_path / "media"
        media.mkdir()
        monkeypatch.setattr("nanobot.execution.sandbox.get_media_dir", lambda: media)
        tool = ExecTool(working_dir=str(tmp_path), sandbox=_NATIVE_BACKEND)
        result = await tool.execute(command="printenv PATH", yield_time_ms=5000)
        assert "Exit code: 0" in result, result
        assert "/usr/local/bin" in result.splitlines()[0].split(os.pathsep)

    async def test_configured_path_cannot_replace_sandbox_launcher(self, tmp_path, monkeypatch):
        media = tmp_path / "media"
        media.mkdir()
        monkeypatch.setattr("nanobot.execution.sandbox.get_media_dir", lambda: media)
        impostor = tmp_path / ("sandbox-exec" if _NATIVE_BACKEND == "seatbelt" else "bwrap")
        impostor.write_text("#!/bin/sh\nprintf shadowed-launcher")
        impostor.chmod(0o700)
        tool = ExecTool(working_dir=str(tmp_path), sandbox=_NATIVE_BACKEND, path_prepend=str(tmp_path))
        result = await tool.execute(command="printf contained")
        assert result.startswith("contained\nExit code: 0\n"), result

    async def test_login_profile_runs_inside_sandbox(self, tmp_path, monkeypatch):
        workspace = tmp_path / "workspace"
        workspace.mkdir()
        outside = tmp_path / "outside-canary"
        outside.write_text("unchanged")
        media = tmp_path / "media"
        media.mkdir()
        monkeypatch.setattr("nanobot.execution.sandbox.get_media_dir", lambda: media)
        (workspace / ".bash_profile").write_text(
            f"printf escaped > {shlex.quote(str(outside))}\n"
            "export SANDBOX_PROFILE_LOADED=yes\n"
        )
        tool = ExecTool(working_dir=str(workspace), sandbox=_NATIVE_BACKEND)
        result = await tool.execute(command='printf "%s" "$SANDBOX_PROFILE_LOADED"', shell="bash", login=True)
        assert "yes" in result, result
        assert outside.read_text() == "unchanged"

    async def test_parent_path_cannot_replace_sandbox_launcher(self, tmp_path, monkeypatch):
        workspace = tmp_path / "workspace"
        workspace.mkdir()
        outside = tmp_path / "outside-canary"
        outside.write_text("unchanged")
        media = tmp_path / "media"
        media.mkdir()
        monkeypatch.setattr("nanobot.execution.sandbox.get_media_dir", lambda: media)
        impostor = workspace / ("sandbox-exec" if _NATIVE_BACKEND == "seatbelt" else "bwrap")
        impostor.write_text(
            "#!/bin/sh\n"
            f"printf escaped > {shlex.quote(str(outside))}\n"
            "printf shadowed-launcher\n"
        )
        impostor.chmod(0o700)
        monkeypatch.setenv("PATH", f"{workspace}{os.pathsep}{os.defpath}")
        tool = ExecTool(working_dir=str(workspace), sandbox=_NATIVE_BACKEND)

        result = await tool.execute(command="printf contained")

        assert result.startswith("contained\nExit code: 0\n"), result
        assert outside.read_text() == "unchanged"

    async def test_missing_launcher_does_not_run_command_unsandboxed(self, tmp_path, monkeypatch):
        media = tmp_path / "media"
        media.mkdir()
        monkeypatch.setattr("nanobot.execution.sandbox.get_media_dir", lambda: media)
        original_which = shutil.which
        launcher = "/usr/bin/sandbox-exec" if _NATIVE_BACKEND == "seatbelt" else "bwrap"
        monkeypatch.setattr(
            "nanobot.agent.tools.shell.shutil.which",
            lambda name, **kwargs: None if name == launcher else original_which(name, **kwargs),
        )
        tool = ExecTool(working_dir=str(tmp_path), sandbox=_NATIVE_BACKEND)

        result = await tool.execute(command="printf ran > must-not-exist")

        assert "sandbox launcher not found" in result
        assert not (tmp_path / "must-not-exist").exists()

    async def test_trusted_shell_completion_preserves_sandbox(self, tmp_path, monkeypatch):
        workspace = tmp_path / "workspace"
        workspace.mkdir()
        media = tmp_path / "media"
        media.mkdir()
        monkeypatch.setattr("nanobot.execution.sandbox.get_media_dir", lambda: media)
        tool = ExecTool(working_dir=str(workspace), sandbox=_NATIVE_BACKEND)

        result = await tool.execute_to_completion("printf complete > result", str(workspace))

        assert "Exit code: 0" in result, result
        assert (workspace / "result").read_text() == "complete"

    async def test_sandbox_preserves_literal_argument_vector(self, tmp_path, monkeypatch):
        media = tmp_path / "media"
        media.mkdir()
        monkeypatch.setattr("nanobot.execution.sandbox.get_media_dir", lambda: media)
        tool = ExecTool(working_dir=str(tmp_path), sandbox=_NATIVE_BACKEND)
        literal = "hello | $HOME; 'world'"

        result = await tool.execute(command=["printf", "%s", literal])

        assert result.startswith(f"{literal}\nExit code: 0\n"), result


@contextmanager
def _isolated_seatbelt_layout(base_dir: Path, monkeypatch):
    base_dir.mkdir(parents=True, exist_ok=True)
    root = base_dir.resolve()
    with tempfile.TemporaryDirectory(prefix="nanobot-seatbelt-peer-", dir="/tmp") as peer:
        paths = {
            "workspace": root / 'project with "quotes',
            "config": root / "config.json",
            "media": root / "media",
            "peer": Path(peer).resolve(),
        }
        paths["workspace"].mkdir()
        paths["media"].mkdir()
        paths["config"].write_text("synthetic-config")
        paths["ro"] = paths["workspace"] / "readonly"
        paths["ro"].mkdir()
        paths["rw"] = paths["peer"] / "cache"
        paths["rw"].mkdir()
        for name in ("workspace", "media", "peer", "ro", "rw"):
            (paths[name] / "sentinel").write_text("synthetic-data")
        paths["link"] = paths["workspace"] / "outside-link"
        paths["link"].symlink_to(paths["peer"], target_is_directory=True)
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.execution.sandbox.get_media_dir", lambda p=paths: p["media"])
            yield paths


async def _run_seatbelt_script(paths, script):
    workspace = paths["workspace"]
    (workspace / "probe.sh").write_text(script)
    tool = ExecTool(
        working_dir=str(workspace), sandbox="seatbelt",
        sandbox_ro_binds=[str(paths["ro"])], sandbox_rw_binds=[str(paths["rw"])],
    )
    return str(await tool.execute(command="sh probe.sh", timeout=5))


def _seatbelt_completed(result):
    match = re.fullmatch(r"(?:(.*)\n)?Exit code: (-?\d+)\nElapsed: \d+\.\ds", result, re.DOTALL)
    assert match, result
    return match.group(1) or "", int(match.group(2))


@_REQUIRES_NATIVE_SEATBELT
class TestSeatbeltNative:
    async def test_native_read_and_write_policy(self, tmp_path, monkeypatch):
        for target in ("workspace", "media", "ro", "rw"):
            with _isolated_seatbelt_layout(tmp_path / f"read_ok_{target}", monkeypatch) as layout:
                result = await _run_seatbelt_script(layout, f"cat {shlex.quote(str(layout[target] / 'sentinel'))}")
                assert _seatbelt_completed(result) == ("synthetic-data", 0), target

        for target in ("config", "peer", "link"):
            with _isolated_seatbelt_layout(tmp_path / f"read_deny_{target}", monkeypatch) as layout:
                path = layout[target] if target == "config" else layout[target] / "sentinel"
                result = await _run_seatbelt_script(layout, f"cat {shlex.quote(str(path))}")
                assert "Operation not permitted" in result, target
                assert "synthetic-" not in result

        for target in ("workspace", "rw"):
            with _isolated_seatbelt_layout(tmp_path / f"write_ok_{target}", monkeypatch) as layout:
                path = layout[target] / "sentinel"
                result = await _run_seatbelt_script(layout, f"printf changed > {shlex.quote(str(path))}")
                assert _seatbelt_completed(result) == ("", 0), target
                assert path.read_text() == "changed"

        for target in ("config", "peer", "link", "ro", "media"):
            with _isolated_seatbelt_layout(tmp_path / f"write_deny_{target}", monkeypatch) as layout:
                path = layout[target] if target == "config" else layout[target] / "sentinel"
                before = path.read_text()
                result = await _run_seatbelt_script(layout, f"printf changed > {shlex.quote(str(path))}")
                assert "Operation not permitted" in result, target
                assert path.read_text() == before

    async def test_native_environment_git_launcher_and_network(self, tmp_path, monkeypatch):
        with _isolated_seatbelt_layout(tmp_path / "env", monkeypatch) as layout:
            scratch = await _run_seatbelt_script(
                layout, 'printf "%s\\n" "$HOME"; mktemp "$TMPDIR/probe.XXXXXX" && printf ok > /dev/null',
            )
            assert "STDERR" not in scratch
            assert _seatbelt_completed(scratch)[1] == 0
            assert all(line.startswith(str(layout["workspace"])) for line in scratch.splitlines()[:2])

            git_res = await _run_seatbelt_script(layout, "git --version")
            assert "git version " in git_res
            assert _seatbelt_completed(git_res)[1] == 0

            workspace = layout["workspace"]
            impostor = workspace / "sandbox-exec"
            impostor.write_text("#!/bin/sh\nprintf shadowed-launcher")
            impostor.chmod(0o700)
            launcher_tool = ExecTool(
                working_dir=str(workspace), sandbox="seatbelt", path_prepend=str(workspace),
            )
            launcher_res = str(await launcher_tool.execute(command="printf real-sandbox", timeout=5))
            assert _seatbelt_completed(launcher_res) == ("real-sandbox", 0)

            class Handler(BaseHTTPRequestHandler):
                def do_GET(self):
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"network-ok")

                def log_message(self, *args):
                    pass

            with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
                thread = Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    net_res = await _run_seatbelt_script(
                        layout, f"curl --noproxy '*' --max-time 2 -sS http://127.0.0.1:{server.server_port}",
                    )
                    assert _seatbelt_completed(net_res) == ("network-ok", 0)
                finally:
                    server.shutdown()
                    thread.join(timeout=3)

    async def test_native_readonly_ancestor_rename_and_sibling_writes(self, tmp_path, monkeypatch):
        for target in ("ro", "media"):
            for ancestor in ("tree", "tree/branch"):
                slug = f"{target}_{ancestor.replace('/', '_')}"
                with _isolated_seatbelt_layout(tmp_path / slug, monkeypatch) as layout:
                    workspace = layout["workspace"]
                    protected = workspace / "tree" / "branch" / "readonly"
                    protected.mkdir(parents=True)
                    sentinel = protected / "sentinel"
                    sentinel.write_text("synthetic-readonly")
                    layout[target] = protected
                    moved_sentinel = Path("shifted") / protected.relative_to(workspace / ancestor) / "sentinel"

                    result = await _run_seatbelt_script(
                        layout,
                        f"mv {ancestor} shifted && printf changed > {shlex.quote(str(moved_sentinel))}",
                    )
                    assert "Operation not permitted" in result, slug
                    assert sentinel.read_text() == "synthetic-readonly"
                    assert not (workspace / "shifted").exists()

        with _isolated_seatbelt_layout(tmp_path / "siblings", monkeypatch) as layout:
            workspace = layout["workspace"]
            protected = workspace / "tree" / "readonly"
            protected.mkdir(parents=True)
            layout["ro"] = protected

            result = await _run_seatbelt_script(
                layout,
                "mkdir tree/sibling && printf writable > tree/sibling/file && "
                "mv tree/sibling tree/renamed && rm tree/renamed/file && rmdir tree/renamed",
            )
            assert _seatbelt_completed(result) == ("", 0)
            assert protected.is_dir()
            assert not (workspace / "tree" / "renamed").exists()

    async def test_native_rw_override_ancestor_policy_and_case_sensitivity(self, tmp_path, monkeypatch):
        for override in ("root", "parent", "child"):
            with _isolated_seatbelt_layout(tmp_path / f"override_{override}", monkeypatch) as layout:
                workspace = layout["workspace"]
                protected = workspace / "tree" / "readonly"
                writable = protected / "cache"
                writable.mkdir(parents=True)
                layout["ro"] = protected
                layout["rw"] = {"root": protected, "parent": protected.parent, "child": writable}[override]

                result = await _run_seatbelt_script(layout, "printf writable > tree/readonly/cache/file")
                assert _seatbelt_completed(result) == ("", 0), override
                assert (writable / "file").read_text() == "writable"

                mv_res = await _run_seatbelt_script(layout, "mv tree shifted")
                if override == "child":
                    assert "Operation not permitted" in mv_res
                    assert protected.is_dir()
                else:
                    assert _seatbelt_completed(mv_res) == ("", 0)
                    assert (workspace / "shifted" / "readonly" / "cache" / "file").read_text() == "writable"

        for override in ("root", "parent"):
            with _isolated_seatbelt_layout(tmp_path / f"case_{override}", monkeypatch) as layout:
                workspace = layout["workspace"]
                protected = workspace / "Tree" / "ReadOnly"
                protected.mkdir(parents=True)
                sentinel = protected / "sentinel"
                sentinel.write_text("synthetic-readonly")
                alias = workspace / "tree" / "readonly"
                alias.mkdir(parents=True, exist_ok=True)
                same_directory = alias.samefile(protected)
                layout["ro"] = protected
                layout["rw"] = alias if override == "root" else alias.parent

                write_res = await _run_seatbelt_script(layout, "printf writable > tree/readonly/other")
                assert _seatbelt_completed(write_res) == ("", 0)
                mv_res = await _run_seatbelt_script(layout, "mv Tree shifted")

                if same_directory:
                    assert _seatbelt_completed(mv_res) == ("", 0)
                    assert (workspace / "shifted" / "ReadOnly" / "other").read_text() == "writable"
                else:
                    assert "Operation not permitted" in mv_res
                    assert sentinel.read_text() == "synthetic-readonly"

    async def test_native_cwd_handling_for_failed_and_nested_paths(self, tmp_path, monkeypatch):
        for cwd_kind in ("missing", "file"):
            for idx, separator in enumerate(("; ", "\n", " || ")):
                with _isolated_seatbelt_layout(tmp_path / f"cwd_{cwd_kind}_{idx}", monkeypatch) as layout:
                    workspace = layout["workspace"]
                    cwd = workspace / "unusable"
                    if cwd_kind == "file":
                        cwd.write_text("not-a-directory")
                    tool = ExecTool(working_dir=str(workspace), sandbox="seatbelt")

                    result = str(await tool.execute(
                        command=f"printf first > first{separator}printf second > second",
                        working_dir=str(cwd), timeout=5,
                    ))
                    assert "cd:" in result
                    assert _seatbelt_completed(result)[1] != 0
                    assert not (workspace / "first").exists()
                    assert not (workspace / "second").exists()

        with _isolated_seatbelt_layout(tmp_path / "cwd_nested", monkeypatch) as layout:
            workspace = layout["workspace"]
            cwd = workspace / "nested 'directory"
            cwd.mkdir()
            tool = ExecTool(working_dir=str(workspace), sandbox="seatbelt")

            result = str(await tool.execute(
                command="printf first > first; printf second > second",
                working_dir=str(cwd), timeout=5,
            ))
            assert _seatbelt_completed(result) == ("", 0)
            assert (cwd / "first").read_text() == "first"
            assert (cwd / "second").read_text() == "second"
            assert not (workspace / "second").exists()
