from __future__ import annotations

from collections.abc import Iterable
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from typing import Self

from nanobot.bus.events import InboundMessage
from nanobot.session.turn_continuation import internal_continuation_inbound

_GOAL_MUTATION_ALLOWED: ContextVar[bool] = ContextVar(
    "nanobot_goal_mutation_allowed",
    default=False,
)


def goal_mutation_allowed() -> bool:
    return _GOAL_MUTATION_ALLOWED.get()


def revoke_goal_mutation_permission() -> None:
    _GOAL_MUTATION_ALLOWED.set(False)


@contextmanager
def goal_mutation_permission(allowed: bool):
    token = _GOAL_MUTATION_ALLOWED.set(allowed)
    try:
        yield
    finally:
        _GOAL_MUTATION_ALLOWED.reset(token)


class GoalInputScope(ExitStack):
    def __enter__(self) -> Self:
        super().__enter__()
        self.enter_context(goal_mutation_permission(False))
        return self

    def consume_inputs(self, messages: Iterable[InboundMessage]) -> None:
        if any(self._authorizes(message) for message in messages):
            self.enter_context(goal_mutation_permission(True))

    @staticmethod
    def _authorizes(message: InboundMessage) -> bool:
        return (
            message.is_user_input
            and message.channel != "system"
            and not internal_continuation_inbound(message.metadata)
            and message.metadata.get("goal_requested") is True
        )
