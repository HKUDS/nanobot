from __future__ import annotations

import errno
import hashlib
import os
import sys
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import BinaryIO

from nanobot.utils.atomic_file import io_path


class InstallationBusyError(RuntimeError):
    pass


@dataclass(frozen=True)
class FileLease:
    _handle: BinaryIO = field(repr=False)

    @contextmanager
    def inherit_for_exec(self) -> Generator[None]:
        if os.name != "posix":
            raise OSError("Lease inheritance requires a POSIX exec handoff")
        descriptor = self._handle.fileno()
        original = os.get_inheritable(descriptor)
        os.set_inheritable(descriptor, True)
        try:
            yield
        finally:
            os.set_inheritable(descriptor, original)


def installation_id(environment: str | Path | None = None) -> str:
    return hashlib.sha256(os.fsencode(Path(environment or sys.prefix).resolve())).hexdigest()[:32]


def installation_state_dir(environment: str | Path | None = None) -> Path:
    return Path.home() / ".nanobot" / "updates" / installation_id(environment)


def pending_update_path(environment: str | Path | None = None) -> Path:
    return Path.home() / ".nanobot" / "run" / f"update-{installation_id(environment)[:16]}.pending"


def _lock_windows(handle: BinaryIO, *, exclusive: bool) -> None:
    import ctypes
    import msvcrt
    from ctypes import wintypes

    class Overlapped(ctypes.Structure):
        _fields_ = [
            ("Internal", ctypes.c_size_t), ("InternalHigh", ctypes.c_size_t),
            ("Offset", wintypes.DWORD), ("OffsetHigh", wintypes.DWORD),
            ("hEvent", wintypes.HANDLE),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    lock = kernel.LockFileEx
    lock.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD,
                     wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(Overlapped)]
    lock.restype = wintypes.BOOL
    overlap = Overlapped()
    if not lock(msvcrt.get_osfhandle(handle.fileno()), 1 | (2 if exclusive else 0),
                0, 1, 0, ctypes.byref(overlap)):
        code = ctypes.get_last_error()
        if code in {32, 33}:
            raise BlockingIOError(errno.EAGAIN, "Installation is in use")
        raise ctypes.WinError(code)


def ensure_lock_directory(directory: Path) -> None:
    directory = io_path(directory)
    if sys.platform != "win32":
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    elif not directory.is_dir():
        from nanobot.utils.windows_security import create_account_directory

        directory.parent.mkdir(parents=True, exist_ok=True)
        create_account_directory(directory)


@contextmanager
def file_access(path: Path, *, exclusive: bool) -> Generator[FileLease]:
    ensure_lock_directory(path.parent)
    path = io_path(path)
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(descriptor, "a+b") as handle:
        try:
            if sys.platform == "win32":
                _lock_windows(handle, exclusive=exclusive)
            else:
                import fcntl

                fcntl.flock(handle, (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno in {errno.EAGAIN, errno.EACCES}:
                raise BlockingIOError(errno.EAGAIN, "The file lease is held") from exc
            raise
        yield FileLease(handle)


@contextmanager
def installation_access(*, updating: bool = False, allow_incomplete: bool = False,
                        environment: str | Path | None = None) -> Generator[FileLease]:
    acquired = False
    try:
        with file_access(installation_state_dir(environment) / "runtime.lock", exclusive=updating) as lease:
            acquired = True
            if not updating and not allow_incomplete and io_path(pending_update_path(environment)).exists():
                raise InstallationBusyError(
                    "A previous update did not finish. Check its saved update state at "
                    f"{installation_state_dir(environment)} before repairing this installation. "
                    "Do not start a different update. No automatic rollback was performed."
                )
            yield lease
    except PermissionError as exc:
        if not acquired and sys.platform == "win32":
            exc.add_note(
                f"Check permissions on {installation_state_dir(environment)} and runtime.lock. "
                "If an elevated service created them, have an administrator grant this Windows "
                "account access to the existing directory and lock file. Do not delete the lock."
            )
        raise
    except BlockingIOError as exc:
        if not acquired:
            message = (
                "This installation is in use. Stop its nanobot gateways and clients before updating; "
                "no processes were stopped and no package files were changed."
                if updating else
                "This installation is being updated. Wait for the update to finish before starting nanobot."
            )
            raise InstallationBusyError(message) from exc
        raise
