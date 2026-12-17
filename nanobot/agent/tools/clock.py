"""Read UTC or wait without consuming the session inbox."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.context import ToolContext, current_request_context


class ClockTool(Tool):
    @classmethod
    def enabled(cls, ctx: ToolContext) -> bool:
        return ctx.config.clock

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
        ctx = current_request_context()
        inbox_empty = ctx.inbox_empty if ctx else None
        loop = asyncio.get_running_loop()
        end = loop.time() + kwargs.get("sleep_seconds", 0)
        prefix = ""
        while (remaining := end - loop.time()) > 0:
            if inbox_empty is not None and not inbox_empty():
                prefix = "Interrupted by pending input at "
                break
            await asyncio.sleep(min(remaining, 1) if inbox_empty is not None else remaining)
        return prefix + datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
