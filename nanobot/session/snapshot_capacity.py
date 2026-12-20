"""Size the transcript cache once, using memory limits rather than free RAM."""

from __future__ import annotations

import os
import re
import sys
from collections.abc import Iterator
from functools import cache
from pathlib import Path, PurePosixPath


def _physical_memory() -> int | None:
    if sys.platform == "win32":
        import ctypes

        kib = ctypes.c_ulonglong()
        if ctypes.windll.kernel32.GetPhysicallyInstalledSystemMemory(ctypes.byref(kib)):
            return kib.value * 1024
    else:
        try:
            pages = os.sysconf("SC_PHYS_PAGES")
            size = os.sysconf("SC_PAGE_SIZE")
            if pages > 0 and size > 0:
                return pages * size
        except (OSError, ValueError):
            pass
    return None


def _cgroup_limits(proc: Path) -> Iterator[int]:
    try:
        memberships = (proc / "cgroup").read_text(errors="surrogateescape").splitlines()
        mounts = (proc / "mountinfo").read_text(errors="surrogateescape").splitlines()
    except OSError:
        return

    groups: dict[str, PurePosixPath] = {}
    for entry in memberships:
        fields = entry.split(":", 2)
        if len(fields) != 3 or not fields[2].startswith("/"):
            continue
        _, controllers, group = fields
        if not controllers or "memory" in controllers.split(","):
            groups["cgroup" if controllers else "cgroup2"] = PurePosixPath(group)

    for entry in mounts:
        mount, fs = entry.split(" - ", 1)
        kind, _, options = fs.split()
        if kind not in groups or (kind == "cgroup" and "memory" not in options.split(",")):
            continue
        root, point = (re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), field)
                       for field in mount.split()[3:5])
        base = Path(point)
        group = groups[kind]
        # A private cgroup namespace can report '/' for a mounted subtree.
        relative = group.relative_to(root) if group.is_relative_to(root) else group.relative_to("/")
        directory = base if ".." in relative.parts else base.joinpath(*relative.parts)
        filename = "memory.max" if kind == "cgroup2" else "memory.limit_in_bytes"
        while True:
            try:
                limit = int((directory / filename).read_bytes())
                if limit >= 0:
                    yield limit
            except (OSError, ValueError):  # Includes cgroup v2's unlimited 'max'.
                pass
            if directory == base:
                break
            directory = directory.parent


@cache
def snapshot_capacity() -> int:
    physical = _physical_memory()
    limits = list(_cgroup_limits(Path("/proc/self"))) if sys.platform == "linux" else []
    if physical is not None:
        limits.append(physical)
    if not limits:
        return 128
    return max(1, min(128, min(limits) * 12 // (1 << 30)))
