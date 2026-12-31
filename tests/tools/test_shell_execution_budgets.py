from __future__ import annotations

import asyncio
import os
import re
import signal
import sys
import time
from contextlib import suppress
from pathlib import Path
from unittest.mock import Mock

from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.exec_session import (
    ExecSessionManager,
    ExecSessionTool,
    ListExecSessionsTool,
)
from nanobot.agent.tools.registry import is_tool_error_result
from nanobot.agent.tools.shell import ExecTool
from nanobot.execution import processes


def _python(code: str) -> list[str]:
    return [sys.executable, "-u", "-c", code]


def _session_id(output: str) -> str:
    match = re.search(r"session_id:\s*([0-9a-f]+)", output)
    assert match, output
    return match.group(1)


def _listed_ids(output: str) -> list[str]:
    return re.findall(r"^([0-9a-f]+)\s*\|", output, flags=re.MULTILINE)


def _exit_code(output: str) -> int:
    match = re.search(r"Exit code:\s*(-?\d+)", output)
    assert match, output
    return int(match.group(1))


def _silent_seconds(output: str) -> float:
    match = re.search(r"Output silent[^\n]*?(\d+(?:\.\d+)?)\s*(?:s\b|seconds?\b)", output)
    assert match, output
    return float(match.group(1))


def _elapsed_seconds(output: str) -> float:
    match = re.search(r"Elapsed:\s*(\d+(?:\.\d+)?)s", output)
    assert match, output
    return float(match.group(1))


async def _file_text(path: Path, *, timeout: float = 5) -> str:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists() and (text := path.read_text()):
            return text
        await asyncio.sleep(0.02)
    raise AssertionError(f"subprocess did not write {path} within {timeout}s")


def _pid_running(pid: int) -> bool:
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel32.OpenProcess(0x00100000, False, pid)
        if not handle:
            error = ctypes.get_last_error()
            assert error == 87, f"OpenProcess({pid}) failed: {error}"
            return False
        try:
            status = kernel32.WaitForSingleObject(handle, 0)
            assert status in (0, 258), f"WaitForSingleObject({pid}) failed: {status}"
            return status == 258
        finally:
            kernel32.CloseHandle(handle)

    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    if sys.platform != "linux":
        return True
    stat = Path(f"/proc/{pid}/stat")
    try:
        return stat.read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except (FileNotFoundError, ProcessLookupError):
        return False


async def _pid_stopped(pid: int, *, timeout: float = 6) -> None:
    deadline = time.monotonic() + timeout
    while _pid_running(pid) and time.monotonic() < deadline:
        await asyncio.sleep(0.03)
    assert not _pid_running(pid), f"subprocess {pid} is still running after {timeout}s"


async def _cleanup_pidfiles(*paths: Path) -> None:
    pids = [int(path.read_text()) for path in paths if path.exists() and path.read_text()]
    for pid in pids:
        if _pid_running(pid):
            with suppress(ProcessLookupError, OSError):
                os.kill(pid, signal.SIGTERM if sys.platform == "win32" else signal.SIGKILL)
    for pid in pids:
        await _pid_stopped(pid, timeout=3)


def _waiting_tree(parent_pidfile: Path, child_pidfile: Path) -> str:
    child = (
        "import os,time; from pathlib import Path; "
        f"Path({str(child_pidfile)!r}).write_text(str(os.getpid())); "
        "time.sleep(60)"
    )
    return (
        "import os,subprocess,sys; from pathlib import Path; "
        f"child=subprocess.Popen([sys.executable, '-u', '-c', {child!r}]); "
        f"Path({str(parent_pidfile)!r}).write_text(str(os.getpid())); "
        "child.wait()"
    )


