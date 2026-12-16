"""Run-local FIFO input batches and bounded terminal waits."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from typing import Any

from nanobot.agent.execution_policy import ExecutionControlError
from nanobot.bus.events import INBOUND_META_SEPARATE_TURN, InboundMessage


@dataclass
class PendingInputs:
    """Consume only a prepared prefix; leave independent turns to the session worker."""

    queue: asyncio.Queue[InboundMessage]
    prepare: Callable[[InboundMessage], Awaitable[dict[str, Any] | None]]
    consume: Callable[[Iterable[InboundMessage]], None] | None = None

    async def drain(self) -> list[dict[str, Any]]:
        # Fix the boundary before preparation can await; later arrivals belong
        # to the next model step even if they arrive during context resolution.
        pending = [self.queue.get_nowait() for _ in range(self.queue.qsize())]

        consumed = 0
        try:
            converted: list[dict[str, Any]] = []
            for message in pending:
                # Leave independent turns on the ordinary FIFO, including during terminal drain.
                if message.metadata.get(INBOUND_META_SEPARATE_TURN):
                    break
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
            return converted
        finally:
            # Conversion or authorization failure returns the entire snapshot.
            # A FIFO barrier returns the unconsumed suffix ahead of later inputs.
            unconsumed = pending[consumed:]
            if unconsumed:
                later = [self.queue.get_nowait() for _ in range(self.queue.qsize())]
                for message in [*unconsumed, *later]:
                    self.queue.put_nowait(message)

    async def wait_at_terminal(self) -> list[dict[str, Any]]:
        return await self.drain()
