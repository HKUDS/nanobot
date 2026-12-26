from __future__ import annotations

import asyncio
import codecs
import shlex
import sys
import time
import uuid
from collections import deque
from contextlib import suppress
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal, cast

from loguru import logger

from nanobot.agent.tools.base import Tool, ToolResult, tool_parameters
from nanobot.agent.tools.context import (
    ToolContext,
    current_request_session_key,
    tool_log_content_allowed,
)
from nanobot.agent.tools.jev_guard import (
    JevShellGuard,
    ShellCommandReview,
    preflight_shell_reviews,
)
from nanobot.agent.tools.schema import (
    BooleanSchema,
    IntegerSchema,
    StringSchema,
    tool_parameters_schema,
)
from nanobot.agent.tools.shell_config import ExecToolConfig
from nanobot.agent.tools.shell_output import ShellOutputFilter
from nanobot.execution import processes

if TYPE_CHECKING:
    from nanobot.providers.base import ToolCallRequest

DEFAULT_YIELD_MS = 1000
MAX_YIELD_MS = 30_000
DEFAULT_WAIT_FOR_MS = 10_000
DEFAULT_UNTIL_EXIT_MS = 600_000
MAX_WAIT_FOR_MS = 600_000
DEFAULT_MAX_OUTPUT_CHARS = 10_000
MAX_OUTPUT_CHARS = 50_000
MAX_JEV_STDIN_HISTORY_CHARS = 4096


FinishReason = Literal[
    "exit", "max_runtime", "idle_timeout", "cancelled", "owner_closed", "shutdown", "execution_error",
    "preempted_capacity",
]


@dataclass(slots=True)
class _SessionPoll:
    output: str
    done: bool
    exit_code: int | None
    elapsed_s: float = 0.0
    finish_reason: FinishReason | None = None
    stopping: bool = False
    output_idle_s: float = 0.0
    idle_timeout: int = 0
    remaining_s: float | None = None
    stdin_closed: bool = False
    truncated_chars: int = 0
    output_incomplete: bool = False
    execution_error: str | None = None

    @property
    def failed(self) -> bool:
        return self.timed_out or self.finish_reason == "execution_error"

    @property
    def timed_out(self) -> bool:
        return self.finish_reason in ("max_runtime", "idle_timeout")

    @property
    def terminated(self) -> bool:
        return self.finish_reason in ("cancelled", "owner_closed", "shutdown", "preempted_capacity")


@dataclass(slots=True)
class ExecSessionInfo:
    session_id: str
    command: str
    cwd: str
    elapsed_s: float
    idle_s: float
    remaining_s: float | None
    returncode: int | None
    owner_session_key: str | None = None
    idle_timeout: int = 0
    stopping: bool = False
    finish_reason: FinishReason | None = None
    cleanup_error: str | None = None
    submitted_command: str | None = None
    shell_cwd: str | None = None
    shell_program: str | None = None
    login: bool = False
    stdin_history: str = ""
    stdin_history_truncated: bool = False


class _BoundedOutputBuffer:
    def __init__(self, max_chars: int) -> None:
        self.max_chars = max_chars
        self._content = ""
        self._tail: deque[str] = deque()
        self._tail_chars = 0
        self._total_chars = 0
        self._truncated = False

    def append(self, text: str) -> None:
        if not text:
            return
        self._total_chars += len(text)
        if not self._truncated:
            combined = self._content + text
            if len(combined) <= self.max_chars:
                self._content = combined
                return
            head_chars = self.max_chars // 2
            tail_chars = self.max_chars - head_chars
            self._content = combined[:head_chars]
            self._tail.append(combined[-tail_chars:])
            self._tail_chars = tail_chars
            self._truncated = True
            return

        tail_chars = self.max_chars - len(self._content)
        self._tail.append(text)
        self._tail_chars += len(text)
        while self._tail_chars > tail_chars:
            excess = self._tail_chars - tail_chars
            first = self._tail[0]
            if len(first) <= excess:
                self._tail.popleft()
                self._tail_chars -= len(first)
            else:
                self._tail[0] = first[excess:]
                self._tail_chars -= excess

    def drain(self) -> tuple[str, int]:
        output = self._content + "".join(self._tail)
        truncated_chars = self._total_chars - len(output)
        self._content = ""
        self._tail.clear()
        self._tail_chars = 0
        self._total_chars = 0
        self._truncated = False
        return output, truncated_chars


