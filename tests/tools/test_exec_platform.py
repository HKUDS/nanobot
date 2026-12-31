import asyncio
import os
import re
import shutil
import sys
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from nanobot.agent.tools.exec_session import ExecSessionManager, ExecSessionTool
from nanobot.agent.tools.shell import ExecTool
from nanobot.execution import processes

_WINDOWS_ENV_KEYS = {
    "APPDATA", "LOCALAPPDATA", "ProgramData",
    "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432",
}


class _CompletedProcess:
    def __init__(self, stdout: bytes, stderr: bytes = b"", returncode: int = 0) -> None:
        self.pid = 12345
        self.returncode = returncode
        self.stdin = None
        self.stdout = asyncio.StreamReader()
        self.stderr = asyncio.StreamReader()
        self.stdout.feed_data(stdout)
        self.stdout.feed_eof()
        self.stderr.feed_data(stderr)
        self.stderr.feed_eof()

    async def wait(self) -> int:
        await asyncio.sleep(0)
        return self.returncode


class _FakeWindowsJob:
    creation_flags = 0

    def assign_and_resume(self, pid: int) -> None:
        pass

    def release(self) -> None:
        pass

    def terminate(self) -> None:
        pass


class TestBuildEnvUnix:

    def test_unix_env_keys_home_and_secret_exclusion(self, monkeypatch):
        with patch("nanobot.agent.tools.shell._IS_WINDOWS", False):
            env = ExecTool()._build_env()
        expected = {"HOME", "LANG", "TERM", "PYTHONUNBUFFERED"}
        assert expected <= set(env)
        if sys.platform != "win32":
            assert set(env) == expected

        with monkeypatch.context() as mp:
            mp.setenv("HOME", "/Users/dev")
            with patch("nanobot.agent.tools.shell._IS_WINDOWS", False):
                home_env = ExecTool()._build_env()
        assert home_env["HOME"] == "/Users/dev"

        with monkeypatch.context() as mp:
            mp.setenv("OPENAI_API_KEY", "sk-secret")
            mp.setenv("NANOBOT_TOKEN", "tok-secret")
            with patch("nanobot.agent.tools.shell._IS_WINDOWS", False):
                scrubbed = ExecTool()._build_env()
        assert "OPENAI_API_KEY" not in scrubbed
        assert "NANOBOT_TOKEN" not in scrubbed
        for value in scrubbed.values():
            assert "secret" not in value.lower()


class TestBuildEnvWindows:

    _EXPECTED_KEYS = {
        "SYSTEMROOT", "COMSPEC", "USERPROFILE", "HOMEDRIVE",
        "HOMEPATH", "TEMP", "TMP", "PATHEXT", "PATH", "PYTHONUNBUFFERED",
        *_WINDOWS_ENV_KEYS,
    }

    def test_windows_env_keys_defaults_forwarding_and_secret_exclusion(self, monkeypatch):
        with patch("nanobot.agent.tools.shell._IS_WINDOWS", True):
            env = ExecTool()._build_env()
        assert set(env) == self._EXPECTED_KEYS

        with monkeypatch.context() as mp:
            mp.setenv("OPENAI_API_KEY", "sk-secret")
            mp.setenv("NANOBOT_TOKEN", "tok-secret")
            with patch("nanobot.agent.tools.shell._IS_WINDOWS", True):
                scrubbed = ExecTool()._build_env()
        assert "OPENAI_API_KEY" not in scrubbed
        assert "NANOBOT_TOKEN" not in scrubbed
        for value in scrubbed.values():
            assert "secret" not in value.lower()

        with (
            patch("nanobot.agent.tools.shell._IS_WINDOWS", True),
            patch.dict("os.environ", {}, clear=True),
        ):
            default_env = ExecTool()._build_env()
        assert "system32" in default_env["PATH"].lower()

        with monkeypatch.context() as mp:
            mp.setenv("SYSTEMROOT", r"D:\Windows")
            with patch("nanobot.agent.tools.shell._IS_WINDOWS", True):
                forwarded = ExecTool()._build_env()
        assert forwarded["SYSTEMROOT"] == r"D:\Windows"


