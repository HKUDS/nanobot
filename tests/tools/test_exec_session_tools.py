from __future__ import annotations

import asyncio
import base64
import re
import shlex
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import make_agent_loop
from loguru import logger

from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.context import RequestContext, bind_request_context, reset_request_context
from nanobot.agent.tools.exec_session import (
    MAX_OUTPUT_CHARS,
    ExecSessionManager,
    ExecSessionTool,
    ListExecSessionsTool,
    _BoundedOutputBuffer,
    _ExecSession,
    _SessionPoll,
    _truncate_output,
)
from nanobot.agent.tools.registry import is_tool_error_result
from nanobot.agent.tools.shell import ExecTool
from nanobot.bus.queue import MessageBus
from nanobot.execution import processes
from nanobot.providers.base import GenerationSettings


def _python_command(code: str) -> str:
    if sys.platform == "win32":
        return f"{subprocess.list2cmdline([sys.executable])} -u -c {subprocess.list2cmdline([code])}"
    return f"{shlex.quote(sys.executable)} -u -c {shlex.quote(code)}"


def _waiting_shell_command(initial: str, *, delayed: str | None = None) -> str:
    """Print deterministic output, optionally gated by stdin, then keep waiting.

    Long-lived Python children keep inherited pipes open after their parent
    shell is terminated on Windows. These tests exercise exec-session control,
    not process-tree semantics, so keep the waiter in the managed shell.
    """
    if sys.platform == "win32":
        def quote(value: str) -> str:
            return "'" + value.replace("'", "''") + "'"

        parts = [f"Write-Output {quote(initial)}"]
        if delayed is not None:
            parts.extend(("$null = [Console]::In.ReadLine()", f"Write-Output {quote(delayed)}"))
        parts.append("$null = [Console]::In.ReadLine()")
        return "; ".join(parts)

    parts = [f"printf '%s\\n' {shlex.quote(initial)}"]
    if delayed is not None:
        parts.extend(("IFS= read -r _", f"printf '%s\\n' {shlex.quote(delayed)}"))
    parts.append("IFS= read -r _")
    return "; ".join(parts)


def _session_id(output: str) -> str:
    match = re.search(r"session_id:\s*([0-9a-f]+)", output)
    assert match, output
    return match.group(1)


def _session_process(
    *,
    stdout: asyncio.StreamReader | None = None,
    stderr: asyncio.StreamReader | None = None,
) -> tuple[SimpleNamespace, asyncio.Event]:
    exited = asyncio.Event()
    process = SimpleNamespace(pid=12345, stdout=stdout, stderr=stderr, returncode=None)

    async def wait() -> int:
        await exited.wait()
        assert process.returncode is not None
        return process.returncode

    process.wait = wait
    return process, exited


async def _cancel_session_tasks(session: _ExecSession) -> None:
    tasks = [session._stdout_task, session._stderr_task, session._completion_task]
    tasks.extend(task for task in (session._timeout_task, session._kill_task) if task is not None)
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def _poll_if_running(
    initial: str,
    tool: ExecSessionTool,
    *,
    timeout_ms: int = 2000,
) -> tuple[str, str]:
    if "session_id:" not in initial:
        return initial, initial
    final = await tool.execute(
        session_id=_session_id(initial),
        until_exit=True,
        timeout_ms=timeout_ms,
    )
    return f"{initial}\n{final}", final


def _make_shutdown_loop(workspace: Path) -> AgentLoop:
    provider = MagicMock(aclose=AsyncMock(), generation=GenerationSettings())
    return make_agent_loop(bus=MessageBus(), provider=provider, workspace=workspace, model="test-model")


async def test_exec_default_observation_returns_live_session(tmp_path):
    for label, diagnostic in (("silent", False), ("error-output", True)):
        case_dir = tmp_path / label
        case_dir.mkdir()
        manager = ExecSessionManager()
        tool = ExecTool(working_dir=str(case_dir), timeout=20, session_manager=manager)
        observer = ExecSessionTool(manager=manager)
        release = case_dir / "release"
        command = _python_command(
            "import sys,time\n"
            "from pathlib import Path\n"
            "assert sys.stdin.read() == ''\n"
            + ("print('locator failed', file=sys.stderr, flush=True)\n" if diagnostic else "")
            + "print('ready with stdin EOF', flush=True)\n"
            "while not Path('release').exists(): time.sleep(0.01)\n"
            "print('released', flush=True)\n"
            "sys.exit(7)"
        )
        try:
            initial = await asyncio.wait_for(tool.execute(command=command), timeout=5)
            sid = _session_id(initial)
            assert "Initial wait ended; session remains active." in initial, label
            assert "Elapsed:" in initial, label
            assert "Runtime remaining:" in initial, label
            combined = initial
            expected = ["ready with stdin EOF"]
            if diagnostic:
                expected.append("locator failed")
            for marker in expected:
                if marker not in combined:
                    combined += await observer.execute(session_id=sid, wait_for=marker)
            assert "ready with stdin EOF" in combined, label
            if diagnostic:
                assert "locator failed" in combined, label
            assert "released" not in combined, label
            release.touch()
            final = await observer.execute(session_id=sid, until_exit=True, timeout_ms=5000)
            assert "released" in final, label
            assert "Exit code: 7" in final, label
        finally:
            release.touch()
            await manager.close_all()


