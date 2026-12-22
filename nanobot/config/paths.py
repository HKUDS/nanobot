from __future__ import annotations

from pathlib import Path

from nanobot.config.home import get_home_path, get_selected_home_path
from nanobot.utils.file_io import ensure_dir

MEMORY_JOURNAL_PATH = Path("memory/history.jsonl")
MEMORY_CURSOR_PATH = Path("memory/.cursor")
DREAM_CURSOR_PATH = Path("memory/.dream_cursor")


def get_config_path() -> Path:
    from nanobot.config.loader import get_config_path as _loader_get_config_path
    return _loader_get_config_path()


def resolve_data_dir(config_path: Path | None = None) -> Path:
    return get_selected_home_path() or (config_path or get_config_path()).parent


def get_data_dir(config_path: Path | None = None) -> Path:
    return ensure_dir(resolve_data_dir(config_path))


def get_runtime_subdir(name: str) -> Path:
    return ensure_dir(get_data_dir() / name)


def get_media_dir(channel: str | None = None) -> Path:
    base = get_runtime_subdir("media")
    return ensure_dir(base / channel) if channel else base


def get_media_root(data_dir: Path | None = None) -> Path:
    """Return the media read root without creating storage directories."""
    root = data_dir if data_dir is not None else get_config_path().parent
    return root.expanduser().resolve(strict=False) / "media"


def get_cron_dir() -> Path:
    return get_runtime_subdir("cron")


def get_webui_dir() -> Path:
    return get_runtime_subdir("webui")


def get_workspace_path(workspace: str | Path | None = None) -> Path:
    path = Path(workspace).expanduser() if workspace else get_home_path() / "workspace"
    return ensure_dir(path)


def get_shared_skills_dir() -> Path:
    return Path.home().resolve() / ".agents" / "skills"


def is_default_workspace(workspace: str | Path | None) -> bool:
    current = Path(workspace).expanduser() if workspace is not None else get_home_path() / "workspace"
    default = get_home_path() / "workspace"
    return current.resolve(strict=False) == default.resolve(strict=False)


def get_cli_history_path() -> Path:
    return get_home_path() / "history" / "cli_history"