class TestArgumentVectorPath:

    def test_uses_parent_path_for_executable_lookup(self):
        parent_path = os.pathsep.join(("parent-bin", "system-bin"))
        with (
            patch("nanobot.agent.tools.shell._IS_WINDOWS", False),
            patch.dict(
                "os.environ",
                {"PATH": parent_path, "NANOBOT_SECRET_TOKEN": "super-secret-value"},
                clear=True,
            ),
        ):
            prepared = ExecTool()._prepare_command(["rg", "--version"])

        assert not isinstance(prepared, str)
        assert prepared.env["PATH"] == parent_path
        assert "NANOBOT_SECRET_TOKEN" not in prepared.env


class TestSpawnUnix:

    @pytest.mark.asyncio
    async def test_uses_bash_with_devnull_and_new_session(self):
        with (
            patch.object(processes, "_IS_WINDOWS", False),
            patch("asyncio.create_subprocess_exec", new_callable=AsyncMock) as mock_exec,
        ):
            mock_exec.return_value = AsyncMock()
            await processes.spawn_process_tree("echo hi", "/tmp", {"HOME": "/tmp"})

        args = mock_exec.call_args[0]
        assert "bash" in args[0]
        assert "-l" not in args
        assert "-c" in args
        assert "echo hi" in args

        kwargs = mock_exec.call_args.kwargs
        assert kwargs["stdin"] == asyncio.subprocess.DEVNULL
        assert kwargs["start_new_session"] is True


class TestSpawnWindows:
    @pytest.fixture(autouse=True)
    def windows_launcher(self, monkeypatch):
        monkeypatch.setattr(processes, "_IS_WINDOWS", True)
        monkeypatch.setattr(processes, "_create_windows_job", _FakeWindowsJob)

    @pytest.mark.asyncio
    async def test_job_assignment_failure_kills_suspended_process(self):
        env = {"PATH": ""}
        for command, shell_program in (
            ("echo hi", None),
            ("echo hi", "cmd"),
            ([sys.executable, "--version"], None),
        ):
            process = AsyncMock()
            process.pid = 123
            process.returncode = None
            process.kill = MagicMock()
            process.wait.return_value = -9
            job = MagicMock(spec=_FakeWindowsJob)
            job.creation_flags = 0x4
            job.assign_and_resume.side_effect = OSError("OpenProcess failed")

            with (
                patch("asyncio.create_subprocess_exec", return_value=process) as mock_exec,
                patch("asyncio.create_subprocess_shell", return_value=process) as mock_shell,
                patch.object(processes, "_create_windows_job", return_value=job),
                pytest.raises(OSError, match="OpenProcess failed"),
            ):
                await processes.spawn_process_tree(command, r"C:\work", env, shell_program)

            launcher = mock_shell if shell_program == "cmd" else mock_exec
            assert launcher.call_args.kwargs["creationflags"] == job.creation_flags
            job.assign_and_resume.assert_called_once_with(process.pid)
            job.terminate.assert_called_once_with()
            process.kill.assert_called_once_with()
            process.wait.assert_awaited_once_with()

    @pytest.mark.asyncio
    async def test_shell_selection_wrapping_utf8_and_cmd_passthrough(self):
        single_env = {"COMSPEC": r"C:\Windows\system32\cmd.exe", "PATH": "/usr/bin"}
        with patch("asyncio.create_subprocess_exec", new_callable=AsyncMock) as mock_exec:
            mock_exec.return_value = AsyncMock()
            await processes.spawn_process_tree("dir", r"C:\work", single_env)
        args, kwargs = mock_exec.call_args[0], mock_exec.call_args[1]
        assert any(shell in args[0].lower() for shell in ("pwsh", "powershell"))
        assert "-NoProfile" in args
        assert "-NonInteractive" in args
        assert "-Command" in args
        assert "dir" in args[-1]
        assert kwargs["stdin"] == asyncio.subprocess.DEVNULL
        assert kwargs["cwd"] == r"C:\work"
        assert kwargs["env"] == single_env

        with patch("asyncio.create_subprocess_exec", new_callable=AsyncMock) as mock_exec:
            mock_exec.return_value = AsyncMock()
            await processes.spawn_process_tree(
                'python -c "print(1)\nprint(2)"', r"C:\work", {"PATH": ""},
            )
        args, kwargs = mock_exec.call_args[0], mock_exec.call_args[1]
        assert any(shell in args[0].lower() for shell in ("pwsh", "powershell"))
        assert "-NoProfile" in args
        assert "-NonInteractive" in args
        assert "-Command" in args
        assert "print(1)" in args[-1]
        assert "print(2)" in args[-1]
        assert kwargs["cwd"] == r"C:\work"
        assert kwargs["env"] == {"PATH": ""}

        cmd_env = {"COMSPEC": r"C:\Windows\system32\cmd.exe", "PATH": ""}
        with patch("asyncio.create_subprocess_shell", new_callable=AsyncMock) as mock_shell:
            mock_shell.return_value = AsyncMock()
            await processes.spawn_process_tree(
                'echo "a & b"', r"C:\work", cmd_env,
                shell_program=r"C:\Windows\system32\cmd.exe",
            )
        assert mock_shell.call_args[0] == ('echo "a & b"',)
        assert mock_shell.call_args[1]["cwd"] == r"C:\work"
        assert mock_shell.call_args[1]["env"] == cmd_env

        with patch("asyncio.create_subprocess_exec", new_callable=AsyncMock) as mock_exec:
            mock_exec.return_value = AsyncMock()
            await processes.spawn_process_tree("cmd /c exit 7", r"C:\work", {"PATH": ""})
        exit_cmd = mock_exec.call_args[0][-1]
        assert "cmd /c exit 7" in exit_cmd
        assert "if ($LASTEXITCODE -ne $null) { exit $LASTEXITCODE }" in exit_cmd

        with patch("asyncio.create_subprocess_exec", new_callable=AsyncMock) as mock_exec:
            mock_exec.return_value = AsyncMock()
            await processes.spawn_process_tree("Write-Output 'café 你好'", r"C:\work", {"PATH": ""})
        utf8_cmd = mock_exec.call_args[0][-1]
        assert "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)" in utf8_cmd
        assert (
            "if ($PSVersionTable.PSVersion.Major -lt 6) { "
            "$OutputEncoding = [Console]::OutputEncoding }"
        ) in utf8_cmd
        assert "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'" in utf8_cmd

        for quoted_cmd in (
            r'"D:\Program Files\Python\python.exe" -u -c "print(1)"',
            r'"D:\Program Files\Git\cmd\git.exe"',
        ):
            with patch("asyncio.create_subprocess_exec", new_callable=AsyncMock) as mock_exec:
                mock_exec.return_value = AsyncMock()
                await processes.spawn_process_tree(quoted_cmd, r"C:\work", {"PATH": ""})
            assert f"\n& {quoted_cmd}\n" in mock_exec.call_args[0][-1], quoted_cmd

        def fake_which(command):
            if command == "pwsh":
                return r"C:\Program Files\PowerShell\7\pwsh.exe"
            if command == "powershell":
                return r"C:\Windows\system32\WindowsPowerShell\v1.0\powershell.exe"
            return None

        with (
            patch.object(processes.shutil, "which", side_effect=fake_which),
            patch("asyncio.create_subprocess_exec", new_callable=AsyncMock) as mock_exec,
        ):
            mock_exec.return_value = AsyncMock()
            await processes.spawn_process_tree("dir", r"C:\work", {"PATH": ""})
        assert "pwsh" in mock_exec.call_args[0][0].lower()


