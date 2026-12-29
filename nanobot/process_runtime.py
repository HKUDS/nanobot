from __future__ import annotations

import ctypes
import json
import os
import re
import signal
import struct
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from contextlib import suppress
from ctypes import wintypes
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import lru_cache
from pathlib import Path
from typing import Any, Generic, Literal, TypeVar, cast

from filelock import BaseFileLock, FileLock

from nanobot.utils.atomic_file import read_atomic_bytes, replace_atomic
from nanobot.utils.rotating_output import (
    BACKGROUND_LOG_BACKUP_COUNT_ENV,
    BACKGROUND_LOG_MAX_BYTES_ENV,
    BACKGROUND_LOG_PATH_ENV,
    DEFAULT_BACKUP_COUNT,
    DEFAULT_MAX_BYTES,
)


@dataclass(frozen=True)
class ProcessStartOptions:
    port: int
    verbose: bool = False
    workspace: str | None = None
    config_path: str | None = None

@dataclass(frozen=True)
class ProcessStatus:
    running: bool
    pid: int | None
    state_path: Path
    log_path: Path
    started_at: str | None = None
    port: int | None = None
    command: tuple[str, ...] = ()
    reason: str = "not_started"

@dataclass(frozen=True)
class ProcessResult:
    ok: bool
    message: str
    status: ProcessStatus

@dataclass(frozen=True)
class ProcessRuntimePaths:
    run_dir: Path
    logs_dir: Path
    state_path: Path
    log_path: Path
_StartOptionsT = TypeVar("_StartOptionsT", bound=ProcessStartOptions)