class _ExecSession:
    def __init__(
        self,
        *,
        session_id: str,
        process_tree: processes.ProcessTree,
        command: str,
        cwd: str,
        timeout: int | None,
        owner_session_key: str | None = None,
        idle_timeout: int = 300,
        idle_action: Literal["report", "terminate"] = "report",
        started_at: float | None = None,
        submitted_command: str | None = None,
        shell_cwd: str | None = None,
        shell_program: str | None = None,
        login: bool = False,
    ) -> None:
        self.session_id = session_id
        self._process_tree = process_tree
        process = process_tree.process
        self.command = command
        self.cwd = cwd
        self.submitted_command = submitted_command
        self.shell_cwd = shell_cwd or cwd
        self.shell_program = shell_program
        self.login = login
        self.stdin_history = ""
        self.stdin_history_truncated = False
        self.owner_session_key = owner_session_key
        self.started_at = time.monotonic() if started_at is None else started_at
        self.deadline = self.started_at + timeout if timeout else float("inf")
        self.last_output_at: float | None = None
        self.finished_at: float | None = None
        self._execution_exited = False
        self.idle_timeout = idle_timeout
        self.idle_action = idle_action
        self.finish_reason: FinishReason | None = None
        self._stop_reason: FinishReason | None = None
        self.cleanup_error: str | None = None
        self._stop_complete = asyncio.Event()
        self._state_changed = asyncio.Event()
        self._output_incomplete = False
        self._execution_error: str | None = None
        self._stdout = _BoundedOutputBuffer(MAX_OUTPUT_CHARS)
        self._stderr = _BoundedOutputBuffer(MAX_OUTPUT_CHARS)
        self._kill_task: asyncio.Task[None] | None = None
        self._stdout_task = asyncio.create_task(self._read_stream(process.stdout, self._stdout))
        self._stderr_task = asyncio.create_task(self._read_stream(process.stderr, self._stderr))
        self._completion_task = asyncio.create_task(self._complete())
        self._completion_task.add_done_callback(self._on_supervisor_done)
        self._timeout_task = (
            asyncio.create_task(self._watch_timeout())
            if timeout or (idle_timeout and idle_action == "terminate") else None
        )
        if self._timeout_task is not None:
            self._timeout_task.add_done_callback(self._on_supervisor_done)

    @property
    def process(self) -> asyncio.subprocess.Process:
        return self._process_tree.process

    @property
    def running(self) -> bool:
        return not self._execution_exited and self._stop_reason is None and self.cleanup_error is None

    @property
    def stopping(self) -> bool:
        return self._stop_reason is not None and self.finished_at is None

    def output_idle_s(self, now: float) -> float:
        anchor = self.started_at if self.last_output_at is None else self.last_output_at
        return max(0.0, now - anchor)

    def remaining_s(self, now: float) -> float | None:
        return max(0.0, self.deadline - now) if self.deadline != float("inf") else None

    def _on_supervisor_done(self, task: asyncio.Task[None]) -> None:
        if not task.cancelled() and (error := task.exception()) is not None:
            if task is self._completion_task:
                self.cleanup_error = str(error)
                self._state_changed.set()
            logger.opt(exception=error if tool_log_content_allowed() else False).error(
                "Exec session supervision failed for {}", self.session_id,
            )

    async def _complete(self) -> None:
        await self.process.wait()
        # Descendants can still hold the pipes open after the root process exits.
        readers = asyncio.gather(self._stdout_task, self._stderr_task)
        stopped = asyncio.create_task(self._stop_complete.wait())
        try:
            await asyncio.wait({readers, stopped}, return_when=asyncio.FIRST_COMPLETED)
            if stopped.done():
                try:
                    await asyncio.wait_for(readers, timeout=2.0)
                except asyncio.TimeoutError:
                    self._output_incomplete = True
            else:
                await readers
            self._execution_exited = True
            if self._stop_reason is not None:
                await stopped
        finally:
            stopped.cancel()
            await asyncio.gather(stopped, return_exceptions=True)
        self._process_tree.finish()
        self.finish_reason = self._stop_reason or "exit"
        self.finished_at = time.monotonic()
        self._state_changed.set()

    async def wait_exit(self) -> None:
        while self.finished_at is None:
            if self.cleanup_error is not None:
                raise RuntimeError(f"session {self.session_id} cleanup failed: {self.cleanup_error}")
            self._state_changed.clear()
            await self._state_changed.wait()

    @property
    def has_pending_work(self) -> bool:
        cleanup = self._kill_task
        return (
            self.finished_at is None
            or not self._stdout_task.done() or not self._stderr_task.done()
            or (cleanup is not None and (
                not cleanup.done() or cleanup.cancelled() or cleanup.exception() is not None
            ))
        )

    async def _watch_timeout(self) -> None:
        while not self._completion_task.done():
            now = time.monotonic()
            deadline = self.deadline
            if self.idle_timeout and self.idle_action == "terminate":
                anchor = self.started_at if self.last_output_at is None else self.last_output_at
                deadline = min(deadline, anchor + self.idle_timeout)
            done, _ = await asyncio.wait(
                {self._completion_task}, timeout=max(0.0, deadline - now),
            )
            if done:
                return
            if self._execution_exited:
                await asyncio.shield(self._completion_task)
                return
            now = time.monotonic()
            if now >= self.deadline:
                await self.kill("max_runtime")
                return
            if self.idle_timeout and self.idle_action == "terminate":
                if self.output_idle_s(now) >= self.idle_timeout:
                    await self.kill("idle_timeout")
                    return

    async def _read_stream(
        self,
        stream: asyncio.StreamReader | None,
        buffer: _BoundedOutputBuffer,
    ) -> None:
        if stream is None:
            return
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        output_filter = ShellOutputFilter()
        try:
            while True:
                chunk = await stream.read(4096)
                if chunk:
                    self.last_output_at = time.monotonic()
                text = output_filter.feed(decoder.decode(chunk, final=not chunk))
                buffer.append(text)
                if not chunk:
                    break
        except Exception as exc:
            self._output_incomplete = True
            self._execution_error = str(exc)
            await self._begin_stop("execution_error")

    async def write(self, chars: str) -> str | None:
        if self.process.returncode is not None:
            return "session has already exited"
        if self.process.stdin is None:
            return "session stdin is not available"
        try:
            self.process.stdin.write(chars.encode("utf-8"))
            if self.submitted_command is not None:
                history = self.stdin_history + chars
                if len(history) > MAX_JEV_STDIN_HISTORY_CHARS:
                    self.stdin_history_truncated = True
                self.stdin_history = history[-MAX_JEV_STDIN_HISTORY_CHARS:]
            await self.process.stdin.drain()
        except (BrokenPipeError, ConnectionResetError):
            return "session stdin is closed"
        return None

    async def close_stdin(self) -> str | None:
        if self.process.returncode is not None:
            return "session has already exited"
        if self.process.stdin is None:
            return "session stdin is not available"
        self.process.stdin.close()
        with suppress(BrokenPipeError, ConnectionResetError):
            await self.process.stdin.wait_closed()
        return None

    async def wait_yield(self, yield_time_ms: int) -> None:
        if yield_time_ms > 0 and not self._completion_task.done():
            await asyncio.wait(
                {self._completion_task}, timeout=min(yield_time_ms, MAX_YIELD_MS) / 1000,
            )

    async def poll(
        self,
        yield_time_ms: int,
        max_output_chars: int,
        *,
        stdin_closed: bool = False,
    ) -> _SessionPoll:
        await self.wait_yield(yield_time_ms)
        if self._completion_task.done():
            await asyncio.shield(self._completion_task)
        if self.cleanup_error is not None:
            raise RuntimeError(f"session {self.session_id} cleanup failed: {self.cleanup_error}")

        return self.read_poll(max_output_chars, stdin_closed=stdin_closed)

    def read_poll(self, max_output_chars: int, *, stdin_closed: bool = False) -> _SessionPoll:
        stdout, stdout_truncated = self._stdout.drain()
        stderr, stderr_truncated = self._stderr.drain()

        output_parts = [stdout] if stdout else []
        if stderr:
            output_parts.append(f"STDERR:\n{stderr}")
        output = "\n".join(output_parts)
        output, response_truncated = _truncate_output(output, max_output_chars)
        now = time.monotonic()
        return _SessionPoll(
            output=output,
            done=self.finished_at is not None,
            exit_code=self.process.returncode,
            elapsed_s=max(0.0, (self.finished_at or now) - self.started_at),
            finish_reason=self.finish_reason,
            stopping=self.stopping,
            output_idle_s=self.output_idle_s(now),
            idle_timeout=self.idle_timeout,
            remaining_s=self.remaining_s(now),
            stdin_closed=stdin_closed,
            truncated_chars=stdout_truncated + stderr_truncated + response_truncated,
            output_incomplete=self._output_incomplete,
            execution_error=self._execution_error,
        )

    async def kill(self, reason: FinishReason = "cancelled") -> None:
        await self._begin_stop(reason)
        await asyncio.shield(self._completion_task)

    async def _begin_stop(self, reason: FinishReason) -> None:
        if not self.has_pending_work:
            return
        if self._execution_exited and self._stop_reason is None:
            return
        if self._stop_reason is None:
            self._stop_reason = reason
        if self._kill_task is None or (
            self._kill_task.done()
            and (self._kill_task.cancelled() or self._kill_task.exception() is not None)
        ):
            self.cleanup_error = None
            self._kill_task = asyncio.create_task(self._kill())
            self._kill_task.add_done_callback(self._on_kill_done)
        await asyncio.shield(self._kill_task)

    def _on_kill_done(self, task: asyncio.Task[None]) -> None:
        error = None if task.cancelled() else task.exception()
        if error is not None:
            self.cleanup_error = str(error)
            self._state_changed.set()
            logger.opt(exception=error if tool_log_content_allowed() else False).error(
                "Failed to terminate exec session {}", self.session_id,
            )

    async def _kill(self) -> None:
        await self._process_tree.terminate()
        self._stop_complete.set()