async def test_pid_probe_handles_reaped_processes_during_proc_read(monkeypatch) -> None:
    for error, stat_exists in (
        (FileNotFoundError, True),
        (ProcessLookupError, True),
        (FileNotFoundError, False),
    ):
        with monkeypatch.context() as mp:
            mp.setattr(sys, "platform", "linux")
            mp.setattr(os, "kill", lambda _pid, _signal: None)
            mp.setattr(Path, "exists", lambda _path, _exists=stat_exists: _exists)

            def reaped(_path, _error=error):
                raise _error("process reaped after existence check")

            mp.setattr(Path, "read_text", reaped)
            assert not _pid_running(12345), f"error={error.__name__}, stat_exists={stat_exists}"

    if sys.platform == "linux":
        for disappeared in (FileNotFoundError, ProcessLookupError):
            with monkeypatch.context() as mp:
                stat = Mock()
                stat.exists.return_value = True
                stat.read_text.side_effect = disappeared("process exited during stat read")
                mp.setattr(sys.modules[__name__], "Path", Mock(return_value=stat))
                mp.setattr(
                    os, "kill", Mock(side_effect=[None, ProcessLookupError, ProcessLookupError]),
                )
                await _pid_stopped(123, timeout=1)
                stat.read_text.assert_called_once()


