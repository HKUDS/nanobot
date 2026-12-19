from __future__ import annotations

from contextlib import suppress
from pathlib import Path

from nanobot.utils.helpers import truncate_text

WORKSPACE_PROMPT_MAX_CHARS = 32_000


def workspace_prompt_file(workspace: Path, name: str) -> Path:
    return workspace / "prompts" / f"{name}.md"


def load_workspace_prompt_override(
    path: Path,
    *,
    max_chars: int = WORKSPACE_PROMPT_MAX_CHARS,
) -> tuple[str | None, int]:
    with suppress(OSError, UnicodeDecodeError):
        text = path.read_text(encoding="utf-8").rstrip()
        if text:
            original_chars = len(text)
            return truncate_text(text, max_chars), original_chars
    return None, 0


def has_workspace_prompt_override(path: Path) -> bool:
    text, _original_chars = load_workspace_prompt_override(path)
    return text is not None


def initialize_workspace_prompt(path: Path, default_prompt: str) -> bool:
    try:
        if path.exists() and (
            not path.is_file() or bool(path.read_text(encoding="utf-8").strip())
        ):
            return False
    except (OSError, UnicodeDecodeError):
        return False

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(default_prompt + "\n", encoding="utf-8")
    return True
