"""Workspace path boundary helpers.

These helpers are application-level guards.  They make path decisions
consistent across tools, but they are not a replacement for an OS sandbox.
"""

from __future__ import annotations

import errno
import os
import stat
from collections.abc import Generator, Iterable
from contextlib import contextmanager
from pathlib import Path
from typing import IO, Any

WORKSPACE_BOUNDARY_NOTE = (
    " (this is a hard policy boundary, not a transient failure; "
    "do not retry with shell tricks or alternative tools, and ask "
    "the user how to proceed if the resource is genuinely required)"
)


class WorkspaceBoundaryError(PermissionError):
    """Raised when a requested path escapes an allowed workspace boundary."""


def resolve_path(path: str | Path, workspace: str | Path | None = None, *, strict: bool = False) -> Path:
    """Resolve *path*, interpreting relative paths against *workspace* when set."""
    candidate = Path(path).expanduser()
    if not candidate.is_absolute() and workspace is not None:
        candidate = Path(workspace).expanduser() / candidate
    return candidate.resolve(strict=strict)


def _resolve_logical_path(path: str | Path, workspace: str | Path | None = None) -> Path:
    candidate = Path(path).expanduser()
    if not candidate.is_absolute() and workspace is not None:
        candidate = Path(workspace).expanduser() / candidate
    return Path(os.path.abspath(candidate))


def _path_key(path: str | Path) -> str:
    return os.path.normcase(os.fspath(path))


def is_path_link(info: os.stat_result) -> bool:
    """Return True when *info* describes a symlink or Windows reparse point."""
    return stat.S_ISLNK(info.st_mode) or (
        os.name == "nt"
        and bool(
            getattr(info, "st_file_attributes", 0)
            & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
        )
    )


def _relative_parts_within_base(candidate: Path, base: Path) -> tuple[str, ...] | None:
    cand_abs = _resolve_logical_path(candidate)
    base_abs = _resolve_logical_path(base)
    try:
        return cand_abs.relative_to(base_abs).parts
    except ValueError:
        cand_key = _path_key(cand_abs)
        base_key = _path_key(base_abs)
        if cand_key == base_key:
            return ()
        prefix = base_key if base_key.endswith(os.sep) else base_key + os.sep
        if cand_key.startswith(prefix):
            tail = os.fspath(cand_abs)[len(prefix):]
            return Path(tail).parts
        return None


def _relative_parts_under_root(path: str | Path, root: str | Path) -> tuple[str, ...] | None:
    raw = Path(path).expanduser()
    base = Path(root).expanduser()
    resolved_root = base.resolve(strict=False)
    candidate = raw if raw.is_absolute() else base / raw
    parts = _relative_parts_within_base(candidate, base)
    if parts is not None:
        return parts
    if raw.is_absolute():
        return _relative_parts_within_base(candidate, resolved_root)
    return _relative_parts_within_base(resolved_root / raw, resolved_root)


def is_logically_within(path: str | Path, root: str | Path) -> bool:
    """Return True when *path* is lexically at or beneath *root* (or resolved *root*)."""
    try:
        return _relative_parts_under_root(path, root) is not None
    except (OSError, RuntimeError, TypeError, ValueError):
        return False