class ExecSessionManager:
    def __init__(
        self, *, max_foreground: int = 8, max_sessions: int = 32, result_retention: int = 1800,
    ) -> None:
        if min(max_foreground, max_sessions) < 1:
            raise ValueError("exec session limits must be positive")
        self.max_sessions = max_sessions
        self.result_retention = result_retention
        self._slots = asyncio.Semaphore(max_foreground)
        self._starting: dict[asyncio.Task[_ExecSession], str | None] = {}
        self._cancelling: dict[asyncio.Task[_ExecSession], tuple[str | None, FinishReason]] = {}
        self._foreground: dict[str, _ExecSession] = {}
        self._sessions: dict[str, _ExecSession] = {}
        self._retiring: dict[str, asyncio.Task[None]] = {}
        self._promotion = asyncio.Lock()
        self._closed = False

    @property
    def has_pending_work(self) -> bool:
        return bool(
            self._starting or self._cancelling or self._foreground or self._retiring
            or any(s.has_pending_work for s in self._sessions.values())
        )

    async def start(
        self,
        *,
        command: str | list[str],
        cwd: str,
        env: dict[str, str],
        timeout: int | None,
        shell_program: str | None,
        login: bool,
        yield_time_ms: int,
        max_output_chars: int,
        owner_session_key: str | None = None,
        submitted_command: str | None = None,
        shell_cwd: str | None = None,
        idle_timeout: int = 300,
        idle_action: Literal["report", "terminate"] = "report",
        stdin: int = asyncio.subprocess.PIPE,
        until_exit: bool = False,
    ) -> tuple[str, _SessionPoll]:
        if self._closed:
            raise RuntimeError("exec session manager is closed")
        self._prune_results()
        session_id = uuid.uuid4().hex[:12]
        launch = asyncio.create_task(self._launch(
            session_id=session_id, command=command, cwd=cwd, env=env,
            timeout=timeout, shell_program=shell_program, login=login,
            owner_session_key=owner_session_key, idle_timeout=idle_timeout,
            idle_action=idle_action, stdin=stdin,
            submitted_command=submitted_command, shell_cwd=shell_cwd,
        ))
        self._starting[launch] = owner_session_key
        launch.add_done_callback(self._launch_done)
        try:
            session = await asyncio.shield(launch)
            if not until_exit:
                await session.wait_yield(yield_time_ms)
                if await self._promote(session):
                    return session_id, session.read_poll(max_output_chars)
            await session.wait_exit()
            self._release_foreground(session_id)
            return session_id, session.read_poll(max_output_chars)
        except BaseException:
            if not launch.done():
                self._cancel_launch(launch, "cancelled")
                await self._cancel_launches([launch])
            if session_id in self._foreground:
                await asyncio.shield(self._retire(self._foreground[session_id], "cancelled"))
            raise

    async def _promote(self, session: _ExecSession) -> bool:
        def ready() -> bool:
            return (
                session.running and time.monotonic() < session.deadline
                and session.session_id not in self._retiring
            )

        if not ready():
            return False
        async with self._promotion:
            while ready():
                active = [s for s in self._sessions.values() if s.has_pending_work]
                if len(active) < self.max_sessions:
                    self._sessions[session.session_id] = session
                    self._release_foreground(session.session_id)
                    self._prune_results()
                    return True

                retirement = next(
                    (self._retiring[s.session_id] for s in active if s.session_id in self._retiring),
                    None,
                )
                if retirement is not None:
                    await asyncio.shield(retirement)
                else:
                    victim = min(active, key=lambda s: (s.running, s.started_at))
                    await victim.kill("preempted_capacity")
            return False

    def _launch_done(self, task: asyncio.Task[_ExecSession]) -> None:
        self._starting.pop(task, None)
        self._cancelling.pop(task, None)
        if not task.cancelled():
            task.exception()

    def _cancel_launch(self, task: asyncio.Task[_ExecSession], reason: FinishReason) -> None:
        if task in self._starting:
            self._cancelling[task] = (self._starting.pop(task), reason)
            task.cancel()

    async def _launch(
        self, *, session_id: str, command: str | list[str], cwd: str,
        env: dict[str, str], timeout: int | None, shell_program: str | None,
        login: bool, owner_session_key: str | None, idle_timeout: int,
        idle_action: Literal["report", "terminate"], stdin: int,
        submitted_command: str | None, shell_cwd: str | None,
    ) -> _ExecSession:
        await self._slots.acquire()
        try:
            started_at = time.monotonic()
            process_tree = await processes.spawn_process_tree(
                command, cwd, env, shell_program, login, stdin=stdin,
            )
            session = _ExecSession(
                session_id=session_id, process_tree=process_tree,
                command=shlex.join(command) if isinstance(command, list) else command,
                cwd=cwd, timeout=timeout, owner_session_key=owner_session_key,
                idle_timeout=idle_timeout, idle_action=idle_action,
                started_at=started_at,
                submitted_command=submitted_command, shell_cwd=shell_cwd,
                shell_program=shell_program, login=login,
            )
        except BaseException:
            self._slots.release()
            raise
        self._foreground[session_id] = session
        task = asyncio.current_task()
        assert task is not None
        self._starting.pop(task, None)
        if task in self._cancelling:
            _, reason = self._cancelling.pop(task)
            await asyncio.shield(self._retire(session, reason))
            raise asyncio.CancelledError
        return session

    def _release_foreground(self, session_id: str) -> None:
        if self._foreground.pop(session_id, None) is not None:
            self._slots.release()

    async def write(
        self,
        *,
        session_id: str,
        chars: str | None,
        close_stdin: bool,
        terminate: bool,
        yield_time_ms: int,
        max_output_chars: int,
        owner_session_key: str | None = None,
    ) -> _SessionPoll:
        self._prune_results()
        session = self._sessions.get(session_id)
        if session is None:
            raise KeyError(session_id)
        if session.owner_session_key != owner_session_key:
            raise KeyError(session_id)

        if chars:
            error = await session.write(chars)
            if error:
                raise RuntimeError(error)
        stdin_closed = False
        if close_stdin:
            error = await session.close_stdin()
            if error:
                raise RuntimeError(error)
            stdin_closed = True
        if terminate:
            await session.kill()
        poll = await session.poll(
            yield_time_ms,
            max_output_chars,
            stdin_closed=stdin_closed,
        )
        if poll.done:
            self._sessions.pop(session_id, None)
        return poll

    async def get_info(
        self,
        session_id: str,
        *,
        owner_session_key: str | None = None,
    ) -> ExecSessionInfo:
        """Return review context for one caller-owned session."""
        self._prune_results()
        session = self._sessions.get(session_id)
        if session is None or session.owner_session_key != owner_session_key:
            raise KeyError(session_id)
        info = self._session_info(session_id, session, time.monotonic())
        info.submitted_command = session.submitted_command
        info.shell_cwd = session.shell_cwd
        info.shell_program = session.shell_program
        info.login = session.login
        info.stdin_history = session.stdin_history
        info.stdin_history_truncated = session.stdin_history_truncated
        return info

    async def list(self, *, owner_session_key: str | None = None) -> list[ExecSessionInfo]:
        self._prune_results()
        now = time.monotonic()
        return [
            self._session_info(session_id, session, now)
            for session_id, session in sorted(self._sessions.items())
            if session.owner_session_key == owner_session_key
        ]

    @staticmethod
    def _session_info(
        session_id: str,
        session: _ExecSession,
        now: float,
    ) -> ExecSessionInfo:
        return ExecSessionInfo(
            session_id=session_id,
            command=session.command,
            cwd=session.cwd,
            elapsed_s=max(0.0, now - session.started_at),
            idle_s=session.output_idle_s(now),
            remaining_s=session.remaining_s(now),
            returncode=session.process.returncode,
            owner_session_key=session.owner_session_key,
            idle_timeout=session.idle_timeout,
            stopping=session.stopping,
            finish_reason=session.finish_reason,
            cleanup_error=session.cleanup_error,
        )

    async def close_all(self) -> int:
        self._closed = True
        return await self._stop_owned(None, "shutdown")

    async def terminate_by_owner(self, owner_session_key: str) -> int:
        return await self._stop_owned(owner_session_key, "owner_closed")

    def _retire(self, session: _ExecSession, reason: FinishReason) -> asyncio.Task[None]:
        sid = session.session_id
        if sid not in self._retiring:
            async def stop() -> None:
                try:
                    await session.kill(reason)
                    self._release_foreground(sid)
                    self._sessions.pop(sid, None)
                finally:
                    self._retiring.pop(sid)

            self._retiring[sid] = asyncio.create_task(stop())
        return self._retiring[sid]

    async def _stop_owned(self, owner: str | None, reason: FinishReason) -> int:
        shutdown = reason == "shutdown"
        launches = [task for task, (key, _) in self._cancelling.items() if shutdown or key == owner]
        for task, key in list(self._starting.items()):
            if shutdown or key == owner:
                self._cancel_launch(task, reason)
                launches.append(task)
        stops = [
            self._retire(session, reason)
            for session in (*self._foreground.values(), *self._sessions.values())
            if shutdown or session.owner_session_key == owner
        ]
        results = await asyncio.shield(asyncio.gather(
            *stops, self._cancel_launches(launches), return_exceptions=True,
        ))
        errors = [result for result in results if isinstance(result, BaseException)]
        if len(errors) == 1:
            raise errors[0]
        if errors:
            raise BaseExceptionGroup("failed to stop owned exec sessions", errors)
        return len(stops) + len(launches)

    @staticmethod
    async def _cancel_launches(launches: list[asyncio.Task[_ExecSession]]) -> None:
        results = await asyncio.shield(asyncio.gather(*launches, return_exceptions=True))
        errors = [result for result in results if isinstance(result, Exception)]
        if errors:
            raise ExceptionGroup("failed to cancel exec startup", errors)

    def _prune_results(self) -> None:
        cutoff = time.monotonic() - self.result_retention
        finished = sorted(
            (s.finished_at, sid) for sid, s in self._sessions.items()
            if s.finished_at is not None and not s.has_pending_work
        )
        for index, (finished_at, sid) in enumerate(finished):
            if finished_at < cutoff or index < len(finished) - self.max_sessions:
                del self._sessions[sid]


