from __future__ import annotations

import asyncio
import re
import shutil
import sys
import time
from pathlib import Path

import pytest

from nanobot.agent.tools.context import (
    RequestContext,
    bind_request_context,
    request_context,
    reset_request_context,
)
from nanobot.agent.tools.exec_session import (
    ExecSessionManager,
    ExecSessionTool,
    ListExecSessionsTool,
)
from nanobot.agent.tools.registry import is_tool_error_result
from nanobot.agent.tools.rg import RgTool
from nanobot.agent.tools.shell import ExecTool
from nanobot.agent.tools.shell_output import ShellOutputFilter
from nanobot.execution import processes


async def _start_gated(tool: ExecTool, gate: Path) -> str:
    code = (
        "import time; from pathlib import Path; "
        f"gate=Path({str(gate)!r})\n"
        "while not gate.exists(): time.sleep(0.01)\n"
        "print('retained result')"
    )
    result = await tool.execute(command=[sys.executable, "-u", "-c", code], yield_time_ms=0)
    match = re.search(r"session_id:\s*([0-9a-f]+)", result)
    assert match, result
    return match.group(1)


async def _wait_finished(manager: ExecSessionManager, owner: str | None, session_id: str) -> None:
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        sessions = await manager.list(owner_session_key=owner)
        if any(info.session_id == session_id and info.finish_reason == "exit" for info in sessions):
            return
        await asyncio.sleep(0.01)
    raise AssertionError(f"session {session_id} did not finish")


@pytest.mark.parametrize("tool_name", [
    "exec",
    pytest.param("rg", marks=pytest.mark.skipif(shutil.which("rg") is None, reason="ripgrep not installed")),
])
async def test_finished_results_do_not_block_other_owner_tools(tmp_path, tool_name):
    manager = ExecSessionManager(max_sessions=2)
    tool = ExecTool(working_dir=str(tmp_path), session_manager=manager)
    session_tool = ExecSessionTool(manager=manager)
    owner_a = RequestContext(channel="cli", chat_id="a", session_key="cli:a")
    owner_b = RequestContext(channel="cli", chat_id="b", session_key="cli:b")
    try:
        with request_context(owner_a):
            oldest = await _start_gated(tool, tmp_path / "first")
            newest = await _start_gated(tool, tmp_path / "second")
        for gate, sid in [("first", oldest), ("second", newest)]:
            (tmp_path / gate).touch()
            await _wait_finished(manager, owner_a.session_key, sid)

        with request_context(owner_b):
            assert await ListExecSessionsTool(manager=manager).execute() == "No active exec sessions."
            assert is_tool_error_result(await session_tool.execute(session_id=newest, timeout_ms=0))
            if tool_name == "rg":
                result = await RgTool(working_dir=str(tmp_path), session_manager=manager).execute(
                    args=["--version"],
                )
                assert "ripgrep" in result
            else:
                result = await tool.execute(command=[sys.executable, "-c", "print('other owner')"])
                assert "other owner" in result
            assert not is_tool_error_result(result), result
            assert "Exit code: 0" in result

        with request_context(owner_a):
            remaining = await manager.list(owner_session_key=owner_a.session_key)
            assert {info.session_id for info in remaining} == {oldest, newest}
            result = await session_tool.execute(session_id=newest, timeout_ms=0)
            assert "retained result" in result
            assert "Exit code: 0" in result
    finally:
        await manager.close_all()


async def test_capacity_preserves_running_work_and_bounds_completed_results(tmp_path):
    manager = ExecSessionManager(max_sessions=2)
    tool = ExecTool(working_dir=str(tmp_path), session_manager=manager)
    try:
        running = await _start_gated(tool, tmp_path / "running")
        latest = await _start_gated(tool, tmp_path / "finished-0")
        quick = await tool.execute(command=[sys.executable, "-c", "print('hello')"])
        assert "hello" in quick and "Exit code: 0" in quick
        completed = []
        for index in range(4):
            (tmp_path / f"finished-{index}").touch()
            await _wait_finished(manager, None, latest)
            completed.append(latest)
            latest = await _start_gated(tool, tmp_path / f"finished-{index + 1}")
            sessions = await manager.list()
            assert {s.session_id for s in sessions if not s.finish_reason} == {running, latest}
            assert {s.session_id for s in sessions if s.finish_reason} == set(completed[-2:])
    finally:
        await manager.close_all()


