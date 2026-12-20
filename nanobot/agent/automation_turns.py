from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass

from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.triggers.local_session_turns import local_trigger


class AutomationTurnError(RuntimeError):
    """Raised when an automation turn reaches the agent and finishes with an error."""


@dataclass
class _PendingTurn:
    session_key: str
    trigger_id: str
    future: asyncio.Future[OutboundMessage | None]


def _delivery_id(msg: InboundMessage) -> str | None:
    trigger = local_trigger(msg.metadata)
    key = trigger.get("delivery_id") if trigger else None
    return key if isinstance(key, str) and key else None


class AutomationTurnCoordinator:
    """Track local triggers waiting for a reply in their bound session."""

    def __init__(self, *, enqueue: Callable[[InboundMessage], Awaitable[None]]) -> None:
        self._enqueue = enqueue
        self._pending: dict[str, _PendingTurn] = {}

    def owns_turn(self, msg: InboundMessage) -> bool:
        return _delivery_id(msg) is not None

    def should_defer(self, msg: InboundMessage) -> bool:
        return local_trigger(msg.metadata) is not None

    async def submit(self, msg: InboundMessage) -> OutboundMessage | None:
        trigger = local_trigger(msg.metadata)
        if trigger is None:
            raise ValueError("missing automation trigger metadata")
        key = _delivery_id(msg)
        if key is None:
            raise ValueError("local_trigger turn metadata must include delivery_id")
        if key in self._pending:
            raise RuntimeError(f"local_trigger turn {key!r} is already pending")

        future: asyncio.Future[OutboundMessage | None] = asyncio.get_running_loop().create_future()
        trigger_id = trigger.get("trigger_id")
        self._pending[key] = _PendingTurn(msg.session_key, trigger_id if isinstance(trigger_id, str) else "", future)
        try:
            await self._enqueue(msg)
            try:
                return await future
            except AutomationTurnError:
                raise
            except Exception as exc:
                raise AutomationTurnError(str(exc) or exc.__class__.__name__) from exc
        finally:
            del self._pending[key]

    def complete(
        self,
        msg: InboundMessage,
        *,
        response: OutboundMessage | None = None,
        error: BaseException | None = None,
    ) -> None:
        key = _delivery_id(msg)
        pending = self._pending.get(key) if key else None
        if pending is None or pending.future.done():
            return
        if error is not None:
            if isinstance(error, asyncio.CancelledError):
                error = AutomationTurnError(str(error) or error.__class__.__name__)
            pending.future.set_exception(error)
        else:
            pending.future.set_result(response)

    def pending_automations_for_session(
        self, session_key: str, deferred: Iterable[InboundMessage],
    ) -> set[tuple[str, str]]:
        # The listing may run off the event-loop thread while submissions change.
        definitions = {
            ("local_trigger", pending.trigger_id) for pending in self._pending.copy().values()
            if pending.session_key == session_key and pending.trigger_id
        }
        # The session inbox also accepts trigger messages published directly to the bus.
        for msg in deferred:
            trigger = local_trigger(msg.metadata)
            trigger_id = trigger.get("trigger_id") if trigger else None
            if isinstance(trigger_id, str) and trigger_id:
                definitions.add(("local_trigger", trigger_id))
        return definitions