async def test_runtime_limits_wait_timeouts_and_idle_reporting(tmp_path):
    async def _trusted_default() -> None:
        manager = ExecSessionManager()
        tool = ExecTool(
            max_runtime=12, max_runtime_limit=1, idle_timeout=0, session_manager=manager,
        )
        try:
            initial = await tool.execute(command=_python(
                "import time; time.sleep(1.2); print('trusted default completed')"
            ))
            result = await ExecSessionTool(manager=manager).execute(
                session_id=_session_id(initial), until_exit=True, timeout_ms=5000,
            )
            assert not is_tool_error_result(result), result
            assert "trusted default completed" in result
            assert _exit_code(result) == 0
        finally:
            await manager.close_all()

    async def _wait_timeout() -> None:
        wait_dir = tmp_path / "wait_timeout"
        wait_dir.mkdir()
        ready = wait_dir / "ready"
        done = wait_dir / "done"
        wait_code = (
            "import sys; from pathlib import Path; "
            f"Path({str(ready)!r}).write_text('ready'); "
            "print('waiting for input', flush=True); line=sys.stdin.readline().strip(); "
            f"Path({str(done)!r}).write_text(line); "
            "print('completed:' + line, flush=True)"
        )
        manager = ExecSessionManager()
        tool = ExecTool(
            working_dir=str(wait_dir), max_runtime=12, max_runtime_limit=12,
            idle_timeout=1, session_manager=manager,
        )
        session_tool = ExecSessionTool(manager=manager)
        list_tool = ListExecSessionsTool(manager=manager)
        try:
            initial = await tool.execute(command=_python(wait_code), yield_time_ms=0)
            sid = _session_id(initial)
            assert await _file_text(ready) == "ready"

            waited = await session_tool.execute(session_id=sid, until_exit=True, timeout_ms=200)
            assert not is_tool_error_result(waited), waited
            assert "Wait timed out after 0.2s; session remains active." in waited
            assert f"Process running. session_id: {sid}" in waited
            listing = await list_tool.execute()
            assert _listed_ids(listing) == [sid]
            assert "| running |" in listing

            final = await session_tool.execute(
                session_id=sid, input="finish after wait\n", until_exit=True, timeout_ms=5000,
            )
            assert not is_tool_error_result(final), final
            assert "completed:finish after wait" in final
            assert _exit_code(final) == 0
            assert done.read_text() == "finish after wait"
        finally:
            await manager.close_all()

    async def _idle_report() -> None:
        idle_dir = tmp_path / "idle_report"
        idle_dir.mkdir()
        ready = idle_dir / "ready"
        done = idle_dir / "done"
        idle_code = (
            "import sys; from pathlib import Path; "
            f"Path({str(ready)!r}).write_text('ready'); "
            "line=sys.stdin.readline().strip(); "
            f"Path({str(done)!r}).write_text(line); print('silent work completed', flush=True)"
        )
        manager = ExecSessionManager(result_retention=1)
        tool = ExecTool(
            working_dir=str(idle_dir), max_runtime=12, max_runtime_limit=12,
            idle_timeout=1, session_manager=manager,
        )
        session_tool = ExecSessionTool(manager=manager)
        list_tool = ListExecSessionsTool(manager=manager)
        try:
            initial = await tool.execute(command=_python(idle_code), yield_time_ms=0)
            sid = _session_id(initial)
            assert await _file_text(ready) == "ready"
            await asyncio.sleep(1.15)

            first = await session_tool.execute(session_id=sid, timeout_ms=0)
            first_idle = _silent_seconds(first)
            assert first_idle >= 1
            assert f"Process running. session_id: {sid}" in first
            listing = await list_tool.execute()
            assert _listed_ids(listing) == [sid]
            assert "| running |" in listing
            await asyncio.sleep(0.3)
            second = await session_tool.execute(session_id=sid, timeout_ms=0)
            assert _silent_seconds(second) >= first_idle + 0.2
            assert f"Process running. session_id: {sid}" in second

            final = await session_tool.execute(
                session_id=sid, input="still alive\n", until_exit=True, timeout_ms=5000,
            )
            assert not is_tool_error_result(final), final
            assert "silent work completed" in final
            assert _exit_code(final) == 0
            assert done.read_text() == "still alive"
        finally:
            await manager.close_all()

    async def _partial_bytes() -> None:
        byte_dir = tmp_path / "partial_bytes"
        byte_dir.mkdir()
        ready = byte_dir / "ready"
        stdout_gate = byte_dir / "emit-stdout"
        stderr_gate = byte_dir / "emit-stderr"
        finish_gate = byte_dir / "finish"
        stdout_ack = byte_dir / "stdout-written"
        stderr_ack = byte_dir / "stderr-written"
        done = byte_dir / "done"
        byte_code = (
            "import os,time; from pathlib import Path; "
            f"Path({str(ready)!r}).write_text('ready')\n"
            f"while not Path({str(stdout_gate)!r}).exists(): time.sleep(0.02)\n"
            "os.write(1, bytes([0xE2]))\n"
            f"Path({str(stdout_ack)!r}).write_text('stdout')\n"
            f"while not Path({str(stderr_gate)!r}).exists(): time.sleep(0.02)\n"
            "os.write(2, bytes([0xE2]))\n"
            f"Path({str(stderr_ack)!r}).write_text('stderr')\n"
            f"while not Path({str(finish_gate)!r}).exists(): time.sleep(0.02)\n"
            f"Path({str(done)!r}).write_text(Path({str(finish_gate)!r}).read_text())\n"
            "print('byte-gated complete', flush=True)\n"
        )
        manager = ExecSessionManager()
        tool = ExecTool(
            working_dir=str(byte_dir), max_runtime=12, max_runtime_limit=12,
            idle_timeout=2, idle_action="report", session_manager=manager,
        )
        session_tool = ExecSessionTool(manager=manager)

        async def wait_for_output_activity(target_sid: str, after: float) -> float:
            async with asyncio.timeout(5):
                while True:
                    info, = await manager.list()
                    assert info.session_id == target_sid
                    assert info.returncode is None
                    output_at = info.elapsed_s - info.idle_s
                    if output_at > after:
                        return output_at
                    await asyncio.sleep(0.02)

        try:
            initial = await tool.execute(command=_python(byte_code), yield_time_ms=0)
            sid = _session_id(initial)
            assert await _file_text(ready) == "ready"
            stdout_gate.write_text("emit")
            assert await _file_text(stdout_ack) == "stdout"
            stdout_at = await wait_for_output_activity(sid, 0)

            stderr_gate.write_text("emit")
            assert await _file_text(stderr_ack) == "stderr"
            await wait_for_output_activity(sid, stdout_at)

            pending_finish = finish_gate.with_suffix(".tmp")
            pending_finish.write_text("finish")
            pending_finish.replace(finish_gate)
            final = await session_tool.execute(session_id=sid, until_exit=True, timeout_ms=5000)
            assert not is_tool_error_result(final), final
            assert "byte-gated complete" in final
            assert _exit_code(final) == 0
            assert done.read_text() == "finish"
        finally:
            await manager.close_all()

    await asyncio.gather(_trusted_default(), _wait_timeout(), _idle_report(), _partial_bytes())


