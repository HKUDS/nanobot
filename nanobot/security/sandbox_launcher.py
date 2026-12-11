"""Resolve sandbox launchers without trusting the agent's command search path."""

from __future__ import annotations

import os
import shutil
import stat
import sys
from contextlib import suppress
from pathlib import Path
from typing import Literal


class SandboxLauncherError(ValueError):
    def __init__(self, reason: str, *, launcher: str = ""):
        self.reason = reason
        self.launcher = launcher
        super().__init__(reason)


def supported_sandbox_backend() -> Literal["bwrap", "seatbelt"] | None:
    if sys.platform.startswith("linux"):
        return "bwrap"
    if sys.platform == "darwin":
        return "seatbelt"
    return None


def validate_trusted_posix_executable(
    candidate: Path,
    *,
    writable_roots: tuple[Path, ...] = (),
    max_symlinks: int = 40,
) -> Path:
    """Validate an absolute POSIX executable and every traversed path component.

    Walks every directory and symlink hop from ``candidate`` through any
    intermediate symlink targets to ``resolved`` so a symlink living inside an
    agent-writable or non-root-owned directory cannot redirect execution to a
    root-owned host binary.
    """
    if os.name != "posix":
        raise SandboxLauncherError("platform_unsupported")
    if not candidate.is_absolute():
        raise SandboxLauncherError("path_not_absolute")

    normalized_writable: list[Path] = []
    for raw_root in writable_roots:
        root = Path(os.path.expandvars(str(raw_root))).expanduser()
        if not root.is_absolute():
            continue
        logical = Path(os.path.abspath(root))
        if logical not in normalized_writable:
            normalized_writable.append(logical)
        with suppress(OSError, RuntimeError):
            resolved_root = root.resolve(strict=False)
            if resolved_root not in normalized_writable:
                normalized_writable.append(resolved_root)

    def _check_not_agent_writable(path: Path) -> None:
        logical = Path(os.path.abspath(path))
        if any(logical.is_relative_to(wroot) for wroot in normalized_writable):
            raise SandboxLauncherError("agent_writable")
        with suppress(OSError, RuntimeError):
            resolved_item = path.resolve(strict=False)
            if any(resolved_item.is_relative_to(wroot) for wroot in normalized_writable):
                raise SandboxLauncherError("agent_writable")

    def _check_trusted_entry(path: Path, info: os.stat_result) -> None:
        _check_not_agent_writable(path)
        if stat.S_ISLNK(info.st_mode):
            # Symlink mode bits are 0o777 on Linux/macOS; root ownership of the
            # link (and its already-validated parent directory) protects it while
            # preserving standard system symlinks such as /bin -> /usr/bin.
            if info.st_uid != 0:
                raise SandboxLauncherError("unprotected_installation")
            return
        if (
            info.st_uid != 0
            or (info.st_mode & (stat.S_IWGRP | stat.S_IWOTH))
            or (os.geteuid() != 0 and os.access(path, os.W_OK))
        ):
            raise SandboxLauncherError("unprotected_installation")

    try:
        resolved = candidate.resolve(strict=True)
        metadata = resolved.stat()
        if not stat.S_ISREG(metadata.st_mode) or not os.access(resolved, os.X_OK):
            raise SandboxLauncherError("not_executable")

        pending_parts = list(candidate.parts[1:])
        current = Path(candidate.anchor)
        _check_trusted_entry(current, current.lstat())
        symlinks_followed = 0

        while pending_parts:
            part = pending_parts.pop(0)
            if not part or part == ".":
                continue
            if part == "..":
                current = current.parent
                _check_trusted_entry(current, current.lstat())
                continue
            nxt = current / part
            info = nxt.lstat()
            _check_trusted_entry(nxt, info)
            if stat.S_ISLNK(info.st_mode):
                symlinks_followed += 1
                if symlinks_followed > max_symlinks:
                    raise SandboxLauncherError("path_unavailable")
                link_target = Path(os.readlink(nxt))
                if link_target.is_absolute():
                    current = Path(link_target.anchor)
                    _check_trusted_entry(current, current.lstat())
                    pending_parts = [*link_target.parts[1:], *pending_parts]
                else:
                    pending_parts = [*link_target.parts, *pending_parts]
            else:
                current = nxt

        for item in (resolved, *resolved.parents):
            _check_trusted_entry(item, item.lstat())
    except SandboxLauncherError:
        raise
    except (OSError, RuntimeError):
        raise SandboxLauncherError("path_unavailable") from None
    return resolved


def resolve_sandbox_launcher(
    backend: str, custom_path: str = "", *, writable_roots: tuple[Path, ...] = (),
) -> str:
    """Keep default lookup unchanged; explicit overrides require a protected install.

    A configured filename is not proof of provenance. The administrator must
    trust its publisher. Root ownership and non-writable ancestors prevent
    ordinary agent processes from replacing an override before confinement.
    """
    name = "bwrap" if backend == "bwrap" else "/usr/bin/sandbox-exec"
    if not custom_path:
        launcher = shutil.which(name, path=os.defpath)
        if launcher is None:
            raise SandboxLauncherError("launcher_missing", launcher=name)
        return str(Path(launcher).absolute())
    return str(
        validate_trusted_posix_executable(Path(custom_path), writable_roots=writable_roots)
    )