DEFAULT_EXEC_SESSION_MANAGER = ExecSessionManager()


def clamp_session_int(value: int | None, default: int, minimum: int, maximum: int) -> int:
    if value is None:
        return default
    return int(min(max(value, minimum), maximum))


def _truncate_output(output: str, max_output_chars: int) -> tuple[str, int]:
    if len(output) <= max_output_chars:
        return output, 0
    head_chars = max_output_chars // 2
    tail_chars = max_output_chars - head_chars
    omitted = len(output) - max_output_chars
    return output[:head_chars] + output[-tail_chars:], omitted


def format_session_poll(session_id: str, poll: _SessionPoll) -> str:
    parts = [poll.output] if poll.output else []
    if poll.truncated_chars:
        parts.append(f"({poll.truncated_chars:,} chars truncated from output)")
    if poll.finish_reason == "max_runtime":
        parts.append("Error: Command timed out; session was terminated. Reason: max_runtime.")
    elif poll.finish_reason == "idle_timeout":
        parts.append("Error: Output silence limit reached; session was terminated. Reason: idle_timeout.")
    elif poll.terminated:
        parts.append(f"Session terminated. Reason: {poll.finish_reason}.")
    elif poll.finish_reason == "execution_error":
        parts.append(f"Error: Command output failed: {poll.execution_error}. Reason: execution_error.")
    if poll.output_incomplete:
        parts.append("Output collection ended before EOF; output may be incomplete.")
    if poll.stdin_closed:
        parts.append("Stdin closed.")
    if poll.done:
        parts.append(f"Exit code: {poll.exit_code}")
    else:
        state = "stopping" if poll.stopping else "running"
        parts.append(f"Process {state}. session_id: {session_id}")
        if poll.idle_timeout and poll.output_idle_s >= poll.idle_timeout:
            parts.append(
                f"Output silent for {poll.output_idle_s:.1f}s; "
                "no stdout/stderr bytes observed. This does not establish a stall."
            )
        remaining = "unlimited" if poll.remaining_s is None else f"{poll.remaining_s:.1f}s"
        parts.append(f"Runtime remaining: {remaining}")
    parts.append(f"Elapsed: {poll.elapsed_s:.1f}s")
    return "\n".join(parts) if parts else "(no output yet)"


