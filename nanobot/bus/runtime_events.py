from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from nanobot.bus.events import InboundMessage, InputKind
from nanobot.events import AgentEvent
from nanobot.providers.base import LLMUsage

if TYPE_CHECKING:
    from nanobot.bus.queue import MessageBus
    from nanobot.utils.llm_runtime import LLMRuntime


@dataclass(frozen=True)
class RuntimeEventContext:
    """Routing context common to turn-scoped runtime events."""

    channel: str
    chat_id: str
    session_key: str
    metadata: dict[str, Any] = field(default_factory=dict)
    attributes: dict[str, Any] = field(default_factory=dict)
    session_generation: str | None = None


@dataclass(frozen=True)
class SessionTurnStarted(AgentEvent):
    """A user/system turn has loaded its session and is about to build context."""

    context: RuntimeEventContext


@dataclass(frozen=True)
class UserInputAccepted(AgentEvent):
    """User input was accepted for dispatch or injection into a session."""

    context: RuntimeEventContext
    content: str
    input_kind: InputKind = "user"


@dataclass(frozen=True)
class TurnRuntimeAdmitted(AgentEvent):
    """The immutable model runtime selected for one admitted turn."""

    context: RuntimeEventContext
    runtime: LLMRuntime


@dataclass(frozen=True)
class TurnRunStatusChanged(AgentEvent):
    """Visible run status changed for a turn."""

    context: RuntimeEventContext
    status: str
    started_at: float | None = None


@dataclass(frozen=True)
class TurnCompleted(AgentEvent):
    """A turn has delivered its final user-visible response."""

    context: RuntimeEventContext
    latency_ms: int | None = None
    runtime: LLMRuntime | None = None
    usage: LLMUsage | None = None
    # Logical model rounds in display order; recovery dispatches are aggregated.
    round_usages: tuple[LLMUsage, ...] = ()
    outcome: str = "completed"
    failure_kind: str | None = None
    failure_error_kind: str | None = None
    failure_attempts: int | None = None
    failure_message: str | None = None


@dataclass(frozen=True)
class SessionTurnPersisted(AgentEvent):
    """A completed turn has been written to local session storage."""

    context: RuntimeEventContext
    turn_id: str
    sender_id: str


@dataclass(frozen=True)
class GoalStateChanged(AgentEvent):
    """A session's sustained-goal state changed."""

    context: RuntimeEventContext
    session_metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SubagentTaskChanged(AgentEvent):
    """A parent-owned task observation changed."""

    context: RuntimeEventContext
    task_id: str


@dataclass(frozen=True)
class RuntimeModelChanged(AgentEvent):
    """The active runtime model/preset changed."""

    model: str
    model_preset: str | None


@dataclass(slots=True)
class _TurnFacts:
    runtime: LLMRuntime | None = None
    latency_ms: int | None = None
    usage: LLMUsage | None = None
    round_usages: tuple[LLMUsage, ...] = ()