class ManagedProcessRuntime(Generic[_StartOptionsT]):
    service_name = "process"

    def __init__(self, *, paths: ProcessRuntimePaths, platform_name: str | None = None,
        python_executable: str | None = None, popen: Callable[..., Any] = subprocess.Popen,
        subprocess_run: Callable[..., Any] = subprocess.run, sleep: Callable[[float], None] = time.sleep) -> None:
        self.paths = paths
        self.platform_name = platform_name or _platform_name()
        self.python_executable = python_executable or sys.executable
        self._popen = popen
        self._subprocess_run = subprocess_run
        self._sleep = sleep
        self._owned_process: Any | None = None

    def _start_background(self, options: _StartOptionsT) -> ProcessResult:
        current = self.status()
        if current.running:
            return ProcessResult(False, self._message("already_running"), current)
        command = self._build_child_command(options)
        self.paths.run_dir.mkdir(parents=True, exist_ok=True)
        self.paths.logs_dir.mkdir(parents=True, exist_ok=True)
        child_env = {**os.environ, BACKGROUND_LOG_PATH_ENV: str(self.paths.log_path),
            BACKGROUND_LOG_MAX_BYTES_ENV: str(DEFAULT_MAX_BYTES),
            BACKGROUND_LOG_BACKUP_COUNT_ENV: str(DEFAULT_BACKUP_COUNT)}
        popen_kwargs: dict[str, Any] = ({"creationflags": getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0)} if self.platform_name == "Windows" else {"start_new_session": True})
        with self.paths.log_path.open("a", encoding="utf-8") as log_handle:
            process = self._popen(command, stdin=subprocess.DEVNULL, stdout=log_handle,
                stderr=subprocess.STDOUT, env=child_env, **popen_kwargs)
        self._owned_process = process
        pid = int(process.pid)
        self._sleep(0.2)
        if not self._is_pid_running(pid):
            return ProcessResult(False, self._message("exited_during_startup"), self.status())
        state: dict[str, object] = {"pid": pid, "started_at": datetime.now(UTC).isoformat().replace('+00:00', 'Z'), "platform": self.platform_name,
            "port": options.port, "workspace": options.workspace, "config_path": options.config_path,
            "command": command, "log_path": str(self.paths.log_path)}
        state.update(self.process_identity_record(pid))
        self._write_state(state)
        return ProcessResult(True, self._message("started_background"), self.status())

    def _stop(self, *, timeout_s: int) -> ProcessResult:
        status = self.status()
        if not status.pid:
            return ProcessResult(False, self._message("not_running"), status)
        state = self._read_state()
        if (identity_match := self._process_identity_match(state, status.pid)) == 'unknown':
            return ProcessResult(False, self._message("identity_unavailable"), status)
        if identity_match == "mismatch":
            self._clear_state()
            return ProcessResult(False, self._message("state_stale"), self.status(reason="stale_state"))
        if not self._terminate(status.pid, timeout_s=timeout_s):
            final_status = self.status(reason="stop_timeout")
            return ProcessResult(False, self._message('stop_timeout'), final_status) if final_status.running else ProcessResult(True, self._message('stopped'), final_status)
        self._clear_state()
        return ProcessResult(True, self._message("stopped"), self.status(reason="stopped"))

    def status(self, *, reason: str | None = None) -> ProcessStatus:
        state = self._read_state()
        if (pid := (_as_int(state.get('pid')) if state else None)) is None:
            return ProcessStatus(running=False, pid=None, state_path=self.paths.state_path,
                log_path=self.paths.log_path, reason=reason or "not_started")
        assert state is not None
        identity_match = self._process_identity_match(state, pid)
        if not self._is_pid_running(pid) or identity_match == "mismatch":
            self._clear_state()
            return ProcessStatus(running=False, pid=None, state_path=self.paths.state_path,
                log_path=self.paths.log_path, reason=reason or "stale_state")
        command, started_at = state.get("command"), state.get("started_at")
        return ProcessStatus(running=True, pid=pid, state_path=self.paths.state_path, log_path=self.paths.log_path,
            started_at=started_at if isinstance(started_at, str) else None, port=_as_int(state.get("port")),
            command=tuple(cast(list[str], command)) if isinstance(command, list) else (),
            reason=reason or ("identity_unavailable" if identity_match == "unknown" else "running"))

    def read_log_tail(self, *, tail: int = 200) -> list[str]:
        if tail <= 0 or not self.paths.log_path.exists():
            return []
        lines: list[str] = []
        paths = [self.paths.log_path, *(self.paths.log_path.with_name(f"{self.paths.log_path.name}.{index}")
            for index in range(1, DEFAULT_BACKUP_COUNT + 1))]
        for path in paths:
            try:
                older_lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                continue
            lines = older_lines + lines
            if len(lines) >= tail:
                break
        return lines[-tail:]

    def follow_logs(self, *, tail: int = 200) -> int:
        for line in self.read_log_tail(tail=tail):
            print(line)
        self.paths.logs_dir.mkdir(parents=True, exist_ok=True)
        self.paths.log_path.touch(exist_ok=True)
        handle = self.paths.log_path.open("r", encoding="utf-8", errors="replace")
        try:
            try:
                handle.seek(0, os.SEEK_END)
                while True:
                    if line := handle.readline():
                        print(line.rstrip("\n"))
                    else:
                        replaced = False
                        with suppress(OSError):
                            opened, current = os.fstat(handle.fileno()), self.paths.log_path.stat()
                            replaced = (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino) or current.st_size < handle.tell()
                        if replaced:
                            handle.close()
                            handle = self.paths.log_path.open("r", encoding="utf-8", errors="replace")
                        else:
                            self._sleep(0.5)
            except KeyboardInterrupt:
                return 130
        finally:
            handle.close()

    def process_identity(self, pid: int) -> str | int | None: return self._process_identity(pid)

    def process_identity_record(self, pid: int, *, lease: bool = False) -> dict[str, str | int | None]:
        return process_identity_record(self._process_identity(pid), lease=lease)

    def process_identity_match(self, recorded: object, pid: int) -> Literal["match", "mismatch", "unknown"]:
        if recorded is None:
            return "match"
        if (current := self._process_identity(pid)) is None:
            return "unknown"
        if recorded == current or (isinstance(recorded, int) and isinstance(current, str) and (
            current.startswith(f"{recorded}:") or current.startswith(f"darwin:{recorded}:"))):
            return "match"
        if self.platform_name != "Darwin" or not isinstance(recorded, str) or not isinstance(current, str):
            return "mismatch"
        if (current_id := _parse_darwin_identity(current)) is None:
            return "mismatch"
        rec_group, sep, rec_started = recorded.partition(":")
        if not sep or not rec_group.isdigit() or int(rec_group) != current_id[0]:
            return "mismatch"
        text = rec_started.strip()
        months = {"Jan": 1, "Feb": 2, "Mar": 3, "Apr": 4, "May": 5, "Jun": 6, "Jul": 7, "Aug": 8, "Sep": 9, "Oct": 10, "Nov": 11, "Dec": 12}
        if (m := re.fullmatch(r"[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})", text)) is not None:
            if (month := months.get(m.group(1))) is None:
                return "unknown"
            day, hour, minute, second, year = map(int, m.groups()[1:])
        elif (m := re.fullmatch(r"\S+\s+(\d{1,2})/(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})", text)) is not None:
            month, day, hour, minute, second, year = map(int, m.groups())
        else:
            return "unknown"
        try:
            legacy_epoch = int(time.mktime((year, month, day, hour, minute, second, -1, -1, -1)))
        except (OSError, OverflowError, ValueError):
            return "unknown"
        return "match" if legacy_epoch == current_id[1] else "mismatch"

    def process_is_running(self, pid: int) -> bool: return self._is_pid_running(pid)

    def _message(self, event: str) -> str: return f"{self.service_name}_{event}"

    def _lifecycle_lock(self) -> BaseFileLock:
        return FileLock(str(self.paths.state_path.with_name(f"{self.paths.state_path.name}.lock")))

    def _build_child_command(self, options: _StartOptionsT) -> list[str]: raise NotImplementedError

    def _terminate(self, pid: int, *, timeout_s: int) -> bool:
        return self._terminate_windows(pid, timeout_s=timeout_s) if self.platform_name == 'Windows' else self._terminate_posix(pid, timeout_s=timeout_s)

    def _terminate_posix(self, pid: int, *, timeout_s: int) -> bool:
        send_signal = os.kill
        with suppress(OSError):
            if os.getsid(pid) == pid:
                send_signal = os.killpg
        try:
            send_signal(pid, signal.SIGTERM)
        except ProcessLookupError:
            return True
        if self._wait_for_exit(pid, timeout_s):
            return True
        with suppress(ProcessLookupError, PermissionError):
            send_signal(pid, signal.SIGKILL)
        return self._wait_for_exit(pid, 2)

    def _terminate_windows(self, pid: int, *, timeout_s: int) -> bool:
        # CTRL_BREAK_EVENT targets a console group, not a PID, and can interrupt the caller.
        try:
            self._subprocess_run(["taskkill", "/PID", str(pid), "/T", "/F"], check=False,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2)
        except subprocess.TimeoutExpired:
            return False
        return self._wait_for_exit(pid, 2)

    def _wait_for_exit(self, pid: int, timeout_s: int | float) -> bool:
        deadline = time.monotonic() + max(float(timeout_s), 0.0)
        while time.monotonic() < deadline:
            if not self._is_pid_running(pid):
                return True
            self._sleep(0.1)
        return not self._is_pid_running(pid)

    def _is_pid_running(self, pid: int) -> bool:
        if pid <= 0:
            return False
        owned_process = self._owned_process
        if owned_process is not None and getattr(owned_process, "pid", None) == pid:
            poll = getattr(owned_process, "poll", None)
            if callable(poll):
                try:
                    return poll() is None
                except OSError:
                    pass
        return process_is_running(pid, platform_name=self.platform_name)

    def _process_identity(self, pid: int) -> str | int | None:
        host_platform = _platform_name()
        if host_platform == "Windows" or self.platform_name == "Windows":
            return _windows_process_identity(pid)
        if self.platform_name == "Darwin":
            if (birth := _darwin_process_birth(pid)) is None:
                return None
            process_group, started_at_seconds, started_at_microseconds = birth
            return (f"darwin:{process_group}:{started_at_seconds}:" f"{started_at_microseconds}")
        try:
            process_group = os.getpgid(pid)
        except OSError:
            return None
        started_at = self._posix_process_started_at(pid)
        return f"{process_group}:{started_at}" if started_at else process_group

    def _posix_process_started_at(self, pid: int) -> str | None:
        if self.platform_name == "Linux":
            try:
                stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
            except OSError:
                return None
            closing_paren = stat.rfind(")")
            fields = stat[closing_paren + 2 :].split() if closing_paren >= 0 else []
            return fields[19] if len(fields) > 19 else None
        return None

    def _record_matches_process(self, state: dict[str, Any] | None, pid: int) -> bool:
        return self._process_identity_match(state, pid) == "match"

    def _process_identity_match(self, state: dict[str, Any] | None, pid: int,
        ) -> Literal["match", "mismatch", "unknown"]:
        if not state:
            return "mismatch"
        recorded = state.get("stable_identity")
        if recorded is None:
            recorded = state.get("identity")
        return self.process_identity_match(recorded, pid)

    def _read_state(self) -> dict[str, Any] | None:
        try:
            payload = json.loads(read_atomic_bytes(self.paths.state_path).decode("utf-8"))
        except (OSError, json.JSONDecodeError, ValueError):
            return None
        return cast(dict[str, Any], payload) if isinstance(payload, dict) else None

    def _write_state(self, payload: dict[str, Any]) -> None:
        self.paths.run_dir.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=f"{self.paths.state_path.name}.", suffix=".tmp",
            dir=self.paths.run_dir)
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, indent=2, ensure_ascii=False)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            replace_atomic(tmp_path, self.paths.state_path)
        finally:
            tmp_path.unlink(missing_ok=True)

    def _clear_state(self) -> None: self.paths.state_path.unlink(missing_ok=True)