async def test_exec_short_command_completion_aliases_and_yield_timing(tmp_path):
    # Short command returns output and exit code.
    manager = ExecSessionManager()
    try:
        tool = ExecTool(working_dir=str(tmp_path), timeout=5, session_manager=manager)
        initial = await tool.execute(command="echo hello")
        combined, _ = await _poll_if_running(initial, ExecSessionTool(manager=manager), timeout_ms=5000)
        assert "hello" in combined
        assert "Exit code: 0" in combined
    finally:
        await manager.close_all()

    # Trusted user shell waits past initial yield for complete result.
    manager = ExecSessionManager()
    try:
        tool = ExecTool(working_dir=str(tmp_path), timeout=10, session_manager=manager)
        result = await tool.execute_to_completion(
            command=_python_command("import time,sys; time.sleep(1.2); print('user result'); sys.exit(7)"),
            working_dir=str(tmp_path),
        )
        assert "user result" in result
        assert "Exit code: 7" in result
        assert "session_id:" not in result
    finally:
        await manager.close_all()

    # Command aliases (`cmd`, `workdir`).
    alias_dir = tmp_path / "aliases"
    alias_dir.mkdir()
    alias_tool = ExecTool(working_dir="/")
    alias_result = await alias_tool.execute(
        cmd=_python_command("import os; print(os.getcwd())"),
        workdir=str(alias_dir),
        yield_time_ms=10000,
    )
    assert str(alias_dir) in alias_result
    assert "Exit code: 0" in alias_result

    # Completed session output when yield_time_ms is specified.
    manager = ExecSessionManager()
    try:
        tool = ExecTool(working_dir=str(tmp_path), timeout=5, session_manager=manager)
        stdin_tool = ExecSessionTool(manager=manager)
        initial = await tool.execute(command="echo hello", yield_time_ms=1000)
        result, final = await _poll_if_running(initial, stdin_tool)
        assert "hello" in result
        assert "Exit code: 0" in final
        assert "session_id:" not in final
    finally:
        await manager.close_all()

    # Long yield_time_ms returns early once process exits.
    early_dir = tmp_path / "early_exit"
    early_dir.mkdir()
    manager = ExecSessionManager()
    tool = ExecTool(working_dir=str(early_dir), timeout=20, session_manager=manager)
    ready, release = early_dir / "ready", early_dir / "release"
    command = _python_command(
        "from pathlib import Path\nimport time\n"
        "Path('ready').write_text('ready')\n"
        "while not Path('release').exists(): time.sleep(0.01)\n"
        "print('done')"
    )
    pending = asyncio.create_task(tool.execute(command=command, yield_time_ms=15000))
    try:
        async with asyncio.timeout(10):
            while not ready.exists():
                if pending.done():
                    pytest.fail(f"child exited before readiness: {await pending}")
                await asyncio.sleep(0.01)
        release.touch()
        early_result = await asyncio.wait_for(pending, timeout=3)
    finally:
        release.touch()
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)
        await manager.close_all()
    assert "done" in early_result
    assert "Exit code: 0" in early_result
    assert "session_id:" not in early_result


async def test_exec_output_buffering_utf8_decoding_and_unpolled_bounds(tmp_path):
    # _BoundedOutputBuffer keeps head/tail and exact drop count.
    buffer = _BoundedOutputBuffer(10)
    buffer.append("012345")
    buffer.append("6789ABCDEF")
    assert buffer.retained_chars == 10
    assert buffer.drain() == ("01234BCDEF", 6)
    assert buffer.retained_chars == 0

    # _ExecSession preserves UTF-8 across stdout/stderr chunk boundaries.
    stdout = asyncio.StreamReader()
    stderr = asyncio.StreamReader()
    stdout_bytes = b"a" * 4095 + "你好🙂".encode() + b"\xe2\x82"
    stderr_bytes = b"b" * 4094 + "🙂é".encode() + b"\xff"
    stdout.feed_data(stdout_bytes[:4096])
    stderr.feed_data(stderr_bytes[:4096])
    process, exited = _session_process(stdout=stdout, stderr=stderr)
    session = _ExecSession(
        session_id="utf8-output",
        process_tree=processes.ProcessTree(process),
        command="test",
        cwd=".",
        timeout=None,
    )
    try:
        await asyncio.sleep(0)
        stdout.feed_data(stdout_bytes[4096:])
        stderr.feed_data(stderr_bytes[4096:])
        stdout.feed_eof()
        stderr.feed_eof()
        process.returncode = 0
        exited.set()
        await asyncio.wait_for(session._completion_task, timeout=2)
        assert session._stdout.drain() == ("a" * 4095 + "你好🙂\ufffd", 0)
        assert session._stderr.drain() == ("b" * 4094 + "🙂é\ufffd", 0)
    finally:
        await _cancel_session_tasks(session)

    # Live session bounds unpolled stdout and stderr.
    manager = ExecSessionManager()
    try:
        tool = ExecTool(working_dir=str(tmp_path), timeout=5, session_manager=manager)
        command = _python_command(
            "import sys,time; time.sleep(0.05); "
            "sys.stdout.write('OUT_HEAD' + 'o' * 200000 + 'OUT_TAIL'); "
            "sys.stderr.write('ERR_HEAD' + 'e' * 200000 + 'ERR_TAIL')"
        )
        initial = await tool.execute(command=command, yield_time_ms=0, max_output_chars=1000)
        sid = _session_id(initial)
        live_session = manager._sessions[sid]
        await asyncio.wait_for(live_session._completion_task, timeout=15)
        assert live_session.finish_reason == "exit"
        assert live_session.finished_at is not None
        assert live_session._stdout.retained_chars == 50000
        assert live_session._stderr.retained_chars == 50000
        poll = await manager.write(
            session_id=sid,
            chars=None,
            close_stdin=False,
            terminate=False,
            yield_time_ms=0,
            max_output_chars=1000,
        )
        assert poll.output.startswith("OUT_HEAD")
        assert poll.output.endswith("ERR_TAIL")
        assert poll.truncated_chars > 390000
    finally:
        await manager.close_all()


