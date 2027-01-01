from __future__ import annotations

from collections.abc import Iterable
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Self

from nanobot.bus.events import InboundMessage
from nanobot.session.turn_continuation import internal_continuation_inbound


@dataclass(slots=True)
class GoalPermission:
    """One /goal grant, shared with tool tasks so cancellation reaches copied contexts."""

    allowed: bool = True


_PERMISSION: ContextVar[GoalPermission | None] = ContextVar("nanobot_goal_permission", default=None)


def current_goal_permission() -> GoalPermission | None:
    return _PERMISSION.get()


def goal_mutation_allowed() -> bool:
    permission = current_goal_permission()
    return permission is not None and permission.allowed


def revoke_goal_mutation_permission() -> None:
    permission = current_goal_permission()
    if permission is not None:
        permission.allowed = False


@contextmanager
def goal_mutation_permission(allowed: bool):
    token = _PERMISSION.set(GoalPermission() if allowed else None)
    try:
        yield
    finally:
        _PERMISSION.reset(token)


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