def _platform_name() -> str:
    return 'Windows' if sys.platform.startswith('win') else 'Darwin' if sys.platform == 'darwin' else 'Linux'

def process_is_running(pid: int, *, platform_name: str | None = None) -> bool:
    if pid <= 0:
        return False
    host_platform = _platform_name()
    # On Windows signal 0 is CTRL_C_EVENT, not the harmless POSIX existence probe.
    if host_platform == "Windows" or platform_name == "Windows":
        return _windows_process_identity(pid) is not None
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except OSError:
        return False
    state: str | None = None
    if host_platform == "Linux":
        with suppress(OSError):
            stat_text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
            fields = stat_text[stat_text.rfind(")") + 2:].split() if ")" in stat_text else []
            state = fields[0] if fields else None
    elif host_platform == "Darwin":
        with suppress(OSError, subprocess.SubprocessError):
            result = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], check=False, capture_output=True, text=True, timeout=1)
            state = getattr(result, "stdout", "").strip()[:1].upper() or None
    return state != "Z"

def _as_int(value: object) -> int | None:
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        with suppress(ValueError):
            return int(value)
    return None

def _parse_darwin_identity(value: object) -> tuple[int, int, int] | None:
    if not isinstance(value, str) or (match := re.fullmatch(r"darwin:(\d+):(\d+):(\d+)", value)) is None:
        return None
    return int(match.group(1)), int(match.group(2)), int(match.group(3))

