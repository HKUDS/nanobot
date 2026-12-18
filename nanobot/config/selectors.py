"""Named-home launch selectors, independent of config contents and live PID state."""

import json
from pathlib import Path
from typing import cast

from nanobot.utils.atomic_file import atomic_write_text, read_atomic_bytes

_BINDING = "gateway-selectors.json"


class HomeSelectorMismatchError(ValueError):
    """Another launch owns the selected home."""


def require_home_selectors(
    home: Path, config: Path | str, workspace: str | None, live: tuple[str | None, str | None],
) -> None:
    live_config, live_workspace = live
    if Path(config) != Path(live_config or home / "config.json") or workspace != live_workspace:
        raise HomeSelectorMismatchError("This home is running with different settings. Stop its gateway first.")


def resolve_home_selectors(
    home: Path | None, config: str | None, workspace: str | None, *, live: tuple[str | None, str | None] | None = None,
) -> tuple[str | None, str | None]:
    """Overlay each launch flag on this home's last ready gateway; leave legacy selectors alone."""
    if home is None:
        return config, workspace

    path = home / _BINDING
    reset = f"To reset this home's selectors, stop its gateway and remove {path}."
    saved_config, saved_workspace = live if live is not None else _read_binding(path, reset)
    config = str(Path(config).expanduser().resolve()) if config else saved_config
    workspace = str(Path(workspace).expanduser().resolve()) if workspace else saved_workspace
    if live is not None:
        config = config or str(home / "config.json")
        require_home_selectors(home, config, workspace, live)
    if saved_config and config and Path(config) == Path(saved_config):
        retained = Path(saved_config)
        if retained != home / "config.json" and not retained.is_file():
            raise ValueError(f"Config file not found: {retained}. Restore it or supply --config. {reset}")
    return config, workspace


def _read_binding(path: Path, reset: str) -> tuple[str | None, str | None]:
    def absolute_or_none(value: object) -> str | None:
        if value is None or (isinstance(value, str) and Path(value).is_absolute()):
            return value
        raise ValueError("expected an absolute path or null")

    try:
        saved: object = json.loads(read_atomic_bytes(path))
        if not isinstance(saved, dict):
            raise ValueError("expected a selector record")
        record = cast(dict[str, object], saved)
        if record.keys() != {"config", "workspace"}:
            raise ValueError("expected config and workspace selectors")
        return absolute_or_none(record["config"]), absolute_or_none(record["workspace"])
    except FileNotFoundError:
        return None, None
    except (ValueError, OSError) as exc:
        raise ValueError(f"Cannot read gateway selectors at {path}. {reset}") from exc


def remember_home_selectors(home: Path, config: Path, workspace: str | None) -> None:
    """Publish the ready owner's resolved selectors, never its config or runtime settings."""
    path = home / _BINDING
    custom_config = str(config) if config != home / "config.json" else None
    if custom_config is not None or workspace is not None or path.exists():
        atomic_write_text(path, json.dumps({"config": custom_config, "workspace": workspace}) + "\n")