async def test_concurrent_promotions_wait_for_tree_cleanup_and_retain_owner_results(tmp_path, monkeypatch):
    manager = ExecSessionManager(max_sessions=2)
    tool = ExecTool(working_dir=str(tmp_path), session_manager=manager)
    session_tool = ExecSessionTool(manager=manager)
    owner = RequestContext(channel="cli", chat_id="a", session_key="cli:a")
    entered, release = asyncio.Event(), asyncio.Event()
    promotions = []
    try:
        first = await _start_gated(tool, tmp_path / "first")
        with request_context(owner):
            second = await _start_gated(tool, tmp_path / "second")
        victim = manager._sessions[first]
        kill = victim._kill

        async def slow_cleanup():
            entered.set()
            await release.wait()
            await kill()

        monkeypatch.setattr(victim, "_kill", slow_cleanup)
        promotions.append(asyncio.create_task(_start_gated(tool, tmp_path / "third")))
        await asyncio.wait_for(entered.wait(), 5)
        promotions.append(asyncio.create_task(_start_gated(tool, tmp_path / "fourth")))
        quick = await tool.execute(command=[sys.executable, "-c", "print('not a promotion')"])
        assert "Exit code: 0" in quick
        assert not any(task.done() for task in promotions)
        assert [s.session_id for s in await manager.list()] == [first]
        assert (await manager.list(owner_session_key=owner.session_key))[0].session_id == second
        with request_context(owner):
            denied = await session_tool.execute(session_id=first, input="intruder", timeout_ms=0)
            assert denied == f"Error: exec session not found: {first!r}"

        release.set()
        third, fourth = await asyncio.wait_for(asyncio.gather(*promotions), 5)
        assert victim.process.returncode is not None
        assert {s.session_id for s in await manager.list() if not s.finish_reason} == {third, fourth}
        first_result = await session_tool.execute(session_id=first, timeout_ms=0)
        with request_context(owner):
            second_result = await session_tool.execute(session_id=second, timeout_ms=0)
        for result in (first_result, second_result):
            assert not is_tool_error_result(result)
            assert "Session terminated. Reason: preempted_capacity." in result
    finally:
        release.set()
        await asyncio.gather(*promotions, return_exceptions=True)
        await manager.close_all()


async def test_failed_eviction_keeps_victim_and_reaps_unpromoted_candidate(tmp_path, monkeypatch):
    manager = ExecSessionManager(max_sessions=1, max_foreground=1)
    tool = ExecTool(working_dir=str(tmp_path), session_manager=manager)
    try:
        sid = await _start_gated(tool, tmp_path / "old")
        victim = manager._sessions[sid]
        kill = victim._kill

        async def fail():
            raise OSError("tree cleanup not confirmed")

        spawn = processes.spawn_process_tree
        children = []

        async def capture(*args, **kwargs):
            tree = await spawn(*args, **kwargs)
            children.append(tree.process)
            return tree

        monkeypatch.setattr(victim, "_kill", fail)
        monkeypatch.setattr(processes, "spawn_process_tree", capture)
        result = await tool.execute(command=[sys.executable, "-c", "input()"], yield_time_ms=0)
        assert is_tool_error_result(result) and "tree cleanup not confirmed" in result
        child, = children
        assert child.returncode is not None
        info, = await manager.list()
        assert info.session_id == sid and info.stopping and info.cleanup_error

        monkeypatch.setattr(victim, "_kill", kill)
        new = await _start_gated(tool, tmp_path / "new")
        assert {s.session_id: s.finish_reason for s in await manager.list()} == {
            sid: "preempted_capacity", new: None,
        }
    finally:
        monkeypatch.undo()
        await manager.close_all()


