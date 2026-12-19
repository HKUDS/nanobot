from __future__ import annotations

import errno
import os
import uuid
from collections.abc import Iterable
from contextlib import suppress
from pathlib import Path
from typing import BinaryIO


def io_path(path: Path) -> Path:
    if os.name != "nt":
        return path
    name = str(path)
    if name.startswith(("\\\\?\\", "\\\\.\\")):
        return path
    name = os.path.abspath(name)
    if name.startswith("\\\\"):
        return Path("\\\\?\\UNC\\" + name[2:])
    return Path("\\\\?\\" + name)


def _open_snapshot(path: Path) -> BinaryIO:
    if os.name != "nt":
        return path.open("rb")
    import ctypes
    import msvcrt
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                       wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    close = kernel.CloseHandle
    close.argtypes = [wintypes.HANDLE]
    close.restype = wintypes.BOOL
    # Python's open omits FILE_SHARE_DELETE (4), so even a status poll can block replacement.
    handle = create(str(io_path(path)), 0x80000000, 1 | 2 | 4, None, 3, 0x80, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        descriptor = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        close(handle)
        raise
    return os.fdopen(descriptor, "rb")


def replace_atomic(source: Path, destination: Path) -> None:
    if os.name != "nt":
        os.replace(source, destination)
        return
    source, destination = io_path(source), io_path(destination)
    import ctypes
    from ctypes import wintypes

    class RenameInfo(ctypes.Structure):
        _fields_ = [("Flags", wintypes.DWORD), ("RootDirectory", wintypes.HANDLE),
                    ("FileNameLength", wintypes.DWORD), ("FileName", wintypes.WCHAR * 1)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                       wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    rename = kernel.SetFileInformationByHandle
    rename.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
    rename.restype = wintypes.BOOL
    close = kernel.CloseHandle
    close.argtypes = [wintypes.HANDLE]
    close.restype = wintypes.BOOL
    handle = create(str(source), 0x10000 | 0x100000, 1 | 2 | 4, None, 3, 0x80, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    unsupported = False
    try:
        name = str(destination).encode("utf-16-le")
        buffer = ctypes.create_string_buffer(ctypes.sizeof(RenameInfo) + len(name))
        info = RenameInfo.from_buffer(buffer)
        info.Flags = 1 | 2
        info.FileNameLength = len(name)
        ctypes.memmove(ctypes.addressof(buffer) + RenameInfo.FileName.offset, name, len(name))
        # Unlike FileRenameInfoEx (22) with POSIX semantics, os.replace can reject an open
        # destination even when every reader shares DELETE.
        if not rename(handle, 22, buffer, len(buffer)):
            error = ctypes.get_last_error()
            if error not in (1, 50, 87):
                raise ctypes.WinError(error)
            unsupported = True
    finally:
        close(handle)
    if unsupported:
        os.replace(source, destination)


def read_atomic_bytes(path: Path, *, max_bytes: int = -1) -> bytes:
    with _open_snapshot(path) as stream:
        return stream.read(max_bytes)


def _fsync_directory_after_replace(directory: Path) -> None:
    with suppress(PermissionError):
        fd = os.open(str(directory), os.O_RDONLY)
        try:
            try:
                os.fsync(fd)
            except OSError as exc:
                if exc.errno != errno.EINVAL:
                    raise
        finally:
            os.close(fd)


def atomic_write_text(path: Path, content: str) -> None:
    path = io_path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with open(tmp, "x", encoding="utf-8", newline="") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        replace_atomic(tmp, path)
        _fsync_directory_after_replace(path.parent)
    finally:
        tmp.unlink(missing_ok=True)


def atomic_write_lines(path: Path, lines: Iterable[str], *, fsync: bool = True) -> None:
    path = io_path(path)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with open(tmp, "x", encoding="utf-8", newline="\n") as handle:
            for line in lines:
                handle.write(line if line.endswith("\n") else f"{line}\n")
            if fsync:
                handle.flush()
                os.fsync(handle.fileno())
        replace_atomic(tmp, path)
        if fsync:
            _fsync_directory_after_replace(path.parent)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)
