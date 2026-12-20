"""Short-lived executable availability for catalog display, never for running commands."""

import os
import shutil
from threading import Lock
from time import monotonic

_TTL_SECONDS = 60
_MAX_ENTRIES = 512
_lock = Lock()
_entries: dict[tuple[str, str, str | None, str | None, str | None], tuple[float, bool]] = {}


def catalog_command_available(command: str) -> bool:
    try:
        cwd = os.getcwd()
    except FileNotFoundError:
        return shutil.which(command) is not None
    key = (command, cwd, os.getenv("PATH"), os.getenv("PATHEXT"), os.getenv("NoDefaultCurrentDirectoryInExePath"))
    with _lock:
        cached = _entries.get(key)
        if cached is not None and monotonic() < cached[0]:
            return cached[1]
        available = shutil.which(command) is not None
        if key not in _entries and len(_entries) >= _MAX_ENTRIES:
            del _entries[next(iter(_entries))]
        _entries[key] = monotonic() + _TTL_SECONDS, available
        return available


def invalidate_catalog_commands() -> None:
    with _lock:
        _entries.clear()