@pytest.mark.parametrize("fail_cleanup", [False, True])
async def test_full_promotion_joins_owner_cleanup_before_preempting(tmp_path, monkeypatch, fail_cleanup):
    manager = ExecSessionManager(max_sessions=2)
    tool = ExecTool(working_dir=str(tmp_path), session_manager=manager)
    owner = RequestContext(channel="cli", chat_id="retiring", session_key="cli:retiring")
    cleaning, promoting, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    tasks = []
    try:
        oldest = await _start_gated(tool, tmp_path / "oldest")
        with request_context(owner):
            newer = await _start_gated(tool, tmp_path / "newer")
        retiring = manager._sessions[newer]
        kill = retiring._kill

        async def gated_cleanup():
            cleaning.set()
            await release.wait()
            if fail_cleanup:
                raise OSError("retirement unconfirmed")
            await kill()

        monkeypatch.setattr(retiring, "_kill", gated_cleanup)
        stopping = asyncio.create_task(manager.terminate_by_owner(owner.session_key))
        tasks.append(stopping)
        await asyncio.wait_for(cleaning.wait(), 5)
        promote = manager._promote

        async def observe_promotion(session):
            promoting.set()
            return await promote(session)

        monkeypatch.setattr(manager, "_promote", observe_promotion)
        candidate = asyncio.create_task(tool.execute(command=[sys.executable, "-c", "input()"], yield_time_ms=0))
        tasks.append(candidate)
        await asyncio.wait_for(promoting.wait(), 5)
        release.set()
        result = await asyncio.wait_for(candidate, 5)
        if fail_cleanup:
            with pytest.raises(OSError, match="retirement unconfirmed"):
                await stopping
            assert is_tool_error_result(result)
            assert [s.session_id for s in await manager.list()] == [oldest]
            failed, = await manager.list(owner_session_key=owner.session_key)
            assert failed.session_id == newer and failed.cleanup_error
            monkeypatch.setattr(retiring, "_kill", kill)
            assert await manager.terminate_by_owner(owner.session_key) == 1
        else:
            assert await stopping == 1
            assert "Process running. session_id:" in result
        info = next(s for s in await manager.list() if s.session_id == oldest)
        assert info.returncode is None and not info.stopping
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)
        monkeypatch.undo()
        await manager.close_all()


def _extract_session_id(result: str) -> str:
    match = re.search(r"session_id:\s*([0-9a-f]+)", result)
    assert match, result
    return match.group(1)


