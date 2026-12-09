"""Create Windows objects with permissions for the account, not the token's default owner."""

from __future__ import annotations

import ctypes
from collections.abc import Generator
from contextlib import contextmanager
from ctypes import wintypes
from pathlib import Path


class SecurityAttributes(ctypes.Structure):
    _fields_ = [
        ("length", wintypes.DWORD),
        ("descriptor", wintypes.LPVOID),
        ("inherit", wintypes.BOOL),
    ]


@contextmanager
def account_security(template: str) -> Generator[SecurityAttributes]:
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    security = ctypes.WinDLL("advapi32", use_last_error=True)
    ptr, word = wintypes.LPVOID, wintypes.DWORD
    kernel.LocalFree.argtypes = [ptr]
    kernel.LocalFree.restype = ptr
    security.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ptr, word, ctypes.POINTER(word)]
    security.ConvertSidToStringSidW.argtypes = [ptr, ctypes.POINTER(wintypes.LPWSTR)]
    security.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [
        wintypes.LPCWSTR, word, ctypes.POINTER(ptr), ctypes.POINTER(word),
    ]
    token = wintypes.HANDLE(-4)  # GetCurrentProcessToken() pseudo-handle; no CloseHandle.
    size = word()
    security.GetTokenInformation(token, 1, None, 0, ctypes.byref(size))  # TokenUser
    if not size.value:
        raise ctypes.WinError(ctypes.get_last_error())
    user = ctypes.create_string_buffer(size.value)
    if not security.GetTokenInformation(token, 1, user, len(user), ctypes.byref(size)):
        raise ctypes.WinError(ctypes.get_last_error())
    sid = ctypes.cast(user, ctypes.POINTER(ptr))[0]
    sid_text, descriptor = wintypes.LPWSTR(), ptr()
    try:
        if not security.ConvertSidToStringSidW(sid, ctypes.byref(sid_text)):
            raise ctypes.WinError(ctypes.get_last_error())
        if not security.ConvertStringSecurityDescriptorToSecurityDescriptorW(
            template.format(sid=sid_text.value), 1, ctypes.byref(descriptor), None,
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        yield SecurityAttributes(ctypes.sizeof(SecurityAttributes), descriptor, False)
    finally:
        if descriptor:
            kernel.LocalFree(descriptor)
        if sid_text:
            kernel.LocalFree(sid_text)


def create_account_directory(path: Path) -> None:
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateDirectoryW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(SecurityAttributes)]
    # Like mkdir(0o700), but inherited file/directory ACEs name the actual user even under UAC.
    with account_security("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{sid})") as security:
        if not kernel.CreateDirectoryW(str(path), ctypes.byref(security)):
            error = ctypes.get_last_error()
            if error != 183 or not path.is_dir():  # ERROR_ALREADY_EXISTS from a concurrent creator
                raise ctypes.WinError(error)