class TestPathAppendPlatform:

    @pytest.mark.asyncio
    async def test_unix_path_prepend_and_append_export_safely(self):
        cases = [
            (
                {"path_append": "/opt/bin; echo INJECTED"},
                "ls",
                'export PATH="$PATH:$NANOBOT_PATH_APPEND"; ls',
                {"NANOBOT_PATH_APPEND": "/opt/bin; echo INJECTED"},
            ),
            (
                {"path_prepend": "/venv/bin; echo INJECTED"},
                "python --version",
                'export PATH="$NANOBOT_PATH_PREPEND:$PATH"; python --version',
                {"NANOBOT_PATH_PREPEND": "/venv/bin; echo INJECTED"},
            ),
            (
                {"path_prepend": "/venv/bin", "path_append": "/usr/sbin"},
                "python --version",
                'export PATH="$NANOBOT_PATH_PREPEND:$PATH:$NANOBOT_PATH_APPEND"; python --version',
                {"NANOBOT_PATH_PREPEND": "/venv/bin", "NANOBOT_PATH_APPEND": "/usr/sbin"},
            ),
        ]
        for tool_kwargs, command, expected_cmd, expected_env in cases:
            captured_cmd = None
            captured_env: dict[str, str] = {}

            async def capture_spawn(
                cmd, cwd, env, shell_program=None, login=True, *, stdin=None,
                _captured_env=captured_env,
            ):
                nonlocal captured_cmd
                captured_cmd = cmd
                _captured_env.update(env)
                return processes.ProcessTree(_CompletedProcess(b"ok"))

            with (
                patch("nanobot.agent.tools.shell._IS_WINDOWS", False),
                patch("nanobot.agent.tools.shell.os.pathsep", ":"),
                patch.object(processes, "spawn_process_tree", side_effect=capture_spawn),
                patch.object(ExecTool, "_guard_command", return_value=None),
            ):
                await ExecTool(**tool_kwargs).execute(command=command)

            assert captured_cmd == expected_cmd
            assert "INJECTED" not in captured_cmd
            for key, value in expected_env.items():
                assert captured_env[key] == value

    @pytest.mark.asyncio
    async def test_windows_path_prepend_and_append_modifies_env(self):
        captured_env: dict[str, str] = {}

        async def capture_spawn(
            cmd, cwd, env, shell_program=None, login=True, *, stdin=None,
        ):
            captured_env.clear()
            captured_env.update(env)
            return processes.ProcessTree(_CompletedProcess(b"ok"))

        with (
            patch("nanobot.agent.tools.shell._IS_WINDOWS", True),
            patch("nanobot.agent.tools.shell.os.pathsep", ";"),
            patch.object(processes, "spawn_process_tree", side_effect=capture_spawn),
            patch.object(ExecTool, "_guard_command", return_value=None),
        ):
            await ExecTool(path_append=r"C:\tools\bin").execute(command="dir")
        assert captured_env["PATH"].endswith(r";C:\tools\bin")

        with (
            patch("nanobot.agent.tools.shell._IS_WINDOWS", True),
            patch("nanobot.agent.tools.shell.os.pathsep", ";"),
            patch.object(ExecTool, "_build_env", return_value={"PATH": r"C:\Windows\System32"}),
            patch.object(processes, "spawn_process_tree", side_effect=capture_spawn),
            patch.object(ExecTool, "_guard_command", return_value=None),
        ):
            await ExecTool(
                path_prepend=r"C:\venv\Scripts", path_append=r"C:\tools\bin",
            ).execute(command="python --version")
        assert captured_env["PATH"] == r"C:\venv\Scripts;C:\Windows\System32;C:\tools\bin"


