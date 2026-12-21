from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from typing import Any

from nanobot.agent.execution_policy import ExecutionControlError
from nanobot.bus.events import InboundMessage


@dataclass
class PendingInputs:
    queue: asyncio.Queue[InboundMessage]
    prepare: Callable[[InboundMessage], Awaitable[dict[str, Any] | None]]
    consume: Callable[[Iterable[InboundMessage]], None] | None = None
    turn_only: list[dict[str, Any]] | None = None

    async def drain(self) -> list[dict[str, Any]]:
        pending = [self.queue.get_nowait() for _ in range(self.queue.qsize())]

        consumed = 0
        try:
            converted: list[dict[str, Any]] = []
            for message in pending:
                row = await self.prepare(message)
                if row is None:
                    break
                converted.append(row)
            if self.consume is not None:
                try:
                    self.consume(pending[:len(converted)])
                except Exception as exc:
                    raise ExecutionControlError("could not accept consumed inputs") from exc
            consumed = len(converted)
            if self.turn_only:
                converted.extend(self.turn_only)
                self.turn_only.clear()
            return converted
        finally:
            unconsumed = pending[consumed:]
            if unconsumed:
                later = [self.queue.get_nowait() for _ in range(self.queue.qsize())]
                for message in [*unconsumed, *later]:
                    self.queue.put_nowait(message)

    async def wait_at_terminal(self) -> list[dict[str, Any]]:
        return await self.drain()
