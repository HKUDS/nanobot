from __future__ import annotations

from collections.abc import Awaitable, Callable
from pathlib import Path

from watchfiles import Change, awatch  # pyright: ignore[reportUnknownVariableType]


async def watch_config_file(config_path: Path, on_change: Callable[[], Awaitable[None] | None]) -> None:
    """Notify ``on_change`` after the configured file changes."""
    target = config_path.resolve(strict=False)

    def is_config_file(change: Change, changed_path: str) -> bool:
        return change != Change.deleted and Path(changed_path).resolve(strict=False) == target

    async for _changes in awatch(
        target.parent,
        watch_filter=is_config_file,
        recursive=False,
    ):
        applied = on_change()
        if applied is not None:
            await applied