class TestSandboxPlatform:

    @pytest.mark.asyncio
    async def test_sandbox_windows_skip_and_unix_launch_binds(self, tmp_path):
        for backend in ("bwrap", "seatbelt"):
            with (
                patch("nanobot.agent.tools.shell._IS_WINDOWS", True),
                patch.object(
                    processes, "spawn_process_tree",
                    return_value=processes.ProcessTree(_CompletedProcess(b"ok")),
                ) as mock_spawn,
                patch.object(ExecTool, "_guard_command", return_value=None),
            ):
                result = await ExecTool(sandbox=backend).execute(command="dir")
            assert "ok" in result, backend
            assert backend not in mock_spawn.call_args[0][0]

            case_dir = tmp_path / backend
            case_dir.mkdir()
            trusted_bin = case_dir / "trusted-bin"
            launcher = trusted_bin / ("bwrap" if backend == "bwrap" else "sandbox-exec")
            workspace = case_dir / "project"
            tool_bin = case_dir / "tool-bin"
            tool_cache = case_dir / "tool-cache"

            with (
                patch("nanobot.agent.tools.shell._IS_WINDOWS", False),
                patch("nanobot.execution.sandbox.resolve_sandbox_launcher", return_value=str(launcher)),
                patch.object(
                    processes, "spawn_process_tree",
                    return_value=processes.ProcessTree(_CompletedProcess(b"sandboxed")),
                ) as mock_spawn,
                patch.object(ExecTool, "_guard_command", return_value=None),
            ):
                tool = ExecTool(
                    sandbox=backend,
                    working_dir=str(workspace),
                    sandbox_ro_binds=[str(tool_bin)],
                    sandbox_rw_binds=[str(tool_cache)],
                )
                result = await tool.execute(command="ls")

            assert "sandboxed" in result, backend
            command, cwd, *_ = mock_spawn.call_args.args
            assert isinstance(command, list)
            assert command[0] == str(launcher)
            assert cwd == str(workspace.resolve())
            if backend == "bwrap":
                assert command[-9:-3] == [
                    "--bind-try", str(tool_cache.resolve()), str(tool_cache.resolve()),
                    "--chdir", cwd, "--",
                ]
                assert command[-12:-9] == [
                    "--ro-bind-try", str(tool_bin.resolve()), str(tool_bin.resolve()),
                ]
            else:
                profile = command[2]
                ro = str(tool_bin.resolve()).replace("\\", "\\\\")
                rw = str(tool_cache.resolve()).replace("\\", "\\\\")
                assert f'(deny file-write* (subpath "{ro}"))' in profile
                assert f'(allow file-read* file-write* (subpath "{rw}"))' in profile