async def test_exec_session_wait_for_truncation_and_max_output_tokens(tmp_path):
    # wait_for keeps aggregate output within budget.
    budget_manager = SimpleNamespace(
        write=AsyncMock(side_effect=[
            _SessionPoll(output="HEAD" + "a" * 5996, done=False, exit_code=None),
            _SessionPoll(output="b" * 6000, done=False, exit_code=None),
            _SessionPoll(output="c" * 5994 + "TARGET", done=False, exit_code=None),
        ])
    )
    budget_result = await ExecSessionTool(manager=budget_manager)._wait(
        session_id="session",
        input=None,
        close_stdin=False,
        wait_for="TARGET",
        until_exit=False,
        timeout_ms=1000,
    )
    assert budget_result.startswith("HEAD")
    assert "Wait target not observed" not in budget_result
    assert "(8,000 chars truncated from output)" in budget_result
    assert len(budget_result.partition("\n")[0]) == 10_000

    # wait_for searches full output before response truncation.
    output = "A" * 15000 + "TARGET" + "B" * 15000
    observed_limits: list[int] = []

    async def write(
        *,
        session_id: str,
        chars: str | None,
        close_stdin: bool,
        terminate: bool,
        yield_time_ms: int,
        max_output_chars: int,
        owner_session_key: str | None,
    ) -> _SessionPoll:
        del session_id, chars, close_stdin, terminate, yield_time_ms, owner_session_key
        observed_limits.append(max_output_chars)
        visible, truncated = _truncate_output(output, max_output_chars)
        return _SessionPoll(output=visible, done=True, exit_code=0, truncated_chars=truncated)

    search_manager = SimpleNamespace(write=AsyncMock(side_effect=write))
    search_result = await ExecSessionTool(manager=search_manager)._wait(
        session_id="session",
        input=None,
        close_stdin=False,
        wait_for="TARGET",
        until_exit=False,
        timeout_ms=1000,
    )
    assert observed_limits == [MAX_OUTPUT_CHARS]
    assert "Wait target not observed" not in search_result
    assert "(20,006 chars truncated from output)" in search_result
    assert len(search_result.partition("\n")[0]) == 10_000

    # One-shot exec accepts max_output_tokens alias as int and float.
    for i, limit in enumerate((1000, 1000.0)):
        case_dir = tmp_path / f"tokens_{i}"
        case_dir.mkdir()
        tool = ExecTool(working_dir=str(case_dir), timeout=5)
        result = await tool.execute(
            command=_python_command("print('A' * 2000)"),
            max_output_tokens=limit,
            yield_time_ms=10000,
        )
        assert "chars truncated" in result, f"limit={limit!r}"
        assert "Exit code: 0" in result, f"limit={limit!r}"


async def test_exec_shell_parameter_and_safety_guard(tmp_path):
    # Session mode reuses exec safety guard.
    manager = ExecSessionManager()
    guarded = ExecTool(
        working_dir=str(tmp_path),
        deny_patterns=[r"echo\s+blocked"],
        restrict_to_workspace=True,
        session_manager=manager,
    )
    blocked = await guarded.execute(command="echo blocked", yield_time_ms=0)
    assert "blocked by deny pattern" in blocked

    # Supported and unsupported shell parameters (POSIX only).
    if sys.platform != "win32":
        tool = ExecTool(working_dir=str(tmp_path), timeout=5)
        ok_result = await tool.execute(command="echo shell-ok", shell="sh", login=False)
        assert "shell-ok" in ok_result
        assert "Exit code: 0" in ok_result

        bad_result = await tool.execute(command="echo no", shell="python")
        assert "unsupported shell" in bad_result