class RuntimeEventPublisher:
    """Convenience publisher for turn-scoped runtime events.

    Agent code should decide when state transitions happen; this helper owns
    the mechanics of building event contexts and carrying per-turn metadata.
    """

    def __init__(self, bus: MessageBus) -> None:
        self.bus = bus
        self._turns: defaultdict[tuple[str, str | None], _TurnFacts] = defaultdict(_TurnFacts)

    @staticmethod
    def _context(
        *,
        channel: str,
        chat_id: str,
        session_key: str,
        metadata: dict[str, Any] | None,
        attributes: dict[str, Any] | None = None,
        session_generation: str | None = None,
    ) -> RuntimeEventContext:
        return RuntimeEventContext(
            channel=channel,
            chat_id=chat_id,
            session_key=session_key,
            session_generation=session_generation,
            metadata=dict(metadata or {}),
            attributes=dict(attributes or {}),
        )

    def _inbound_context(
        self, msg: InboundMessage, session_key: str, attributes: dict[str, Any] | None = None,
    ) -> RuntimeEventContext:
        return self._context(
            channel=msg.channel, chat_id=msg.chat_id, session_key=session_key, metadata=msg.metadata,
            session_generation=msg.session_generation, attributes=attributes,
        )

    def record_turn_runtime(
        self, session_key: str, runtime: LLMRuntime, *, run_id: str | None = None,
    ) -> None:
        self._turns[session_key, run_id].runtime = runtime

    def record_turn_latency(
        self, session_key: str, latency_ms: int | None, *, run_id: str | None = None,
    ) -> None:
        if latency_ms is not None:
            self._turns[session_key, run_id].latency_ms = int(latency_ms)

    def record_turn_usage(
        self,
        session_key: str,
        round_usages: list[LLMUsage],
        *, run_id: str | None = None,
    ) -> None:
        if not round_usages:
            return

        usage = round_usages[0]
        for round_usage in round_usages[1:]:
            usage += round_usage
        facts = self._turns[session_key, run_id]
        facts.usage = usage
        facts.round_usages = tuple(round_usages)

    def clear_turn(self, session_key: str, *, run_id: str | None = None) -> None:
        self._turns.pop((session_key, run_id), None)

    async def user_input_accepted(
        self,
        msg: InboundMessage,
        session_key: str,
    ) -> None:
        await self.bus.publish(
            UserInputAccepted(
                context=self._inbound_context(msg, session_key),
                content=msg.content,
                input_kind=msg.effective_input_kind,
            )
        )

    async def session_turn_started(
        self,
        msg: InboundMessage | None = None,
        session_key: str = "",
        *,
        context: RuntimeEventContext | None = None,
    ) -> None:
        event_context = context if context is not None else self._inbound_context(self._require_msg(msg), session_key)
        await self.bus.publish(SessionTurnStarted(context=event_context))

    async def turn_runtime_admitted(
        self,
        msg: InboundMessage | None = None,
        session_key: str = "",
        runtime: LLMRuntime | None = None,
        *,
        run_id: str | None = None,
        context: RuntimeEventContext | None = None,
    ) -> None:
        """Record and publish the runtime selected for one turn."""
        assert runtime is not None
        event_context = context if context is not None else self._inbound_context(self._require_msg(msg), session_key)
        self.record_turn_runtime(event_context.session_key, runtime, run_id=run_id)
        await self.bus.publish(TurnRuntimeAdmitted(context=event_context, runtime=runtime))

    async def run_status_changed(
        self,
        msg: InboundMessage | None = None,
        session_key: str = "",
        status: str = "",
        *,
        started_at: float | None = None,
        context: RuntimeEventContext | None = None,
    ) -> None:
        event_context = context if context is not None else self._inbound_context(self._require_msg(msg), session_key)
        await self.bus.publish(
            TurnRunStatusChanged(
                context=event_context,
                status=status,
                started_at=started_at,
            )
        )

    async def session_turn_persisted(
        self,
        msg: InboundMessage,
        session_key: str,
        *,
        turn_id: str,
        attributes: dict[str, Any] | None = None,
        context: RuntimeEventContext | None = None,
    ) -> None:
        event_context = context if context is not None else self._inbound_context(msg, session_key, attributes)
        await self.bus.publish(
            SessionTurnPersisted(
                context=event_context,
                turn_id=turn_id,
                sender_id=msg.sender_id,
            )
        )

    async def turn_completed(
        self,
        *,
        channel: str = "",
        chat_id: str = "",
        session_key: str = "",
        metadata: dict[str, Any] | None = None,
        context: RuntimeEventContext | None = None,
        outcome: str = "completed",
        failure_kind: str | None = None,
        failure_error_kind: str | None = None,
        failure_attempts: int | None = None,
        failure_message: str | None = None,
        run_id: str | None = None,
    ) -> None:
        event_context = (
            context
            if context is not None
            else self._context(channel=channel, chat_id=chat_id, session_key=session_key, metadata=metadata)
        )
        facts = self._turns.pop((event_context.session_key, run_id), None) or _TurnFacts()
        await self.bus.publish(
            TurnCompleted(
                context=event_context,
                latency_ms=facts.latency_ms,
                runtime=facts.runtime,
                usage=facts.usage,
                round_usages=facts.round_usages,
                outcome=outcome,
                failure_kind=failure_kind,
                failure_error_kind=failure_error_kind,
                failure_attempts=failure_attempts,
                failure_message=failure_message,
            )
        )

    @staticmethod
    def _require_msg(msg: InboundMessage | None) -> InboundMessage:
        if msg is None:
            raise ValueError("Either msg or context must be provided")
        return msg

    def runtime_model_changed(self, model: str, model_preset: str | None) -> None:
        self.bus.publish_nowait(
            RuntimeModelChanged(model=model, model_preset=model_preset)
        )