class TestExecuteEndToEnd:

    @pytest.mark.asyncio
    async def test_windows_and_unix_execution_paths_and_login_default(self):
        for yield_time_ms, stdin in (
            (None, asyncio.subprocess.DEVNULL),
            (1000, asyncio.subprocess.PIPE),
        ):
            mock_proc = _CompletedProcess(b"hello world\r\n")
            job = MagicMock(spec=_FakeWindowsJob)
            job.creation_flags = 0x4
            with (
                patch("nanobot.agent.tools.shell._IS_WINDOWS", True),
                patch.object(processes, "_IS_WINDOWS", True),
                patch.object(processes, "_create_windows_job", return_value=job),
                patch("asyncio.create_subprocess_exec", return_value=mock_proc) as mock_exec,
                patch.object(ExecTool, "_guard_command", return_value=None),
            ):
                result = await ExecTool().execute(command="echo hello world", yield_time_ms=yield_time_ms)
            assert "hello world" in result
            assert "Exit code: 0" in result
            assert "session_id:" not in result
            assert mock_exec.call_args.kwargs["stdin"] == stdin
            job.assign_and_resume.assert_called_once_with(mock_proc.pid)
            job.release.assert_called_once_with()
            job.terminate.assert_not_called()

            unix_proc = _CompletedProcess(b"hello world\n")
            with (
                patch("nanobot.agent.tools.shell._IS_WINDOWS", False),
                patch.object(
                    processes, "spawn_process_tree", return_value=processes.ProcessTree(unix_proc),
                ) as mock_spawn,
                patch.object(ExecTool, "_guard_command", return_value=None),
            ):
                result = await ExecTool().execute(command="echo hello world", yield_time_ms=yield_time_ms)
            assert "hello world" in result
            assert "Exit code: 0" in result
            assert "session_id:" not in result
            assert mock_spawn.call_args.kwargs.get("stdin", asyncio.subprocess.DEVNULL) == stdin

        captured_login: list[bool | None] = []

        async def capture_spawn(
            cmd, cwd, env, shell_program=None, login=None, *, stdin=None,
        ):
            captured_login.append(login)
            return processes.ProcessTree(_CompletedProcess(b"ok\n"))

        with (
            patch("nanobot.agent.tools.shell._IS_WINDOWS", False),
            patch.object(processes, "spawn_process_tree", side_effect=capture_spawn),
            patch.object(ExecTool, "_guard_command", return_value=None),
        ):
            tool = ExecTool()
            await tool.execute(command="echo ok")
            await tool.execute(command="echo ok", login=True)
        assert captured_login == [False, True]


