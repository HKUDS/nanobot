from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime
from typing import TYPE_CHECKING, Any

from nanobot.agent.goal_permission import GoalInputScope, GoalPermission, current_goal_permission
from nanobot.bus.runtime_events import GoalStateChanged, RuntimeEventContext
from nanobot.session.goal_state import (
    GOAL_STATE_KEY,
    goal_state_runtime_lines,
    read_goal_state,
    sustained_goal_active,
)
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.utils.cancellation import shield_and_drain

if TYPE_CHECKING:
    from nanobot.bus.events import InboundMessage
    from nanobot.bus.queue import MessageBus
    from nanobot.session.state import SessionState

_FAILURE_RECAPS = {
    "error": "The model request failed after automatic recovery ended.",
    "length": "The model reached its output limit and continuation attempts were exhausted.",
    "empty_final_response": "The model returned no answer after recovery attempts were exhausted.",
    "refusal": "The model refused the request.",
    "content_filter": "A content filter stopped the model response.",
    "exception": "An unexpected error stopped execution.",
}

GOAL_GENERATION_VOLATILE_KEYS = frozenset({
    GOAL_STATE_KEY, "_sustained_goal_continuation_rounds",
})


class GoalExecutionScope(GoalInputScope):
    def __init__(
        self, state: SessionState, session_key: str | None, generation: str | None,
        *, persistent: bool, requests: dict[tuple[str, str], GoalPermission],
    ) -> None:
        super().__init__()
        self._state = state
        self._session_key = session_key
        self._generation = generation
        self._persistent = persistent
        self._requests = requests
        if session_key and generation:
            self.callback(requests.pop, (session_key, generation), None)

    def consume_inputs(self, messages: Iterable[InboundMessage]) -> None:
        super().consume_inputs(messages)
        permission = current_goal_permission()
        if self._session_key and self._generation and permission is not None:
            self._requests[self._session_key, self._generation] = permission

    async def continuation_prompt(self) -> str | None:
        key = self._session_key
        current = await self._state.read_header(key) if key and self._persistent else None
        if current is None or current.generation != self._generation:
            return None
        if not sustained_goal_active(current.metadata):
            return None
        lines = "\n".join(goal_state_runtime_lines(current.metadata))
        return (
            f"You have an active sustained goal:\n\n{lines}\n\n"
            "Please continue working toward the objective using your tools, or call update_goal "
            "with action='complete' if the work is truly finished. "
            "If required conditions are unavailable, use action='block' with an honest recap."
        )


class GoalExecutionPolicy:
    def __init__(self, state: SessionState, bus: MessageBus | None = None) -> None:
        self._state = state
        self._bus = bus
        self._requests: dict[tuple[str, str], GoalPermission] = {}

    def cancel_request(self, session_key: str, generation: str) -> bool:
        permission = self._requests.get((session_key, generation))
        if permission is None or not permission.allowed:
            return False
        permission.allowed = False
        return True

    async def on_failure(self, context: RuntimeEventContext, reason: str) -> None:
        recap = _FAILURE_RECAPS.get(reason)
        if not recap or not context.session_generation:
            return

        def block(metadata: dict[str, Any]) -> None:
            goal = read_goal_state(metadata)
            if goal is None or goal.get("status") != "active":
                # Abort the write rather than bump the revision on an ordinary chat.
                raise SessionConflictError("no active goal to block")
            goal.update(
                status="blocked", ended_at=datetime.now().isoformat(), blocked_reason=reason, recap=recap,
            )

        async def commit_and_publish() -> None:
            try:
                _, metadata = await self._state.mutate_metadata(
                    context.session_key, block, expected_generation=context.session_generation,
                )
            except SessionConflictError:
                return
            if self._bus is not None:
                await self._bus.publish(GoalStateChanged(context=context, session_metadata=metadata))

        await shield_and_drain(commit_and_publish())

    def scope(
        self, session_key: str | None, generation: str | None, *, persistent: bool,
    ) -> GoalExecutionScope:
        return GoalExecutionScope(
            self._state, session_key, generation, persistent=persistent, requests=self._requests,
        )