async def test_exec_session_stdin_close_terminate_and_completed_output(tmp_path):
    # Continue interactive session with stdin.
    manager = ExecSessionManager()
    try:
        exec_tool = ExecTool(working_dir=str(tmp_path), timeout=30, session_manager=manager)
        stdin_tool = ExecSessionTool(manager=manager)
        command = _python_command(
            "import sys; print('ready', flush=True); "
            "line=sys.stdin.readline(); print('got:' + line.strip(), flush=True)"
        )
        initial = await exec_tool.execute(command=command, yield_time_ms=0)
        sid = _session_id(initial)
        if "ready" not in initial:
            initial += await stdin_tool.execute(session_id=sid, wait_for="ready", timeout_ms=10000)
        assert "ready" in initial, initial
        result = await stdin_tool.execute(session_id=sid, input="ping\n", timeout_ms=0)
        observed, final = await _poll_if_running(result, stdin_tool, timeout_ms=10000)
        assert "Process running" in initial
        assert "Elapsed:" in initial
        assert "got:ping" in observed
        assert "Exit code: 0" in final
        assert "Elapsed:" in observed
    finally:
        await manager.close_all()

    # Close stdin cleanly and observe EOF-driven exit.
    manager = ExecSessionManager()
    try:
        exec_tool = ExecTool(working_dir=str(tmp_path), timeout=30, session_manager=manager)
        stdin_tool = ExecSessionTool(manager=manager)
        command = _python_command(
            "import sys; print('ready', flush=True); "
            "data=sys.stdin.read(); print('got:' + data, flush=True)"
        )
        initial = await exec_tool.execute(command=command, yield_time_ms=0)
        sid = _session_id(initial)
        if "ready" not in initial:
            initial += await stdin_tool.execute(session_id=sid, wait_for="ready", timeout_ms=10000)
        assert "ready" in initial, initial
        # Check the acknowledgement separately from the child's EOF-driven exit.
        result = await stdin_tool.execute(session_id=sid, input="payload", close_stdin=True, timeout_ms=0)
        observed, final = await _poll_if_running(result, stdin_tool, timeout_ms=10000)
        assert "Stdin closed." in result
        assert "got:payload" in observed
        assert "Exit code: 0" in final
    finally:
        await manager.close_all()

    # Terminate a running session.
    manager = ExecSessionManager()
    try:
        exec_tool = ExecTool(working_dir=str(tmp_path), timeout=30, session_manager=manager)
        stdin_tool = ExecSessionTool(manager=manager)
        initial = await exec_tool.execute(command=_waiting_shell_command("ready"), yield_time_ms=100)
        sid = _session_id(initial)
        if "ready" not in initial:
            initial += await stdin_tool.execute(session_id=sid, wait_for="ready", timeout_ms=10000)
        terminated = await stdin_tool.execute(session_id=sid, terminate=True)
        assert "ready" in initial
        assert "Session terminated." in terminated
        assert "Exit code:" in terminated
    finally:
        await manager.close_all()

    # Preserve completed session output until polled.
    manager = ExecSessionManager()
    try:
        exec_tool = ExecTool(working_dir=str(tmp_path), timeout=5, session_manager=manager)
        stdin_tool = ExecSessionTool(manager=manager)
        command = _python_command(
            "import time; print('ready', flush=True); "
            "time.sleep(0.1); print('done', flush=True)"
        )
        initial = await exec_tool.execute(command=command, yield_time_ms=50)
        sid = _session_id(initial)
        session = manager._sessions[sid]
        await asyncio.wait_for(session._completion_task, timeout=2)
        assert session.finish_reason == "exit"
        assert session.finished_at is not None
        final = await stdin_tool.execute(session_id=sid, input="", timeout_ms=0)
        assert "ready" in initial + final
        assert "done" in final
        assert "Exit code: 0" in final
    finally:
        await manager.close_all()


async def test_exec_session_until_exit_lifecycle(tmp_path):
    # Silent process completes cleanly under until_exit.
    manager = ExecSessionManager()
    try:
        exec_tool = ExecTool(working_dir=str(tmp_path), timeout=5, session_manager=manager)
        session_tool = ExecSessionTool(manager=manager)
        initial = await exec_tool.execute(
            command=_python_command("import time; time.sleep(0.2); print('done', flush=True)"),
            yield_time_ms=0,
        )
        final = await session_tool.execute(session_id=_session_id(initial), until_exit=True, timeout_ms=2000)
        assert "Process running" in initial
        assert "done" in final
        assert "Exit code: 0" in final
        assert "Process running" not in final
    finally:
        await manager.close_all()

    # Multi-chunk output aggregation and non-zero exit code.
    manager = ExecSessionManager()
    try:
        exec_tool = ExecTool(working_dir=str(tmp_path), timeout=5, session_manager=manager)
        session_tool = ExecSessionTool(manager=manager)
        command = _python_command(
            "import sys,time; print('first', flush=True); time.sleep(0.1); "
            "print('second', flush=True); time.sleep(0.1); sys.exit(7)"
        )
        initial = await exec_tool.execute(command=command, yield_time_ms=0)
        final = await session_tool.execute(session_id=_session_id(initial), until_exit=True, timeout_ms=2000)
        output = initial + final
        assert "first" in output
        assert "second" in output
        assert "Exit code: 7" in final
    finally:
        await manager.close_all()

    # Short timeout keeps session active for a subsequent wait.
    manager = ExecSessionManager()
    try:
        exec_tool = ExecTool(working_dir=str(tmp_path), timeout=5, session_manager=manager)
        session_tool = ExecSessionTool(manager=manager)
        initial = await exec_tool.execute(
            command=_python_command("import time; time.sleep(0.3); print('done', flush=True)"),
            yield_time_ms=0,
        )
        sid = _session_id(initial)
        timed_wait = await session_tool.execute(session_id=sid, until_exit=True, timeout_ms=20)
        final = await session_tool.execute(session_id=sid, until_exit=True, timeout_ms=2000)
        assert "Process running" in initial
        assert "Process running" in timed_wait
        assert "Wait timed out after 0.02s; session remains active." in timed_wait
        assert "done" in final
        assert "Exit code: 0" in final
    finally:
        await manager.close_all()

    # Cancelling an until_exit wait preserves the running session.
    manager = ExecSessionManager()
    try:
        exec_tool = ExecTool(working_dir=str(tmp_path), timeout=5, session_manager=manager)
        session_tool = ExecSessionTool(manager=manager)
        list_tool = ListExecSessionsTool(manager=manager)
        initial = await exec_tool.execute(
            command=_python_command("import time; time.sleep(5)"),
            yield_time_ms=0,
        )
        sid = _session_id(initial)
        wait_task = asyncio.create_task(
            session_tool.execute(session_id=sid, until_exit=True, timeout_ms=2000)
        )
        await asyncio.sleep(0.05)
        wait_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await wait_task
        listing = await list_tool.execute()
        cleanup = await session_tool.execute(session_id=sid, terminate=True)
        assert "running" in listing
        assert "Session terminated." in cleanup
    finally:
        await manager.close_all()


