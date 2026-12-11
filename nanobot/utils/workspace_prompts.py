from __future__ import annotations

import stat
from contextlib import suppress
from pathlib import Path

from nanobot.security.workspace_policy import (
    WorkspaceBoundaryError,
    is_path_link,
    read_confined_text,
    require_link_free_within,
    write_confined_text,
)
from nanobot.utils.helpers import truncate_text

WORKSPACE_PROMPT_MAX_CHARS = 32_000


def workspace_prompt_file(workspace: Path, name: str) -> Path:
    """Return the conventional path for a named workspace prompt override."""
    return workspace / "prompts" / f"{name}.md"


def _prompt_root(path: Path, workspace: Path | None) -> Path:
    return workspace if workspace is not None else path.parent.parent


def load_workspace_prompt_override(
    path: Path,
    *,
    max_chars: int = WORKSPACE_PROMPT_MAX_CHARS,
    workspace: Path | None = None,
) -> tuple[str | None, int]:
    """Load and cap a non-empty UTF-8 prompt override.

    Returns the loaded text and its original length. Missing, unreadable, and
    empty files return ``(None, 0)`` so callers can fall back to their default.
    """
    root = _prompt_root(path, workspace)
    with suppress(OSError, UnicodeDecodeError):
        text = read_confined_text(path, root).rstrip()
        if text:
            original_chars = len(text)
            return truncate_text(text, max_chars), original_chars
    return None, 0


def has_workspace_prompt_override(path: Path, *, workspace: Path | None = None) -> bool:
    """Return whether a path contains a non-empty workspace prompt override."""
    text, _original_chars = load_workspace_prompt_override(path, workspace=workspace)
    return text is not None


def initialize_workspace_prompt(
    path: Path,
    default_prompt: str,
    *,
    workspace: Path | None = None,
) -> bool:
    """Create a default prompt copy when the target is missing or empty.

    Returns ``False`` without overwriting a non-empty file, non-file path, or
    path whose current state cannot be read safely.
    """
    root = _prompt_root(path, workspace)
    try:
        target = require_link_free_within(path, root, allow_missing=True)
    except WorkspaceBoundaryError:
        return False

    try:
        info = target.lstat()
    except FileNotFoundError:
        info = None
    except OSError:
        return False

    if info is not None:
        if is_path_link(info) or not stat.S_ISREG(info.st_mode):
            return False
        try:
            if read_confined_text(target, root).strip():
                return False
        except (OSError, UnicodeDecodeError):
            return False

    try:
        write_confined_text(target, root, default_prompt + "\n", create_parents=True)
    except WorkspaceBoundaryError:
        return False
    return True
