from __future__ import annotations

import ctypes
import re
import uuid
from ctypes import wintypes
from functools import lru_cache
from typing import Any

from nanobot.utils.windows_security import SecurityAttributes, account_security


@lru_cache(maxsize=1)
def _kernel32() -> Any:
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateEventW.argtypes = [
        ctypes.POINTER(SecurityAttributes), wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR,
    ]
    kernel.CreateEventW.restype = wintypes.HANDLE
    kernel.OpenEventW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.OpenEventW.restype = wintypes.HANDLE
    kernel.SetEvent.argtypes = [wintypes.HANDLE]
    kernel.SetEvent.restype = wintypes.BOOL
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL
    return kernel


def _event_name(pid: int, identity: str, token: str) -> str:
    return rf"Local\nanobot-gateway-stop-{pid}-{identity}-{token}"


class WindowsShutdownEvent:
    """Own one latched signal; close only after the native waiter has drained."""

    def __init__(self, pid: int, identity: str) -> None:
        self.token = uuid.uuid4().hex
        kernel = _kernel32()
        with account_security("O:{sid}D:P(A;;GA;;;{sid})") as security:
            ctypes.set_last_error(0)
            handle = kernel.CreateEventW(
                ctypes.byref(security), True, False, _event_name(pid, identity, self.token),
            )
            error = ctypes.get_last_error()
        if not handle:
            raise ctypes.WinError(error)
        if error == 183:  # ERROR_ALREADY_EXISTS: the requested DACL was not applied.
            kernel.CloseHandle(handle)
            raise OSError("Gateway shutdown event already exists")
        self._handle: int | None = int(handle)

    def wait(self) -> None:
        """Block a worker, never the event loop; signal() also wakes cancellation."""
        if _kernel32().WaitForSingleObject(self._handle, 0xFFFFFFFF) != 0:
            raise ctypes.WinError()

    def signal(self) -> None:
        if not _kernel32().SetEvent(self._handle):
            raise ctypes.WinError()

    def close(self) -> None:
        if self._handle is not None:
            _kernel32().CloseHandle(self._handle)
            self._handle = None


def request_windows_shutdown(pid: int, identity: str, token: object) -> bool:
    """Signal only a validated token in this exact process-birth namespace."""
    if not isinstance(token, str) or re.fullmatch(r"[0-9a-f]{32}", token) is None:
        return False
    kernel = _kernel32()
    handle = kernel.OpenEventW(0x0002, False, _event_name(pid, identity, token))
    if not handle:
        error = ctypes.get_last_error()
        if error == 2:  # The process exited, or never published this event.
            return False
        raise ctypes.WinError(error)
    try:
        if not kernel.SetEvent(handle):
            raise ctypes.WinError()
        return True
    finally:
        kernel.CloseHandle(handle)
