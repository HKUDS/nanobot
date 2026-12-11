from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass

from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.session.automation_spec import AutomationTurnSpec, automation_trigger
from nanobot.session.automation_turns import automation_specs


class AutomationTurnError(RuntimeError):
    """Raised when an automation turn reaches the agent and finishes with an error."""


@dataclass(frozen=True)
class _Turn:
    spec: AutomationTurnSpec
    run_id: str | None
    definition_id: str | None
    defer: bool

    @property
    def key(self) -> tuple[str, str] | None:
        return (self.spec.kind, self.run_id) if self.run_id else None


def _turn(msg: InboundMessage) -> _Turn | None:
    for spec in automation_specs():
        trigger = automation_trigger(msg.metadata, spec)
        if trigger is not None:
            run_id = trigger.get(spec.run_id_field)
            definition_id = trigger.get(spec.definition_id_field)
            return _Turn(
                spec,
                run_id if isinstance(run_id, str) and run_id else None,
                definition_id if isinstance(definition_id, str) and definition_id else None,
                spec.defer_flag is None or msg.metadata.get(spec.defer_flag) is True,
            )
    return None


@dataclass
class _PendingTurn:
    session_key: str
    definition_id: str | None
    future: asyncio.Future[OutboundMessage | None]


class AutomationTurnCoordinator:
    """Track session-bound executions; scheduling and durable delivery belong to their sources."""

    def __init__(self, *, enqueue: Callable[[InboundMessage], Awaitable[None]]) -> None:
        self._enqueue = enqueue
        self._pending: dict[tuple[str, str], _PendingTurn] = {}

    def owns_turn(self, msg: InboundMessage) -> bool:
        turn = _turn(msg)
        return turn is not None and turn.key is not None

    def is_pending(self, msg: InboundMessage) -> bool:
        if not self._pending:
            return False
        turn = _turn(msg)
        pending = self._pending.get(turn.key) if turn and turn.key else None
        return pending is not None and not pending.future.done()

    def should_defer(self, msg: InboundMessage) -> bool:
        turn = _turn(msg)
        return turn is not None and turn.defer

    async def submit(self, msg: InboundMessage) -> OutboundMessage | None:
        turn = _turn(msg)
        if turn is None:
            raise ValueError("missing automation trigger metadata")
        key = turn.key
        if key is None:
            raise ValueError(f"{turn.spec.kind} turn metadata must include {turn.spec.run_id_field}")
        if key in self._pending:
            raise RuntimeError(f"{turn.spec.kind} turn {turn.run_id!r} is already pending")

        future: asyncio.Future[OutboundMessage | None] = asyncio.get_running_loop().create_future()
        self._pending[key] = _PendingTurn(msg.session_key, turn.definition_id, future)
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
        turn = _turn(msg)
        key = turn.key if turn else None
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
            (kind, pending.definition_id) for (kind, _), pending in self._pending.copy().items()
            if pending.session_key == session_key and pending.definition_id
        }
        # The session inbox also accepts automation messages published directly to the bus.
        for msg in deferred:
            turn = _turn(msg)
            if turn and turn.definition_id:
                definitions.add((turn.spec.kind, turn.definition_id))
        return definitions