async def test_idle_and_hard_runtime_budgets_terminate_processes(tmp_path):
    async def _idle_term() -> None:
        idle_dir = tmp_path / "idle_term"
        idle_dir.mkdir()
        parent_pidfile = idle_dir / "parent.pid"
        child_pidfile = idle_dir / "child.pid"
        manager = ExecSessionManager()
        tool = ExecTool(
            working_dir=str(idle_dir), max_runtime=12, max_runtime_limit=12,
            idle_timeout=1, idle_action="terminate", session_manager=manager,
        )
        session_tool = ExecSessionTool(manager=manager)
        try:
            initial = await tool.execute(
                command=_python(_waiting_tree(parent_pidfile, child_pidfile)), yield_time_ms=0,
            )
            sid = _session_id(initial)
            parent_pid = int(await _file_text(parent_pidfile))
            child_pid = int(await _file_text(child_pidfile))
            assert _pid_running(parent_pid)
            assert _pid_running(child_pid)

            await _pid_stopped(parent_pid)
            await _pid_stopped(child_pid, timeout=3)
            final = await session_tool.execute(session_id=sid, until_exit=True, timeout_ms=3000)
            assert is_tool_error_result(final), final
            assert "idle_timeout" in final
            assert _exit_code(final) != 0
        finally:
            try:
                await manager.close_all()
            finally:
                await _cleanup_pidfiles(parent_pidfile, child_pidfile)

    async def _hard_budget() -> None:
        hard_dir = tmp_path / "hard_budget"
        hard_dir.mkdir()
        pidfile = hard_dir / "process.pid"
        progress_code = (
            "import os,time; from pathlib import Path; "
            f"Path({str(pidfile)!r}).write_text(str(os.getpid())); n=0\n"
            "while True:\n"
            " n+=1\n"
            " print('progress:' + str(n), flush=True)\n"
            " time.sleep(0.1)\n"
        )
        manager = ExecSessionManager()
        tool = ExecTool(
            working_dir=str(hard_dir), max_runtime=2, max_runtime_limit=2,
            idle_timeout=1, idle_action="terminate", session_manager=manager,
        )
        session_tool = ExecSessionTool(manager=manager)
        try:
            initial = await tool.execute(command=_python(progress_code), yield_time_ms=0)
            sid = _session_id(initial)
            pid = int(await _file_text(pidfile))
            before = (await manager.list())[0]

            first = await session_tool.execute(session_id=sid, until_exit=True, timeout_ms=550)
            second = await session_tool.execute(session_id=sid, until_exit=True, timeout_ms=550)
            for waited in (first, second):
                assert "Wait timed out after 0.55s; session remains active." in waited
                assert "progress:" in waited
            after = (await manager.list())[0]
            assert before.remaining_s is not None and after.remaining_s is not None
            assert after.remaining_s <= before.remaining_s - 0.8
            assert after.idle_s < 0.7
            assert _pid_running(pid)

            await _pid_stopped(pid, timeout=5)
            final = await session_tool.execute(session_id=sid, until_exit=True, timeout_ms=3000)
            assert is_tool_error_result(final), final
            assert "max_runtime" in final
            assert "progress:" in final
            assert _exit_code(final) != 0
            assert 1.5 <= _elapsed_seconds(final) <= 3.5
            progress_counts = re.findall(r"progress:(\d+)", initial + first + second + final)
            assert max(map(int, progress_counts)) >= 8
        finally:
            try:
                await manager.close_all()
            finally:
                await _cleanup_pidfiles(pidfile)

    async def _default_yield() -> None:
        yield_dir = tmp_path / "default_yield"
        yield_dir.mkdir()
        pidfile = yield_dir / "process.pid"
        gate = yield_dir / "emit-output"
        ticks = yield_dir / "ticks"
        yield_code = (
            "import os,time; from pathlib import Path; "
            f"Path({str(pidfile)!r}).write_text(str(os.getpid()))\n"
            f"while not Path({str(gate)!r}).exists(): time.sleep(0.02)\n"
            "n=0\n"
            "while True:\n"
            " n+=1\n"
            " print('inline-progress:' + str(n), flush=True)\n"
            f" Path({str(ticks)!r}).write_text(str(n))\n"
            " time.sleep(0.1)\n"
        )
        manager = ExecSessionManager()
        tool = ExecTool(
            working_dir=str(yield_dir), max_runtime=2, max_runtime_limit=2,
            idle_timeout=1, session_manager=manager,
        )
        list_tool = ListExecSessionsTool(manager=manager)
        inline_task = None
        try:
            inline_task = asyncio.create_task(tool.execute(command=_python(yield_code)))
            pid = int(await _file_text(pidfile))
            await asyncio.sleep(1.15)

            listing = await list_tool.execute()
            assert len(_listed_ids(listing)) == 1, listing
            assert "| running |" in listing
            assert (await manager.list())[0].idle_s >= 1
            initial = await asyncio.wait_for(inline_task, timeout=2)
            sid = _session_id(initial)
            assert _listed_ids(listing) == [sid]
            assert _pid_running(pid)

            gate.write_text("emit")
            assert int(await _file_text(ticks)) >= 1
            final = await ExecSessionTool(manager=manager).execute(
                session_id=sid, until_exit=True, timeout_ms=5000,
            )
            await _pid_stopped(pid)

            assert is_tool_error_result(final), final
            assert "inline-progress:" in final
            assert "max_runtime" in final
            assert _exit_code(final) != 0
            assert 1.5 <= _elapsed_seconds(final) <= 3.5
            assert await list_tool.execute() == "No active exec sessions."
        finally:
            try:
                await manager.close_all()
            finally:
                if inline_task is not None:
                    inline_task.cancel()
                    await asyncio.gather(inline_task, return_exceptions=True)
                await _cleanup_pidfiles(pidfile)

    await asyncio.gather(_idle_term(), _hard_budget(), _default_yield())