@tool_parameters(
    tool_parameters_schema(
        session_id=StringSchema("Session ID returned by exec."),
        input=StringSchema(
            "Text to send to stdin; omit to poll output.",
            nullable=True,
        ),
        close_stdin=BooleanSchema(
            description="Close stdin after sending input.",
            default=False,
        ),
        terminate=BooleanSchema(
            description="Terminate the session; use alone.",
            default=False,
        ),
        wait_for=StringSchema(
            "Return when this text appears in output.",
            min_length=1,
            nullable=True,
        ),
        until_exit=BooleanSchema(
            description="Wait for exit within timeout_ms; return the active session if the wait expires.",
            default=False,
        ),
        timeout_ms=IntegerSchema(
            description="Maximum wait: 1s normally, 10s for wait_for, 10m for until_exit.",
            minimum=0,
            maximum=MAX_WAIT_FOR_MS,
            nullable=True,
        ),
        required=["session_id"],
    )
)
class ExecSessionTool(Tool):
    _scopes = {"core"}
    config_key = "exec"

    @classmethod
    def config_cls(cls):
        return ExecToolConfig

    @classmethod
    def enabled(cls, ctx: ToolContext) -> bool:
        return ctx.config.exec.enable

    def __init__(
        self,
        *,
        manager: ExecSessionManager | None = None,
        jev_guard: JevShellGuard | None = None,
        jev_threshold: float = 0.5,
        jev_on_error: Literal["block", "allow"] = "block",
    ) -> None:
        self._manager = manager or DEFAULT_EXEC_SESSION_MANAGER
        self._jev_guard = jev_guard
        self._jev_threshold = jev_threshold
        self._jev_on_error: Literal["block", "allow"] = jev_on_error

    @classmethod
    def create(cls, ctx: ToolContext) -> Tool:
        from nanobot.agent.tools.shell import create_jev_shell_guard

        jev_guard, jev_threshold, jev_on_error = create_jev_shell_guard(ctx)
        return cls(
            manager=ctx.exec_session_manager,
            jev_guard=jev_guard,
            jev_threshold=jev_threshold,
            jev_on_error=jev_on_error,
        )

    @property
    def exclusive(self) -> bool:
        return True

    @property
    def name(self) -> str:
        return "exec_session"

    @property
    def description(self) -> str:
        return "Manage a session returned by exec."

    async def preflight_tool_calls(
        self,
        calls: list[ToolCallRequest],
    ) -> dict[str, ToolResult]:
        """Review input and EOF before they can affect a running process."""
        if self._jev_guard is None:
            return {}

        reviews: list[ShellCommandReview] = []
        local_errors: dict[str, ToolResult] = {}
        session_contexts: dict[str, ExecSessionInfo] = {}
        session_histories: dict[str, str] = {}
        session_history_truncated: dict[str, bool] = {}
        for call in calls:
            if not isinstance(call.arguments, dict):
                continue
            params = cast(dict[str, Any], call.arguments)
            if self.validate_params(params):
                continue
            session_id = params.get("session_id")
            chars = params.get("input")
            close_stdin = params.get("close_stdin") is True
            if not isinstance(session_id, str):
                continue
            input_text = chars if isinstance(chars, str) else ""
            if not input_text and not close_stdin:
                continue
            info = session_contexts.get(session_id)
            if info is None:
                try:
                    info = await self._manager.get_info(
                        session_id,
                        owner_session_key=current_request_session_key(),
                    )
                except KeyError:
                    # The normal execution path returns the existing not-found error.
                    continue
                session_contexts[session_id] = info
                session_histories[session_id] = info.stdin_history
                session_history_truncated[session_id] = info.stdin_history_truncated
            input_history = session_histories[session_id]
            if session_history_truncated[session_id]:
                local_errors[call.id] = ToolResult.error(
                    "Error: exec_session input blocked because earlier stdin exceeded the "
                    f"{MAX_JEV_STDIN_HISTORY_CHARS}-character Jev review context. Start a new "
                    "exec session so the safeguard can review complete input context."
                )
                continue
            reviews.append(ShellCommandReview(
                call_id=call.id,
                command=input_text or "<close stdin>",
                shell=(
                    info.shell_program
                    or ("PowerShell" if sys.platform == "win32" else "Bash")
                ),
                working_dir=info.shell_cwd or info.cwd,
                tool="exec_session",
                login=info.login,
                persistent_session=True,
                close_stdin=close_stdin,
                session_command=info.submitted_command or info.command,
                session_input_history=input_history or None,
            ))
            history = input_history + input_text
            if len(history) > MAX_JEV_STDIN_HISTORY_CHARS:
                session_history_truncated[session_id] = True
            session_histories[session_id] = history[-MAX_JEV_STDIN_HISTORY_CHARS:]

        if not reviews:
            return local_errors
        remote_errors = await preflight_shell_reviews(
            self._jev_guard,
            reviews,
            threshold=self._jev_threshold,
            on_error=self._jev_on_error,
        )
        return {**local_errors, **remote_errors}

    async def execute(  # pyright: ignore[reportIncompatibleMethodOverride]
        self,
        session_id: str,
        input: str | None = None,
        close_stdin: bool = False,
        terminate: bool = False,
        wait_for: str | None = None,
        until_exit: bool = False,
        timeout_ms: int | None = None,
        **kwargs: Any,
    ) -> str:
        try:
            if wait_for == "":
                return ToolResult.error("Error: wait_for must not be empty.")
            if wait_for is not None and until_exit:
                return ToolResult.error(
                    "Error: wait_for and until_exit are mutually exclusive."
                )
            if terminate:
                if any(
                    (
                        input is not None,
                        close_stdin,
                        wait_for is not None,
                        until_exit,
                        timeout_ms is not None,
                    )
                ):
                    return ToolResult.error("Error: terminate must be used alone.")
                poll = await self._manager.write(
                    session_id=session_id,
                    chars=None,
                    close_stdin=False,
                    terminate=True,
                    yield_time_ms=0,
                    max_output_chars=DEFAULT_MAX_OUTPUT_CHARS,
                    owner_session_key=current_request_session_key(),
                )
                result = format_session_poll(session_id, poll)
                return ToolResult.error(result) if poll.failed else result

            default_timeout_ms = (
                DEFAULT_UNTIL_EXIT_MS
                if until_exit
                else DEFAULT_WAIT_FOR_MS
                if wait_for is not None
                else DEFAULT_YIELD_MS
            )
            return await self._wait(
                session_id=session_id,
                input=input,
                close_stdin=close_stdin,
                wait_for=wait_for,
                until_exit=until_exit,
                timeout_ms=clamp_session_int(
                    timeout_ms,
                    default_timeout_ms,
                    0,
                    MAX_WAIT_FOR_MS,
                ),
            )
        except KeyError:
            return ToolResult.error(f"Error: exec session not found: {session_id!r}")
        except Exception as exc:
            return ToolResult.error(f"Error managing exec session: {exc}")

    async def _wait(
        self,
        *,
        session_id: str,
        input: str | None,
        close_stdin: bool,
        wait_for: str | None,
        until_exit: bool,
        timeout_ms: int,
    ) -> str:
        deadline = time.monotonic() + (timeout_ms / 1000)
        aggregate = _BoundedOutputBuffer(DEFAULT_MAX_OUTPUT_CHARS)
        upstream_truncated = 0
        search_overlap = ""
        first = True
        matched = False

        while True:
            remaining_ms = max(0, int((deadline - time.monotonic()) * 1000))
            step_ms = min(MAX_YIELD_MS if until_exit else 500, remaining_ms)
            poll = await self._manager.write(
                session_id=session_id,
                chars=input if first else None,
                close_stdin=close_stdin if first else False,
                terminate=False,
                yield_time_ms=step_ms,
                max_output_chars=MAX_OUTPUT_CHARS,
                owner_session_key=current_request_session_key(),
            )
            first = False
            upstream_truncated += poll.truncated_chars
            if poll.output:
                aggregate.append(poll.output)
                if wait_for is not None:
                    searchable = search_overlap + poll.output
                    matched = wait_for in searchable
                    overlap_chars = len(wait_for) - 1
                    search_overlap = searchable[-overlap_chars:] if overlap_chars else ""

            expired = time.monotonic() >= deadline
            has_activity = wait_for is None and not until_exit and bool(poll.output)
            if poll.done or matched or has_activity or expired:
                poll.output, aggregate_truncated = aggregate.drain()
                poll.truncated_chars = upstream_truncated + aggregate_truncated
                result = format_session_poll(session_id, poll)
                if wait_for is not None and not matched:
                    result += f"\nWait target not observed: {wait_for!r}"
                if expired and not poll.done and not matched:
                    result += (
                        f"\nWait timed out after {timeout_ms / 1000:g}s; "
                        "session remains active."
                    )
                return ToolResult.error(result) if poll.failed else result