async def test_exec_session_wait_for_and_validation_errors(tmp_path):
    # Parameter validation and missing session errors.
    conflict = await ExecSessionTool().execute(session_id="unused", wait_for="ready", until_exit=True)
    assert conflict == "Error: wait_for and until_exit are mutually exclusive."
    assert is_tool_error_result(conflict)

    terminate_conflict = await ExecSessionTool().execute(session_id="unused", input="quit\n", terminate=True)
    assert terminate_conflict == "Error: terminate must be used alone."
    assert is_tool_error_result(terminate_conflict)

    missing = await ExecSessionTool(manager=ExecSessionManager()).execute(
        session_id="missing\nExit code: 0", input="",
    )
    assert missing == "Error: exec session not found: 'missing\\nExit code: 0'"
    assert is_tool_error_result(missing)

    # wait_for observes delayed output, then reports timeout without killing session.
    manager = ExecSessionManager()
    try:
        exec_tool = ExecTool(working_dir=str(tmp_path), timeout=5, session_manager=manager)
        stdin_tool = ExecSessionTool(manager=manager)
        command = _waiting_shell_command("booting", delayed="ready")
        initial = await exec_tool.execute(command=command, yield_time_ms=0)
        sid = _session_id(initial)
        ready = await stdin_tool.execute(session_id=sid, input="\n", wait_for="ready", timeout_ms=10000)
        timed_out = await stdin_tool.execute(session_id=sid, wait_for="never-ready", timeout_ms=0)
        cleanup = await stdin_tool.execute(session_id=sid, terminate=True)

        assert "Process running" in initial
        assert "booting" in initial + ready
        assert "ready" in ready
        assert "Wait target not observed" not in ready
        assert "Process running" in timed_out
        assert "Wait target not observed: 'never-ready'" in timed_out
        assert "Session terminated." in cleanup
    finally:
        await manager.close_all()


async def test_list_exec_sessions_and_request_scoping(tmp_path):
    # Empty state.
    assert await ListExecSessionsTool(manager=ExecSessionManager()).execute() == "No active exec sessions."

    # Unbound running session listing.
    manager = ExecSessionManager()
    try:
        exec_tool = ExecTool(working_dir=str(tmp_path), timeout=5, session_manager=manager)
        list_tool = ListExecSessionsTool(manager=manager)
        stdin_tool = ExecSessionTool(manager=manager)
        initial = await exec_tool.execute(command=_waiting_shell_command("ready"), yield_time_ms=500)
        sid = _session_id(initial)
        listing = await list_tool.execute()
        cleanup = await stdin_tool.execute(session_id=sid, terminate=True)
        assert sid in listing
        assert "running" in listing
        assert "elapsed=" in listing
        assert "remaining=" in listing
        assert str(tmp_path) in listing
        assert "Session terminated." in cleanup
    finally:
        await manager.close_all()

    # Request session_key scoping isolates listing and writes.
    manager = ExecSessionManager()
    try:
        exec_tool = ExecTool(working_dir=str(tmp_path), timeout=5, session_manager=manager)
        list_tool = ListExecSessionsTool(manager=manager)
        stdin_tool = ExecSessionTool(manager=manager)
        command = _python_command("import time; print('ready', flush=True); time.sleep(5)")

        token_a = bind_request_context(RequestContext(channel="cli", chat_id="a", session_key="cli:a"))
        try:
            initial = await exec_tool.execute(command=command, yield_time_ms=100)
            sid = _session_id(initial)
            owner_listing = await list_tool.execute()
        finally:
            reset_request_context(token_a)

        unbound_listing = await list_tool.execute()

        token_b = bind_request_context(RequestContext(channel="cli", chat_id="b", session_key="cli:b"))
        try:
            other_listing = await list_tool.execute()
            other_write = await stdin_tool.execute(session_id=sid, timeout_ms=0)
        finally:
            reset_request_context(token_b)

        token_a = bind_request_context(RequestContext(channel="cli", chat_id="a", session_key="cli:a"))
        try:
            cleanup = await stdin_tool.execute(session_id=sid, terminate=True)
        finally:
            reset_request_context(token_a)

        assert sid in owner_listing
        assert unbound_listing == "No active exec sessions."
        assert other_listing == "No active exec sessions."
        assert other_write == f"Error: exec session not found: {sid!r}"
        assert "Session terminated." in cleanup
    finally:
        await manager.close_all()