async def test_exec_session_timeout_and_deadline_contracts(tmp_path):
    async def _hard_timeout() -> None:
        case_dir = tmp_path / "hard_timeout"
        case_dir.mkdir()
        ready = case_dir / "child-started.txt"
        late_write = case_dir / "child-survived-timeout.txt"
        child_code = (
            "import pathlib,time; "
            f"pathlib.Path({str(ready)!r}).write_text('started'); "
            "time.sleep(3); "
            f"pathlib.Path({str(late_write)!r}).write_text('survived timeout')"
        )
        parent_code = (
            "import subprocess,sys; "
            f"child=subprocess.Popen([sys.executable, '-u', '-c', {child_code!r}]); "
            "print('parent started', flush=True); child.wait()"
        )
        manager = ExecSessionManager()
        tool = ExecTool(working_dir=str(case_dir), timeout=1, session_manager=manager)
        session_tool = ExecSessionTool(manager=manager)
        try:
            initial = await tool.execute(
                command=[sys.executable, "-u", "-c", parent_code], yield_time_ms=0,
            )
            sid = _extract_session_id(initial)
            session = manager._sessions[sid]
            await asyncio.wait_for(session.process.wait(), timeout=6)
            await asyncio.wait_for(
                asyncio.gather(session._stdout_task, session._stderr_task), timeout=2,
            )
            assert ready.exists(), "the descendant must have started before the timeout"
            assert not late_write.exists(), "the descendant wrote after the hard timeout"
            assert session.process.returncode != 0
            final = await session_tool.execute(session_id=sid, until_exit=True, timeout_ms=2000)
            assert is_tool_error_result(final)
            assert "Command timed out; session was terminated." in final
            assert "parent started" in initial + final
            assert "Process running" not in final
            assert sid not in manager._sessions
        finally:
            await manager.close_all()

    async def _completed_before_deadline() -> None:
        case_dir = tmp_path / "before_deadline"
        case_dir.mkdir()
        manager = ExecSessionManager()
        tool = ExecTool(working_dir=str(case_dir), timeout=1, session_manager=manager)
        session_tool = ExecSessionTool(manager=manager)
        try:
            initial = await tool.execute(
                command=[
                    sys.executable, "-u", "-c",
                    "import time; time.sleep(0.1); print('completed normally')",
                ],
                yield_time_ms=0,
            )
            sid = _extract_session_id(initial)
            await asyncio.wait_for(manager._sessions[sid].process.wait(), timeout=3)
            await asyncio.sleep(1.1)
            final = await session_tool.execute(session_id=sid, timeout_ms=0)
            assert not is_tool_error_result(final)
            assert "completed normally" in initial + final
            assert "Exit code: 0" in final
            assert "timed out" not in final
            assert sid not in manager._sessions
        finally:
            await manager.close_all()

    async def _zero_config_timeout() -> None:
        case_dir = tmp_path / "zero_timeout"
        case_dir.mkdir()
        manager = ExecSessionManager()
        tool = ExecTool(working_dir=str(case_dir), timeout=0, session_manager=manager)
        session_tool = ExecSessionTool(manager=manager)
        try:
            initial = await tool.execute(
                command=[
                    sys.executable, "-u", "-c",
                    "import time; time.sleep(1.2); print('completed without deadline')",
                ],
                yield_time_ms=0,
            )
            sid = _extract_session_id(initial)
            await asyncio.wait_for(manager._sessions[sid].process.wait(), timeout=5)
            final = await session_tool.execute(session_id=sid, until_exit=True, timeout_ms=2000)
            assert not is_tool_error_result(final)
            assert "completed without deadline" in initial + final
            assert "Exit code: 0" in final
            assert "timed out" not in final
            assert sid not in manager._sessions
        finally:
            await manager.close_all()

    await asyncio.gather(_hard_timeout(), _completed_before_deadline(), _zero_config_timeout())


async def test_owner_cancellation_during_startup_preserves_other_execution(tmp_path, monkeypatch):
    manager = ExecSessionManager(max_sessions=2)
    tool = ExecTool(working_dir=str(tmp_path), session_manager=manager)
    blocked_command = [sys.executable, "-u", "-c", "print('blocked launch')"]
    entered = asyncio.Event()
    release = asyncio.Event()
    spawn = processes.spawn_process_tree

    async def gated_spawn(command, cwd, env, shell_program, login, *, stdin):
        if command == blocked_command:
            entered.set()
            await release.wait()
        return await spawn(command, cwd, env, shell_program, login, stdin=stdin)

    monkeypatch.setattr(processes, "spawn_process_tree", gated_spawn)
    token = bind_request_context(RequestContext(channel="cli", chat_id="a", session_key="cli:a"))
    try:
        blocked = asyncio.create_task(tool.execute(command=blocked_command, yield_time_ms=0))
    finally:
        reset_request_context(token)
    try:
        await asyncio.wait_for(entered.wait(), timeout=5)
        token = bind_request_context(RequestContext(channel="cli", chat_id="b", session_key="cli:b"))
        try:
            other = await asyncio.wait_for(
                tool.execute(command=[sys.executable, "-u", "-c", "print('other completed')"]),
                timeout=10,
            )
        finally:
            reset_request_context(token)
        assert "other completed" in other
        assert "Exit code: 0" in other
        assert await asyncio.wait_for(manager.terminate_by_owner("cli:a"), timeout=5) == 1
        with pytest.raises(asyncio.CancelledError):
            await blocked
        continued = await tool.execute(command=[sys.executable, "-u", "-c", "print('slot released')"])
        assert "slot released" in continued
        assert "Exit code: 0" in continued
    finally:
        release.set()
        await asyncio.gather(blocked, return_exceptions=True)
        await manager.close_all()