@tool_parameters(tool_parameters_schema())
class ListExecSessionsTool(Tool):
    _scopes = {"core"}
    config_key = "exec"

    @classmethod
    def config_cls(cls):
        return ExecToolConfig

    @classmethod
    def enabled(cls, ctx: ToolContext) -> bool:
        return ctx.config.exec.enable

    def __init__(
        self,
        *,
        manager: ExecSessionManager | None = None,
    ) -> None:
        self._manager = manager or DEFAULT_EXEC_SESSION_MANAGER

    @classmethod
    def create(cls, ctx: ToolContext) -> Tool:
        return cls(manager=ctx.exec_session_manager)

    @property
    def name(self) -> str:
        return "list_exec_sessions"

    @property
    def description(self) -> str:
        return "List active exec sessions."

    @property
    def read_only(self) -> bool:
        return True

    async def execute(self, **kwargs: Any) -> str:
        try:
            sessions = await self._manager.list(
                owner_session_key=current_request_session_key(),
            )
            if not sessions:
                return "No active exec sessions."
            lines: list[str] = []
            for info in sessions:
                command = " ".join(info.command.split())
                if len(command) > 120:
                    command = command[:119] + "..."
                status = "finished" if info.finish_reason is not None else (
                    "stopping" if info.stopping else "running"
                )
                remaining = "unlimited" if info.remaining_s is None else f"{info.remaining_s:.1f}s"
                silent = bool(info.idle_timeout and info.idle_s >= info.idle_timeout)
                lines.append(
                    f"{info.session_id} | {status} | elapsed={info.elapsed_s:.1f}s "
                    f"| output_idle={info.idle_s:.1f}s | silent={str(silent).lower()} "
                    f"| remaining={remaining} | reason={info.finish_reason or '-'} "
                    f"| cwd={info.cwd} | {command}"
                )
                if info.cleanup_error is not None:
                    lines.append(f"Cleanup failed: {info.cleanup_error}")
            return "\n".join(lines)
        except Exception as exc:
            return ToolResult.error(f"Error listing exec sessions: {exc}")