async def test_exec_session_manager_shutdown_and_error_handling(tmp_path):
    # close_all terminates active sessions and rejects subsequent spawns.
    manager = ExecSessionManager()
    tool = ExecTool(working_dir=str(tmp_path), timeout=30, session_manager=manager)
    initial = await tool.execute(command=_waiting_shell_command("ready"), yield_time_ms=100)
    sid = _session_id(initial)
    process = manager._sessions[sid].process
    assert process.returncode is None

    closed = await manager.close_all()
    assert closed == 1
    assert process.returncode is not None
    assert manager._sessions == {}
    assert await manager.close_all() == 0

    after_shutdown = await tool.execute(command="echo should-not-run", yield_time_ms=0)
    assert after_shutdown == "Error executing command: exec session manager is closed"

    # Retains and aggregates multiple cleanup failures, then succeeds on retry.
    multi_manager = ExecSessionManager()
    first = SimpleNamespace(session_id="first", kill=AsyncMock(side_effect=OSError("first failed")))
    second = SimpleNamespace(session_id="second", kill=AsyncMock(side_effect=RuntimeError("second failed")))
    multi_manager._sessions = {first.session_id: first, second.session_id: second}

    with pytest.raises(ExceptionGroup) as exc_info:
        await multi_manager.close_all()
    assert len(exc_info.value.exceptions) == 2
    assert multi_manager._sessions == {first.session_id: first, second.session_id: second}
    first.kill.assert_awaited_once_with("shutdown")
    second.kill.assert_awaited_once_with("shutdown")

    first.kill.side_effect = None
    second.kill.side_effect = None
    assert await multi_manager.close_all() == 2
    assert multi_manager._sessions == {}

    # Preserves a single cleanup error directly without wrapping.
    single_manager = ExecSessionManager()
    session = SimpleNamespace(session_id="failed", kill=AsyncMock(side_effect=OSError("cleanup failed")))
    single_manager._sessions = {session.session_id: session}
    with pytest.raises(OSError, match="cleanup failed"):
        await single_manager.close_all()
    assert single_manager._sessions == {session.session_id: session}


async def test_exec_session_manager_shutdown_terminates_child_processes(tmp_path):
    marker = tmp_path / "orphaned-child.txt"
    child_code = (
        "import pathlib,time; time.sleep(2); "
        f"pathlib.Path({str(marker)!r}).write_text('alive')"
    )
    child_payload = base64.b64encode(child_code.encode()).decode()
    parent_code = (
        "import base64,subprocess,sys,time; "
        f"child=base64.b64decode('{child_payload}').decode(); "
        "subprocess.Popen([sys.executable, '-c', child]); "
        "print('ready', flush=True); time.sleep(4)"
    )
    manager = ExecSessionManager()
    tool = ExecTool(working_dir=str(tmp_path), timeout=30, session_manager=manager)
    stdin_tool = ExecSessionTool(manager=manager)
    initial = await tool.execute(command=_python_command(parent_code), yield_time_ms=500)
    observed = current = initial
    deadline = time.monotonic() + 5
    while "ready" not in observed and "session_id:" in current:
        assert time.monotonic() < deadline, observed
        await asyncio.sleep(0.05)
        current = await stdin_tool.execute(session_id=_session_id(initial), input="", timeout_ms=0)
        observed += f"\n{current}"
    assert "ready" in observed
    assert "Process running" in current

    await manager.close_all()
    await asyncio.sleep(2.3)

    assert not marker.exists()


async def test_agent_loop_shutdown_cleanup_and_error_propagation(tmp_path, monkeypatch):
    # Happy path closes exec sessions and is safe to call twice.
    ws_ok = tmp_path / "ok"
    ws_ok.mkdir()
    loop_ok = _make_shutdown_loop(ws_ok)
    with monkeypatch.context() as mp:
        manager = loop_ok._exec_session_manager
        close_subagents = AsyncMock(wraps=loop_ok.subagents.close)
        mp.setattr(loop_ok.subagents, "close", close_subagents)
        tool = ExecTool(working_dir=str(ws_ok), timeout=30, session_manager=manager)
        initial = await tool.execute(command=_waiting_shell_command("ready"), yield_time_ms=100)
        sid = _session_id(initial)
        process = manager._sessions[sid].process

        await loop_ok.aclose()
        await loop_ok.aclose()

        assert process.returncode is not None
        assert manager._sessions == {}
        assert close_subagents.await_count == 2

    # Attempts all cleanup and aggregates multiple errors into BaseExceptionGroup.
    ws_multi = tmp_path / "multi"
    ws_multi.mkdir()
    loop_multi = _make_shutdown_loop(ws_multi)
    with monkeypatch.context() as mp:
        close_subagents = AsyncMock(side_effect=RuntimeError("subagent cleanup failed"))
        close_exec_sessions = AsyncMock(side_effect=OSError("exec cleanup failed"))
        mp.setattr(loop_multi.subagents, "close", close_subagents)
        mp.setattr(loop_multi._exec_session_manager, "close_all", close_exec_sessions)

        with pytest.raises(BaseExceptionGroup) as exc_info:
            await loop_multi.aclose()

        assert len(exc_info.value.exceptions) == 2
        close_subagents.assert_awaited_once()
        close_exec_sessions.assert_awaited_once()

    # Single cleanup error is preserved directly while remaining cleanups still run.
    ws_single = tmp_path / "single"
    ws_single.mkdir()
    loop_single = _make_shutdown_loop(ws_single)
    with monkeypatch.context() as mp:
        close_subagents = AsyncMock(side_effect=RuntimeError("subagent cleanup failed"))
        close_exec_sessions = AsyncMock(wraps=loop_single._exec_session_manager.close_all)
        mp.setattr(loop_single.subagents, "close", close_subagents)
        mp.setattr(loop_single._exec_session_manager, "close_all", close_exec_sessions)

        with pytest.raises(RuntimeError, match="subagent cleanup failed"):
            await loop_single.aclose()

        close_exec_sessions.assert_awaited_once()