class TestExtractAbsolutePaths:

    def test_extracts_windows_unc_unix_home_and_empty_paths(self):
        with patch("nanobot.agent.tools.shell._IS_WINDOWS", True):
            assert r"C:\Users\Public" in ExecTool._extract_absolute_paths(r"dir C:\Users\Public")
            assert r"\\server\share" in ExecTool._extract_absolute_paths(r"dir \\server\share")

            copy_paths = ExecTool._extract_absolute_paths(
                r"copy \\server\share\folder\file.txt D:\backup"
            )
            assert r"\\server\share\folder\file.txt" in copy_paths
            assert r"D:\backup" in copy_paths

            assert r"\\server\share\docs\readme.txt" in ExecTool._extract_absolute_paths(
                r'type "\\server\share\docs\readme.txt"'
            )

            mixed_paths = ExecTool._extract_absolute_paths(
                r'copy \\server\data\file.txt C:\local\temp && ls /tmp'
            )
            assert r"\\server\data\file.txt" in mixed_paths
            assert any("C:\\" in p for p in mixed_paths)
            assert "/tmp" in mixed_paths

            assert "C:" in ExecTool._extract_absolute_paths("dir C:")
            assert "C:secret.txt" in ExecTool._extract_absolute_paths("type C:secret.txt")
            assert r"C:sub\file.txt" in ExecTool._extract_absolute_paths(r"type C:sub\file.txt")
            assert "C:" in ExecTool._extract_absolute_paths('cmd /c "dir C:"')
            assert "C:" in ExecTool._extract_absolute_paths(
                'powershell -NoProfile -Command "dir C:"'
            )
            assert "C:secret.txt" in ExecTool._extract_absolute_paths(
                "python -c \"open('C:secret.txt')\""
            )
            assert "C:" in ExecTool._extract_absolute_paths(
                "python -c \"import os; os.listdir('C:')\""
            )

            for benign in (
                "date +%H:%M",
                "date +%C:%M",
                "date +%d:%M",
                "awk -F: '{print $1}'",
                "jq '{a: 1, c: 2, d: 3}'",
                "python -c 'd = {c: 1}'",
                "python -c 'if c: print(1)'",
                "python -c 'class C: pass'",
                'curl -H "D: 1" https://example.com',
                'echo "c: hello"',
                'Get-Date -Format "d:H:m"',
            ):
                assert ExecTool._extract_absolute_paths(benign) == [], benign

        with patch("nanobot.agent.tools.shell._IS_WINDOWS", False):
            assert "~/config.txt" in ExecTool._extract_absolute_paths("cat ~/config.txt")
            assert ExecTool._extract_absolute_paths("echo hello") == []
            for benign in (
                "date +%H:%M",
                "awk -F: '{print $1}'",
                "jq '{a: 1}'",
                "python3 -c 'if a: print(1)'",
                'curl -H "X: 1" https://example.com',
                r"dir C:\Users\Public",
            ):
                assert ExecTool._extract_absolute_paths(benign) == [], benign


class TestWindowsMultilineExec:

    @pytest.mark.asyncio
    async def test_multiline_python_and_node_use_powershell(self):
        cases = [
            ('python -c "print(1)\nprint(2)"', b"1\n2\n", ["1", "2", "Exit code: 0"]),
            ('node -e "console.log(1)\nconsole.log(2)"', b"1\n", ["1"]),
        ]
        for command, stdout, expected_tokens in cases:
            with (
                patch("nanobot.agent.tools.shell._IS_WINDOWS", True),
                patch("asyncio.create_subprocess_exec", new_callable=AsyncMock) as mock_exec,
                patch.object(processes, "_IS_WINDOWS", True),
                patch.object(processes, "_create_windows_job", side_effect=_FakeWindowsJob),
                patch.object(ExecTool, "_guard_command", return_value=None),
            ):
                mock_exec.return_value = _CompletedProcess(stdout)
                result = await ExecTool().execute(command=command)

            for token in expected_tokens:
                assert token in result, f"command={command}"
            args = mock_exec.call_args[0]
            assert any(shell in args[0].lower() for shell in ("pwsh", "powershell"))


class TestResolveShellWindows:

    @pytest.mark.asyncio
    async def test_resolves_allowed_and_rejected_windows_shells(self):
        with (
            patch("nanobot.agent.tools.shell._IS_WINDOWS", True),
            patch("asyncio.create_subprocess_exec", new_callable=AsyncMock) as mock_exec,
            patch.object(processes, "_IS_WINDOWS", True),
            patch.object(processes, "_create_windows_job", side_effect=_FakeWindowsJob),
            patch.object(ExecTool, "_guard_command", return_value=None),
        ):
            mock_exec.return_value = _CompletedProcess(b"hello\n")
            ps_result = await ExecTool().execute(command="echo hello", shell="powershell")
        assert "hello" in ps_result
        ps_args = mock_exec.call_args[0]
        assert "powershell" in ps_args[0].lower()
        assert "-NonInteractive" in ps_args

        with (
            patch("nanobot.agent.tools.shell._IS_WINDOWS", True),
            patch("asyncio.create_subprocess_shell", new_callable=AsyncMock) as mock_shell,
            patch.object(processes, "_IS_WINDOWS", True),
            patch.object(processes, "_create_windows_job", side_effect=_FakeWindowsJob),
            patch.object(ExecTool, "_guard_command", return_value=None),
        ):
            mock_shell.return_value = _CompletedProcess(b'"a & b"\n')
            cmd_result = await ExecTool().execute(command='echo "a & b"', shell="cmd")
        assert '"a & b"' in cmd_result
        assert mock_shell.call_args[0] == ('echo "a & b"',)

        with patch("nanobot.agent.tools.shell._IS_WINDOWS", True):
            bash_result = await ExecTool().execute(command="echo hello", shell="bash")
        assert "Error: unsupported shell" in bash_result
        assert "Allowed: powershell, pwsh, cmd" in bash_result