@pytest.mark.parametrize("stop", ["caller", "owner", "shutdown"])
async def test_foreground_admission_counts_spawn_and_cancels_queued_work(tmp_path, monkeypatch, stop):
    manager = ExecSessionManager(max_foreground=1, max_sessions=1)
    tool = ExecTool(working_dir=str(tmp_path), session_manager=manager)
    entered, release = asyncio.Event(), asyncio.Event()
    started = []
    spawn = processes.spawn_process_tree

    async def gated_spawn(command, *args, **kwargs):
        started.append(command[-1])
        entered.set()
        await release.wait()
        return await spawn(command, *args, **kwargs)

    monkeypatch.setattr(processes, "spawn_process_tree", gated_spawn)
    first = asyncio.create_task(tool.execute(command=[sys.executable, "-c", "print(1)"]))
    queued = None
    try:
        await asyncio.wait_for(entered.wait(), 5)
        token = bind_request_context(RequestContext(channel="cli", chat_id="q", session_key="cli:q"))
        try:
            queued = asyncio.create_task(tool.execute(command=[sys.executable, "-c", "print(2)"]))
        finally:
            reset_request_context(token)
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert await manager.list() == []
        assert started == ["print(1)"] and manager.has_pending_work
        if stop == "caller":
            queued.cancel()
        elif stop == "owner":
            assert await manager.terminate_by_owner("cli:q") == 1
        else:
            assert await manager.close_all() == 2
        with pytest.raises(asyncio.CancelledError):
            await queued
        release.set()
        if stop == "shutdown":
            with pytest.raises(asyncio.CancelledError):
                await first
        else:
            assert "Exit code: 0" in await asyncio.wait_for(first, 5)
        assert started == ["print(1)"] and not manager.has_pending_work
    finally:
        release.set()
        await manager.close_all()
        await asyncio.gather(first, *([queued] if queued else []), return_exceptions=True)


async def test_close_owns_late_spawn_even_if_close_waiter_is_cancelled(tmp_path, monkeypatch):
    manager = ExecSessionManager(max_foreground=1)
    tool = ExecTool(working_dir=str(tmp_path), session_manager=manager)
    spawned, interrupted, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    spawn = processes.spawn_process_tree
    trees = []

    async def late_handoff(*args, **kwargs):
        tree = await spawn(*args, **kwargs)
        trees.append(tree)
        spawned.set()
        try:
            await release.wait()
        except asyncio.CancelledError:
            interrupted.set()
            await release.wait()
        return tree

    monkeypatch.setattr(processes, "spawn_process_tree", late_handoff)
    call = asyncio.create_task(tool.execute(command=[sys.executable, "-c", "input()"], yield_time_ms=0))
    try:
        await asyncio.wait_for(spawned.wait(), 5)
        closing = asyncio.create_task(manager.close_all())
        await asyncio.wait_for(interrupted.wait(), 5)
        closing.cancel()
        with pytest.raises(asyncio.CancelledError):
            await closing
        assert manager.has_pending_work and not await manager.list()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(call, 5)
        assert trees[0].process.returncode is not None
        assert not manager.has_pending_work and not await manager.list()
    finally:
        release.set()
        await manager.close_all()
        await asyncio.gather(call, return_exceptions=True)
        for tree in trees:
            if tree.process.returncode is None:
                await tree.terminate()