async def test_terminate_by_owner_scoping_and_failures(tmp_path):
    # No matching sessions returns zero.
    empty_manager = ExecSessionManager()
    assert await empty_manager.terminate_by_owner("nonexistent") == 0
    assert empty_manager._sessions == {}

    # Kills only sessions matching owner key, leaving other owners and unbound sessions intact.
    manager = ExecSessionManager()
    try:
        tool = ExecTool(working_dir=str(tmp_path), timeout=30, session_manager=manager)

        token_a = bind_request_context(RequestContext(channel="cli", chat_id="a", session_key="cli:a"))
        try:
            initial_a = await tool.execute(command=_waiting_shell_command("a_ready"), yield_time_ms=100)
        finally:
            reset_request_context(token_a)
        sid_a = _session_id(initial_a)

        token_b = bind_request_context(RequestContext(channel="cli", chat_id="b", session_key="cli:b"))
        try:
            initial_b = await tool.execute(command=_waiting_shell_command("b_ready"), yield_time_ms=100)
        finally:
            reset_request_context(token_b)
        sid_b = _session_id(initial_b)

        initial_unbound = await tool.execute(command=_waiting_shell_command("ready"), yield_time_ms=100)
        sid_unbound = _session_id(initial_unbound)

        proc_a = manager._sessions[sid_a].process
        proc_b = manager._sessions[sid_b].process
        proc_unbound = manager._sessions[sid_unbound].process
        assert proc_a.returncode is None
        assert proc_b.returncode is None
        assert proc_unbound.returncode is None

        assert await manager.terminate_by_owner("cli:a") == 1
        assert proc_a.returncode is not None
        assert proc_b.returncode is None
        assert proc_unbound.returncode is None
        assert sid_a not in manager._sessions
        assert sid_b in manager._sessions
        assert sid_unbound in manager._sessions

        assert await manager.terminate_by_owner("cli:a") == 0
        assert proc_unbound.returncode is None
        assert sid_unbound in manager._sessions
    finally:
        await manager.close_all()

    # Failed termination retains session and can be retried.
    fail_manager = ExecSessionManager()
    session = SimpleNamespace(
        session_id="failed",
        owner_session_key="cli:a",
        kill=AsyncMock(side_effect=OSError("termination failed")),
    )
    fail_manager._sessions[session.session_id] = session

    with pytest.raises(OSError, match="termination failed"):
        await fail_manager.terminate_by_owner("cli:a")
    assert fail_manager._sessions == {session.session_id: session}
    session.kill.assert_awaited_once_with("owner_closed")

    session.kill.side_effect = None
    assert await fail_manager.terminate_by_owner("cli:a") == 1
    assert fail_manager._sessions == {}


async def test_result_retention_only_cleans_completed_sessions(tmp_path, monkeypatch):
    now = time.monotonic()
    monkeypatch.setattr(
        "nanobot.agent.tools.exec_session.time",
        SimpleNamespace(monotonic=lambda: now),
    )
    manager = ExecSessionManager(result_retention=10)
    tool = ExecTool(working_dir=str(tmp_path), max_runtime=0, session_manager=manager)
    command = _python_command(
        "import sys; print('ready', flush=True); "
        "sys.stdin.read(); print('done', flush=True)"
    )

    try:
        initial = await tool.execute(command=command, yield_time_ms=0)
        sid = _session_id(initial)
        session = manager._sessions[sid]

        now += 100
        listing = await manager.list()
        assert [info.session_id for info in listing] == [sid]
        assert session.process.returncode is None
        assert session.finished_at is None

        assert await session.close_stdin() is None
        await asyncio.wait_for(session._completion_task, timeout=10)
        assert session.finish_reason == "exit"
        assert session.finished_at == now
        assert session._stdout.has_output

        now += 9
        listing = await manager.list()
        assert [info.session_id for info in listing] == [sid]
        assert listing[0].finish_reason == "exit"
        assert listing[0].returncode == 0

        now += 2
        assert await manager.list() == []
        assert manager._sessions == {}
    finally:
        await manager.close_all()