@pytest.mark.skipif(
    sys.platform != "win32",
    reason="requires Windows",
)
class TestWindowsRealExec:

    async def _execute(self, command, shell=None, **kwargs):
        manager = ExecSessionManager()
        try:
            initial = await ExecTool(session_manager=manager, **kwargs).execute(command=command, shell=shell)
            match = re.search(r"session_id:\s*([0-9a-f]+)", initial)
            if match is None:
                return initial
            final = await ExecSessionTool(manager=manager).execute(
                session_id=match.group(1), until_exit=True,
            )
            return initial + "\n" + final
        finally:
            await manager.close_all()

    @pytest.mark.skipif(shutil.which("pwsh") is None, reason="requires PowerShell 7")
    @pytest.mark.asyncio
    async def test_single_line_and_separator_uses_pwsh(self):
        result = await self._execute(command="echo before && echo after", timeout=10)

        assert "before" in result
        assert "after" in result
        assert "Exit code: 0" in result

    @pytest.mark.asyncio
    async def test_real_windows_cmd_exit_code_and_powershell_utf8(self, tmp_path):
        python = sys.executable.replace("'", "''")

        async def _check_cmd() -> None:
            cmd_result = await self._execute(command='echo "a & b"', shell="cmd", timeout=10)
            assert '"a & b"' in cmd_result
            assert r'\"a & b\"' not in cmd_result
            assert "Exit code: 0" in cmd_result

        async def _check_exit_code() -> None:
            exit_result = await self._execute(command="cmd /c exit 7", timeout=10)
            assert "Exit code: 7" in exit_result

        async def _check_utf8() -> None:
            utf8_result = await self._execute(
                working_dir=str(tmp_path), timeout=180,
                command=(
                    "Write-Output 'file café λ 你好' > marker.txt; "
                    "Write-Output 'café λ 你好'; "
                    "[Console]::Error.WriteLine('warn λ 你好')"
                ),
                shell="powershell",
            )
            assert "café λ 你好" in utf8_result
            assert "warn λ 你好" in utf8_result
            assert "\x00" not in utf8_result
            assert "Exit code: 0" in utf8_result
            data = (tmp_path / "marker.txt").read_bytes()
            assert b"\x00" not in data
            assert data.decode("utf-8-sig").strip() == "file café λ 你好"

        async def _check_pipe() -> None:
            pipe_result = await self._execute(
                timeout=180,
                command=(
                    f"[string][char]0x4F1A | & '{python}' "
                    '-c "import sys; print(sys.stdin.buffer.read().hex())"'
                ),
                shell="powershell",
            )
            assert "e4bc9a0d0a" in pipe_result
            assert "Exit code: 0" in pipe_result

        async def _check_session() -> None:
            manager = ExecSessionManager()
            try:
                session_result = await ExecTool(timeout=180, session_manager=manager).execute(
                    command="Start-Sleep -Milliseconds 350; Write-Output 'café λ 你好'",
                    shell="powershell",
                    yield_time_ms=150,
                )
                if "session_id:" in session_result:
                    session_id = session_result.split("session_id:", 1)[1].splitlines()[0].strip()
                    poll_result = await ExecSessionTool(manager=manager).execute(
                        session_id=session_id,
                        input="",
                        wait_for="café λ 你好",
                        timeout_ms=120_000,
                    )
                    session_result += "\n" + poll_result
                    if "Process running." in poll_result:
                        final_result = await ExecSessionTool(manager=manager).execute(
                            session_id=session_id,
                            input="",
                            timeout_ms=30_000,
                        )
                        session_result += "\n" + final_result
                        assert "Process running." not in final_result
                assert "café λ 你好" in session_result
                assert "Exit code: 0" in session_result
                assert "\x00" not in session_result
            finally:
                await manager.close_all()

        await asyncio.gather(
            _check_cmd(), _check_exit_code(), _check_utf8(), _check_pipe(), _check_session(),
        )