def process_identity_record(identity: str | int | None, *, lease: bool = False) -> dict[str, str | int | None]:
    if (darwin := _parse_darwin_identity(identity)) is None:
        return {"identity": identity}
    return {"identity": None if lease else darwin[0], "stable_identity": identity}

@lru_cache(maxsize=1)
def _darwin_proc_pidinfo() -> Any | None:
    if sys.platform != "darwin":
        return None
    try:
        proc_pidinfo = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True).proc_pidinfo
    except (AttributeError, OSError):
        return None
    proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
    proc_pidinfo.restype = ctypes.c_int
    return proc_pidinfo

def _darwin_process_birth(pid: int) -> tuple[int, int, int] | None:
    if (proc_pidinfo := _darwin_proc_pidinfo()) is None:
        return None
    # The size and offsets below come from macOS struct proc_bsdinfo in sys/proc_info.h.
    buffer = ctypes.create_string_buffer(136)
    try:
        written = proc_pidinfo(pid, 3, 0, buffer, len(buffer))
    except (OSError, ValueError):
        return None
    if written != len(buffer) or struct.unpack_from("=I", buffer, 12)[0] != pid:
        return None
    process_group = struct.unpack_from("=I", buffer, 100)[0]
    started_at_seconds = struct.unpack_from("=Q", buffer, 120)[0]
    started_at_microseconds = struct.unpack_from("=Q", buffer, 128)[0]
    return None if started_at_seconds <= 0 else (process_group, started_at_seconds, started_at_microseconds)

# Before Python 3.14 ctypes cached each pointer type globally. Defining this per poll leaks types.
class _FileTime(ctypes.Structure):
    _fields_ = [("low", ctypes.c_uint32), ("high", ctypes.c_uint32)]

    @property
    def value(self) -> int: return (int(self.high) << 32) | int(self.low)
_FILE_TIME_PTR = ctypes.POINTER(_FileTime)

@lru_cache(maxsize=1)
def _windows_kernel32() -> Any:
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.GetProcessTimes.argtypes = [wintypes.HANDLE, _FILE_TIME_PTR, _FILE_TIME_PTR, _FILE_TIME_PTR,
        _FILE_TIME_PTR]
    kernel32.GetProcessTimes.restype = wintypes.BOOL
    kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel32.GetExitCodeProcess.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    return kernel32

def _windows_process_identity(pid: int) -> str | None:
    if os.name != "nt":
        return None
    kernel32 = _windows_kernel32()
    if not (handle := kernel32.OpenProcess(4096, False, pid)):
        return None
    try:
        creation_time = _FileTime()
        exit_time = _FileTime()
        kernel_time = _FileTime()
        user_time = _FileTime()
        if not kernel32.GetProcessTimes(handle, ctypes.byref(creation_time), ctypes.byref(exit_time), ctypes.byref(kernel_time), ctypes.byref(user_time)):
            return None
        exit_code = wintypes.DWORD()
        return None if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)) or exit_code.value != 259 else str(creation_time.value)
    finally:
        kernel32.CloseHandle(handle)