@pytest.mark.parametrize("chunk_size", [1, 4096])
def test_filter_preserves_text_and_layout_across_terminal_sequences(chunk_size):
    source = (
        "\x1b]0;Weather report\x07"
        "北京\t\x1b[1;38;5;190m+21\x1b[0m °C\r\n"
        "│  Morning  │  Noon  │\n"
        "\x1b[?25l\x1b[2K"
        "\x1b]8;;https://example.com\x1b\\forecast\x1b]8;;\x1b\\\n"
        "\x1b(B\x1b_Gimage payload\x1b\\"
        "  🙂\n\n"
        r"literal \x1b[31m and \u001b[0m"
    )
    expected = (
        "北京\t+21 °C\r\n"
        "│  Morning  │  Noon  │\n"
        "forecast\n"
        "  🙂\n\n"
        r"literal \x1b[31m and \u001b[0m"
    )
    output_filter = ShellOutputFilter()

    result = "".join(
        output_filter.feed(source[start:start + chunk_size])
        for start in range(0, len(source), chunk_size)
    )

    assert result == expected


@pytest.mark.parametrize("yield_time_ms", [None, 1000])
async def test_exec_filters_before_output_limits_and_preserves_status(tmp_path, yield_time_ms):
    manager = ExecSessionManager()
    tool = ExecTool(working_dir=str(tmp_path), timeout=10, session_manager=manager)
    session_tool = ExecSessionTool(manager=manager)
    visible = "北京\t+21 °C\n│  Morning  │  Noon  │\n"
    stderr = "\x1b[31mwarning: haze\x1b[0m\n"
    command = [
        sys.executable, "-X", "utf8", "-c",
        "import sys; "
        f"sys.stdout.write('\\x1b[38;5;190m' * 5000 + {visible!r} + '\\x1b[0m'); "
        f"sys.stderr.write({stderr!r}); sys.exit(7)",
    ]
    try:
        result = await tool.execute(
            command=command, yield_time_ms=yield_time_ms, max_output_chars=1000,
        )
        session = re.search(r"session_id: ([0-9a-f]+)", result)
        if session:
            result += await session_tool.execute(session_id=session.group(1), until_exit=True)

        assert visible in result.replace("\r\n", "\n")
        assert "STDERR:\nwarning: haze" in result
        assert "Exit code: 7" in result
        assert "\x1b" not in result
        assert "truncated" not in result
    finally:
        await manager.close_all()


async def test_exec_session_filters_split_sequences_and_waits_for_visible_text(tmp_path):
    manager = ExecSessionManager()
    tool = ExecTool(working_dir=str(tmp_path), timeout=10, session_manager=manager)
    session_tool = ExecSessionTool(manager=manager)
    command = [
        sys.executable, "-u", "-c",
        "import sys; "
        "sys.stdout.write('before\\x1b[38;5;'); sys.stdout.flush(); "
        "sys.stderr.write('\\x1b[31mwarning\\x1b[0m\\n'); sys.stderr.flush(); "
        "sys.stdin.readline(); "
        "sys.stdout.write('190mr\\x1b[1meady\\x1b[0m\\n'); sys.stdout.flush(); "
        "sys.stdin.readline()",
    ]
    try:
        initial = await tool.execute(command=command, yield_time_ms=50)
        session = re.search(r"session_id: ([0-9a-f]+)", initial)
        assert session, initial
        session_id = session.group(1)
        if "before" not in initial:
            initial += await session_tool.execute(session_id=session_id, wait_for="before")
        ready = await session_tool.execute(session_id=session_id, input="\n", wait_for="ready")
        final = await session_tool.execute(session_id=session_id, input="\n", until_exit=True)

        assert "ready" in ready
        assert "Wait target not observed" not in ready
        assert "Process running." in ready
        assert "Exit code: 0" in final
        combined = initial + ready + final
        assert "before" in combined
        assert "STDERR:\nwarning" in combined
        assert "\x1b" not in combined
        assert "38;5;" not in combined
        assert "190m" not in combined
    finally:
        await manager.close_all()
