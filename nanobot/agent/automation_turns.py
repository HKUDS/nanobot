from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from typing import Any

from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.session.manager import SessionManager
from nanobot.triggers.local_session_turns import local_trigger


class AutomationTurnError(RuntimeError):
    pass


async def automation_source(sessions: SessionManager, key: str) -> tuple[str, dict[str, Any]] | None:
    """Read identity and generation together, without creating a missing or archived chat."""
    rows = await sessions.state.query_metadata(lambda rows: rows, keys=[key], archived=False)
    if not rows or not sessions.types.public_history(rows[0]["metadata"]):
        return None
    return rows[0]["generation"], rows[0]["metadata"]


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
    def __init__(self, *, enqueue: Callable[[InboundMessage], Awaitable[None]]) -> None:
        self._enqueue = enqueue
        self._pending: dict[str, _PendingTurn] = {}

    def owns_turn(self, msg: InboundMessage) -> bool:
        return _delivery_id(msg) is not None

    def should_defer(self, msg: InboundMessage) -> bool:
        return local_trigger(msg.metadata) is not None

    async def submit(self, msg: InboundMessage, sessions: SessionManager) -> OutboundMessage | None:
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
            if msg.require_existing_session:
                source = await automation_source(sessions, msg.session_key)
                if source is None or msg.session_generation not in (None, source[0]):
                    raise AutomationTurnError("local trigger requires an active source session")
                msg.session_generation = source[0]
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
        definitions = {
            ("local_trigger", pending.trigger_id) for pending in self._pending.copy().values()
            if pending.session_key == session_key and pending.trigger_id
        }
        for msg in deferred:
            trigger = local_trigger(msg.metadata)
            trigger_id = trigger.get("trigger_id") if trigger else None
            if isinstance(trigger_id, str) and trigger_id:
                definitions.add(("local_trigger", trigger_id))
        return definitions