async def test_exec_session_kill_concurrency_retry_and_deadline_race(monkeypatch):
    # Shared kill survives a cancelled first caller and completes for a second caller.
    with monkeypatch.context() as mp:
        process, exited = _session_process()
        session = _ExecSession(
            session_id="shared-kill", process_tree=processes.ProcessTree(process), command="test", cwd=".",
            timeout=None,
        )
        kill_started = asyncio.Event()
        release_kill = asyncio.Event()
        second_started = asyncio.Event()

        async def kill_process_tree(target):
            assert target is process
            kill_started.set()
            await release_kill.wait()
            process.returncode = -9
            exited.set()

        kill_tree = AsyncMock(side_effect=kill_process_tree)
        mp.setattr(processes.ProcessTree, "terminate", lambda tree: kill_tree(tree.process))

        async def second_caller():
            second_started.set()
            await session.kill()

        first = asyncio.create_task(session.kill())
        second = None
        try:
            await asyncio.wait_for(kill_started.wait(), timeout=2)
            second = asyncio.create_task(second_caller())
            await asyncio.wait_for(second_started.wait(), timeout=2)
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first
            assert process.returncode is None
            assert not second.done()
            kill_tree.assert_awaited_once_with(process)
            release_kill.set()
            await asyncio.wait_for(second, timeout=2)
            assert process.returncode == -9
            assert session.finish_reason == "cancelled"
            assert session.finished_at is not None
            kill_tree.assert_awaited_once_with(process)
        finally:
            release_kill.set()
            await asyncio.gather(first, *([second] if second is not None else []), return_exceptions=True)
            await _cancel_session_tasks(session)

    # Failed kill can be retried; log_content controls exception logging without leaking error text.
    for log_content in (True, False):
        with monkeypatch.context() as mp:
            process, exited = _session_process()
            session = _ExecSession(
                session_id="retry-kill", process_tree=processes.ProcessTree(process), command="test", cwd=".",
                timeout=None,
            )
            attempts = 0

            async def kill_process_tree_retry(target):
                nonlocal attempts
                assert target is process
                attempts += 1
                if attempts == 1:
                    raise OSError("temporary process-tree cleanup failure")
                process.returncode = -9
                exited.set()

            mp.setattr(
                processes.ProcessTree, "terminate", lambda tree: kill_process_tree_retry(tree.process),
            )
            records = []
            sink = logger.add(lambda message: records.append(message.record), format="{message}")
            token = bind_request_context(RequestContext(
                channel="websocket", chat_id="test", log_content=log_content,
            ))
            try:
                with pytest.raises(OSError, match="temporary process-tree cleanup failure"):
                    await session.kill()
                assert process.returncode is None
                assert session.finished_at is None
                await session.kill()
                assert process.returncode == -9
                assert session.finish_reason == "cancelled"
                assert session.finished_at is not None
                assert session.cleanup_error is None
                assert attempts == 2
                assert len(records) == 1
                assert (records[0]["exception"] is not None) is log_content
                assert "temporary process-tree cleanup failure" not in records[0]["message"]
            finally:
                reset_request_context(token)
                logger.remove(sink)
                await _cancel_session_tasks(session)

    # Deadline expiring during an explicit kill is recorded as cancelled, not timed out.
    with monkeypatch.context() as mp:
        process, exited = _session_process()
        session = _ExecSession(
            session_id="explicit-kill", process_tree=processes.ProcessTree(process), command="test", cwd=".",
            timeout=None,
        )
        kill_started = asyncio.Event()
        release_kill = asyncio.Event()
        watcher_joined = asyncio.Event()

        async def kill_process_tree_deadline(target):
            assert target is process
            kill_started.set()
            await release_kill.wait()
            process.returncode = -9
            exited.set()

        kill_tree = AsyncMock(side_effect=kill_process_tree_deadline)
        mp.setattr(processes.ProcessTree, "terminate", lambda tree: kill_tree(tree.process))
        explicit_kill = asyncio.create_task(session.kill())
        watcher = None
        try:
            await asyncio.wait_for(kill_started.wait(), timeout=2)
            original_kill = session.kill

            async def join_existing_kill(reason="cancelled"):
                assert reason == "max_runtime"
                watcher_joined.set()
                await original_kill(reason)

            mp.setattr(session, "kill", join_existing_kill)
            session.deadline = time.monotonic() - 1
            watcher = asyncio.create_task(session._watch_timeout())
            await asyncio.wait_for(watcher_joined.wait(), timeout=2)
            assert session.finish_reason is None
            assert session.stopping
            assert not watcher.done()
            kill_tree.assert_awaited_once_with(process)
            release_kill.set()
            await asyncio.wait_for(asyncio.gather(explicit_kill, watcher), timeout=2)
            assert process.returncode == -9
            assert session.finish_reason == "cancelled"
            poll = await session.poll(0, 1000)
            assert poll.terminated
            assert not poll.timed_out
            kill_tree.assert_awaited_once_with(process)
        finally:
            release_kill.set()
            await asyncio.gather(
                explicit_kill, *([watcher] if watcher is not None else []), return_exceptions=True,
            )
            await _cancel_session_tasks(session)
