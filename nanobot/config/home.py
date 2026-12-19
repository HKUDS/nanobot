from pathlib import Path

_home_path: Path | None = None


def set_home_path(path: Path | None) -> None:
    global _home_path
    _home_path = path.expanduser().resolve() if path is not None else None


def get_selected_home_path() -> Path | None:
    return _home_path


def get_home_path() -> Path:
    return _home_path if _home_path is not None else Path.home() / ".nanobot"


def get_default_workspace() -> str:
    if _home_path is not None:
        return str(get_home_path() / "workspace")
    return "~/.nanobot/workspace"