def require_link_free_within(
    path: str | Path,
    root: str | Path,
    *,
    allow_missing: bool = True,
    message: str | None = None,
) -> Path:
    """Validate that *path* stays within resolved *root* without traversing links.

    Symlinks above or at *root* itself are resolved first; every component beneath
    *root* is inspected with ``lstat`` to reject symlinks and Windows directory
    junctions/reparse points (including dangling links).
    """
    boundary_msg = (
        message
        or f"Path {path} is outside allowed directory {Path(root).expanduser()}"
        + WORKSPACE_BOUNDARY_NOTE
    )
    try:
        raw = Path(path).expanduser()
        resolved_root = Path(root).expanduser().resolve(strict=False)
        rel_parts = _relative_parts_under_root(raw, root)
    except (OSError, RuntimeError, TypeError, ValueError) as exc:
        raise WorkspaceBoundaryError(boundary_msg) from exc

    if rel_parts is None:
        raise WorkspaceBoundaryError(boundary_msg)

    if ".." in raw.parts:
        candidate = raw if raw.is_absolute() else Path(root).expanduser() / raw
        if not is_path_within(candidate, resolved_root):
            raise WorkspaceBoundaryError(boundary_msg)

    current = resolved_root
    for idx, part in enumerate(rel_parts):
        current = current / part
        try:
            info = current.lstat()
        except FileNotFoundError:
            if not allow_missing:
                raise
            current = current.joinpath(*rel_parts[idx + 1:])
            break
        except OSError as exc:
            raise WorkspaceBoundaryError(boundary_msg) from exc
        if is_path_link(info):
            raise WorkspaceBoundaryError(boundary_msg)
        if idx < len(rel_parts) - 1 and not stat.S_ISDIR(info.st_mode):
            raise WorkspaceBoundaryError(boundary_msg)

    if not is_path_within(current, resolved_root):
        raise WorkspaceBoundaryError(boundary_msg)
    return current


@contextmanager
def open_confined_file(
    path: str | Path,
    root: str | Path,
    mode: str = "rb",
    *,
    encoding: str | None = None,
    errors: str | None = None,
    create_parents: bool = False,
) -> Generator[IO[Any], None, None]:
    """Open a link-free regular file inside *root* using ``O_NOFOLLOW`` when supported."""
    if mode not in {"r", "rb", "w", "wb", "a", "ab"}:
        raise ValueError(f"Unsupported confined file mode: {mode}")
    writing = mode[0] in {"w", "a"}
    target = require_link_free_within(path, root, allow_missing=writing)
    if writing and create_parents:
        target.parent.mkdir(parents=True, exist_ok=True)
        target = require_link_free_within(target, root, allow_missing=True)

    if mode[0] == "r":
        flags = os.O_RDONLY
    elif mode[0] == "w":
        flags = os.O_WRONLY | os.O_CREAT
    else:
        flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND
    flags |= getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0)

    try:
        fd = os.open(target, flags, 0o666)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise WorkspaceBoundaryError(
                f"Path {path} traverses a link outside allowed directory {Path(root).expanduser()}"
                + WORKSPACE_BOUNDARY_NOTE
            ) from exc
        raise

    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode):
            raise WorkspaceBoundaryError(f"Path {path} is not a regular file")
        if mode[0] == "w":
            os.ftruncate(fd, 0)
    except BaseException:
        os.close(fd)
        raise

    fdopen_kwargs: dict[str, Any] = {}
    if "b" not in mode:
        if encoding is not None:
            fdopen_kwargs["encoding"] = encoding
        if errors is not None:
            fdopen_kwargs["errors"] = errors
    with os.fdopen(fd, mode, **fdopen_kwargs) as stream:
        yield stream


def read_confined_bytes(path: str | Path, root: str | Path) -> bytes:
    """Read a link-free regular file inside *root* as bytes."""
    with open_confined_file(path, root, "rb") as stream:
        return bytes(stream.read())


def read_confined_text(
    path: str | Path,
    root: str | Path,
    *,
    encoding: str = "utf-8",
    errors: str = "strict",
) -> str:
    """Read a link-free regular file inside *root* as text."""
    return read_confined_bytes(path, root).decode(encoding, errors=errors).replace("\r\n", "\n")


def write_confined_bytes(
    path: str | Path,
    root: str | Path,
    data: bytes,
    *,
    create_parents: bool = False,
) -> Path:
    """Write bytes to a link-free regular file inside *root*."""
    with open_confined_file(path, root, "wb", create_parents=create_parents) as stream:
        stream.write(data)
    return require_link_free_within(path, root, allow_missing=False)


