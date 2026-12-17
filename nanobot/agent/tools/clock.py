"""A turn-local clock and cancellable wait. Never consumes the session inbox."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

from nanobot.agent.tools.base import Tool
from nanobot.providers.codex_persistent import timestamp, utc_now


class ClockTool(Tool):
    _plugin_discoverable = False

    def __init__(self, inbox_empty: Callable[[], bool] | None = None) -> None:
        self.inbox_empty = inbox_empty

    @property
    def name(self) -> str:
        return "clock"

    @property
    def description(self) -> str:
        return (
            "Read the current UTC time. Optionally wait for up to sleep_seconds first; "
            "new input can wake the wait early. Does not schedule future work."
        )

    @property
    def parameters(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {"sleep_seconds": {"type": "integer", "minimum": 0, "maximum": 3600}},
            "additionalProperties": False,
        }

    async def execute(self, **kwargs: Any) -> str:
        loop = asyncio.get_running_loop()
        end = loop.time() + kwargs.get("sleep_seconds", 0)
        while (remaining := end - loop.time()) > 0:
            if self.inbox_empty is None:
                await asyncio.sleep(remaining)
                break
            if not self.inbox_empty():
                return f"Interrupted by pending input at {timestamp(utc_now())}"
            await asyncio.sleep(min(remaining, 1))
        return timestamp(utc_now())