async def test_execution_stop_and_owner_close_terminate_descendants(tmp_path, monkeypatch):
    real_spawn = processes.spawn_process_tree
    spawn_hooks: dict[str, tuple[bool, asyncio.Event]] = {}

    async def dispatched_spawn(*args, **kwargs):
        cwd = kwargs.get("cwd") if "cwd" in kwargs else (args[1] if len(args) > 1 else None)
        tree = await real_spawn(*args, **kwargs)
        hook = spawn_hooks.get(str(cwd)) if cwd is not None else None
        if hook is not None:
            early_exit, event = hook
            process = tree.process
            if early_exit:
                async with asyncio.timeout(5):
                    while process.returncode is None:
                        await asyncio.sleep(0.005)
                assert process.returncode == 0
            else:
                assert process.returncode is None
            event.set()
        return tree

    async def _run_stop_case(early_root_exit: bool, stop_reason: str, case_id: str) -> None:
        case_dir = tmp_path / case_id
        case_dir.mkdir()
        parent_pidfile = case_dir / "parent.pid"
        child_pidfile = case_dir / "child.pid"
        release_root = case_dir / "release-root"
        release_child = case_dir / "release-child"
        delayed_effect = case_dir / "delayed-effect"
        child_code = (
            "import os,time; from pathlib import Path; "
            f"Path({str(child_pidfile)!r}).write_text(str(os.getpid()))\n"
            f"while not Path({str(release_child)!r}).exists(): time.sleep(0.02)\n"
            f"Path({str(delayed_effect)!r}).write_text('child escaped execution stop')\n"
        )
        parent_code = (
            "import os,subprocess,sys,time; from pathlib import Path; "
            f"Path({str(parent_pidfile)!r}).write_text(str(os.getpid())); "
            f"subprocess.Popen([sys.executable, '-u', '-c', {child_code!r}]); "
            "print('worker launched', flush=True)\n"
        )
        if not early_root_exit:
            parent_code += f"while not Path({str(release_root)!r}).exists(): time.sleep(0.02)\n"

        spawn_returned = asyncio.Event()
        spawn_hooks[str(case_dir)] = (early_root_exit, spawn_returned)

        owner = RequestContext(channel="cli", chat_id=case_id, session_key=f"cli:{case_id}")
        manager = ExecSessionManager(max_sessions=1)
        preempt = stop_reason == "preempted_capacity"
        max_runtime = 1 if stop_reason == "max_runtime" else 12
        tool = ExecTool(
            working_dir=str(case_dir), max_runtime=max_runtime, max_runtime_limit=max_runtime,
            idle_timeout=1, session_manager=manager,
        )
        initial_exec_task = None
        initial = ""
        try:
            with request_context(owner):
                initial_exec_task = asyncio.create_task(tool.execute(
                    command=_python(parent_code), yield_time_ms=0 if preempt else 10000,
                ))
            await asyncio.wait_for(spawn_returned.wait(), timeout=5)
            parent_pid = int(await _file_text(parent_pidfile))
            child_pid = int(await _file_text(child_pidfile))
            release_root.write_text("root may exit")
            await _pid_stopped(parent_pid, timeout=1)
            assert _pid_running(child_pid), case_id
            if preempt:
                initial = await initial_exec_task
                spawn_hooks.pop(str(case_dir), None)
                promoted = await tool.execute(command=_python("input()"), yield_time_ms=0)
                assert _session_id(promoted) != _session_id(initial), case_id
            else:
                assert not initial_exec_task.done(), case_id

            if stop_reason == "owner_closed":
                assert await asyncio.wait_for(
                    manager.terminate_by_owner(owner.session_key), timeout=6,
                ) == 1, case_id
            await _pid_stopped(child_pid, timeout=5)
            release_child.write_text("perform the delayed write")
            if preempt:
                with request_context(owner):
                    final = await ExecSessionTool(manager=manager).execute(
                        session_id=_session_id(initial),
                    )
            else:
                final = await asyncio.wait_for(initial_exec_task, timeout=3)

            if stop_reason == "max_runtime":
                assert is_tool_error_result(final), f"{case_id}: {final}"
                assert "Reason: max_runtime." in final, f"{case_id}: {final}"
                assert 0.5 <= _elapsed_seconds(final) <= 2.5, f"{case_id}: {final}"
            else:
                assert not is_tool_error_result(final), f"{case_id}: {final}"
                assert f"Session terminated. Reason: {stop_reason}." in final, f"{case_id}: {final}"
            assert "worker launched" in initial + final, case_id
            assert _exit_code(final) == 0, case_id
            assert not delayed_effect.exists(), case_id
            assert await manager.list(owner_session_key=owner.session_key) == [], case_id
        finally:
            spawn_hooks.pop(str(case_dir), None)
            try:
                await _cleanup_pidfiles(parent_pidfile, child_pidfile)
            finally:
                try:
                    await asyncio.wait_for(manager.close_all(), timeout=6)
                finally:
                    if initial_exec_task is not None:
                        initial_exec_task.cancel()
                        await asyncio.gather(initial_exec_task, return_exceptions=True)

    async def _run_owner_isolation() -> None:
        owner_dir = tmp_path / "owner_isolation"
        owner_dir.mkdir()
        parent_pidfile = owner_dir / "owner-a-parent.pid"
        child_pidfile = owner_dir / "owner-a-child.pid"
        survivor_pidfile = owner_dir / "owner-b.pid"
        done = owner_dir / "owner-b-done"
        survivor_code = (
            "import os,sys; from pathlib import Path; "
            f"Path({str(survivor_pidfile)!r}).write_text(str(os.getpid())); "
            "print('owner-b-ready', flush=True); line=sys.stdin.readline().strip(); "
            f"Path({str(done)!r}).write_text(line); print('owner-b-completed', flush=True)"
        )
        owner_a = RequestContext(channel="cli", chat_id="budget-a", session_key="cli:budget-a")
        owner_b = RequestContext(channel="cli", chat_id="budget-b", session_key="cli:budget-b")
        manager = ExecSessionManager()
        tool = ExecTool(
            working_dir=str(owner_dir), max_runtime=12, max_runtime_limit=12,
            idle_timeout=1, session_manager=manager,
        )
        session_tool = ExecSessionTool(manager=manager)
        list_tool = ListExecSessionsTool(manager=manager)
        inline_task = None
        try:
            with request_context(owner_a):
                inline_task = asyncio.create_task(tool.execute(
                    command=_python(_waiting_tree(parent_pidfile, child_pidfile)), yield_time_ms=10000,
                ))
                parent_pid = int(await _file_text(parent_pidfile))
                child_pid = int(await _file_text(child_pidfile))
                assert await list_tool.execute() == "No active exec sessions."

            with request_context(owner_b):
                initial_b = await tool.execute(command=_python(survivor_code), yield_time_ms=0)
                sid_b = _session_id(initial_b)
                survivor_pid = int(await _file_text(survivor_pidfile))
                assert _listed_ids(await list_tool.execute()) == [sid_b]

            with request_context(owner_a):
                denied = await session_tool.execute(session_id=sid_b, terminate=True)
                assert is_tool_error_result(denied), denied
                assert denied == f"Error: exec session not found: {sid_b!r}"

            assert _pid_running(parent_pid)
            assert _pid_running(child_pid)
            assert await manager.terminate_by_owner("cli:budget-a") == 1
            await _pid_stopped(parent_pid, timeout=3)
            await _pid_stopped(child_pid, timeout=3)
            final_a = await asyncio.wait_for(inline_task, timeout=3)
            assert "Session terminated." in final_a
            assert _exit_code(final_a) != 0

            with request_context(owner_b):
                assert _pid_running(survivor_pid)
                listing = await list_tool.execute()
                assert _listed_ids(listing) == [sid_b]
                assert "| running |" in listing
                final_b = await session_tool.execute(
                    session_id=sid_b, input="owner-b-success\n", until_exit=True, timeout_ms=5000,
                )
                assert not is_tool_error_result(final_b), final_b
                assert "owner-b-completed" in final_b
                assert _exit_code(final_b) == 0
                assert done.read_text() == "owner-b-success"
        finally:
            try:
                await manager.close_all()
            finally:
                if inline_task is not None:
                    inline_task.cancel()
                    await asyncio.gather(inline_task, return_exceptions=True)
                await _cleanup_pidfiles(parent_pidfile, child_pidfile, survivor_pidfile)

    cases = (
        (False, "max_runtime", "ordinary-root-hard-budget"),
        (True, "max_runtime", "early-root-hard-budget"),
        (True, "owner_closed", "early-root-owner-close"),
        (True, "preempted_capacity", "early-root-preemption"),
    )
    with monkeypatch.context() as mp:
        mp.setattr(processes, "spawn_process_tree", dispatched_spawn)
        await asyncio.gather(
            *(_run_stop_case(*case) for case in cases),
            _run_owner_isolation(),
        )