def write_confined_text(
    path: str | Path,
    root: str | Path,
    content: str,
    *,
    encoding: str = "utf-8",
    create_parents: bool = False,
) -> Path:
    """Write text to a link-free regular file inside *root*."""
    return write_confined_bytes(
        path,
        root,
        content.encode(encoding),
        create_parents=create_parents,
    )


def append_confined_text(
    path: str | Path,
    root: str | Path,
    content: str,
    *,
    encoding: str = "utf-8",
    create_parents: bool = False,
) -> Path:
    """Append text to a link-free regular file inside *root*."""
    with open_confined_file(path, root, "ab", create_parents=create_parents) as stream:
        stream.write(content.encode(encoding))
    return require_link_free_within(path, root, allow_missing=False)


def is_path_within(path: str | Path, root: str | Path) -> bool:
    """Return True when *path* resolves to *root* or a descendant of *root*."""
    try:
        resolved_path = Path(path).expanduser().resolve(strict=False)
        resolved_root = Path(root).expanduser().resolve(strict=False)
        resolved_path.relative_to(resolved_root)
        return True
    except (OSError, RuntimeError, TypeError, ValueError):
        return False


def is_path_allowed(path: str | Path, roots: Iterable[str | Path]) -> bool:
    """Return True when *path* is inside any allowed root."""
    return any(is_path_within(path, root) for root in roots)


def _is_path_exactly_allowed(
    logical_path: Path,
    resolved_path: Path,
    files: Iterable[str | Path],
) -> bool:
    logical_key = _path_key(logical_path)
    if _path_key(resolved_path) != logical_key:
        return False
    for file in files:
        try:
            allowed_file = _resolve_logical_path(file)
        except (OSError, RuntimeError, TypeError, ValueError):
            continue
        if _path_key(allowed_file) == logical_key:
            # A missing file can be created, but an exact file grant cannot
            # become a directory grant if the path now refers to a directory.
            return not resolved_path.is_dir()
    return False


def require_path_within(
    path: str | Path,
    root: str | Path,
    *,
    message: str | None = None,
) -> Path:
    """Resolve *path* and require it to be inside *root*."""
    resolved = Path(path).expanduser().resolve(strict=False)
    if not is_path_within(resolved, root):
        raise WorkspaceBoundaryError(
            message
            or f"Path {path} is outside allowed directory {Path(root).expanduser()}"
            + WORKSPACE_BOUNDARY_NOTE
        )
    return resolved


def resolve_allowed_path(
    path: str | Path,
    *,
    workspace: str | Path | None = None,
    allowed_root: str | Path | None = None,
    extra_allowed_roots: Iterable[str | Path] | None = None,
    extra_allowed_files: Iterable[str | Path] | None = None,
    strict: bool = False,
    enforce_boundary: bool = False,
) -> Path:
    """Resolve a path and enforce containment in allowed roots when configured."""
    resolved = resolve_path(path, workspace, strict=False)
    files = list(extra_allowed_files or [])
    if allowed_root is None and not files and not enforce_boundary:
        return resolve_path(path, workspace, strict=strict) if strict else resolved

    roots: list[str | Path] = []
    if allowed_root is not None:
        roots.append(allowed_root)
    roots.extend(extra_allowed_roots or [])
    exact_allowed = bool(files) and _is_path_exactly_allowed(
        _resolve_logical_path(path, workspace),
        resolved,
        files,
    )
    if not is_path_allowed(resolved, roots) and not exact_allowed:
        boundary = Path(allowed_root).expanduser() if allowed_root is not None else "allowed files"
        raise WorkspaceBoundaryError(
            f"Path {path} is outside allowed directory {boundary}"
            + WORKSPACE_BOUNDARY_NOTE
        )
    if strict:
        return resolve_path(path, workspace, strict=True)
    return resolved
