"""Session-centric domain events and the core-to-edge delivery port contract.

Agent core modules emit these events keyed by ``session_key``, ``session_generation``,
and ``run_id`` without importing channel adapters or constructing channel-routed
``OutboundMessage`` envelopes. Edge routers (such as ``SessionDeliveryRouter``)
subscribe to these events and project them to one or more concrete channel targets.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Protocol

from nanobot.bus.delivery import DeliveryRequest
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.notification_delivery import notification_is_deliverable
from nanobot.bus.outbound_events import TurnFailureNotice
from nanobot.bus.runtime_events import RuntimeEventContext
from nanobot.events import AgentEvent, ContextCompactionEvent, ResponseSource
from nanobot.session.keys import is_internal_session

if TYPE_CHECKING:
    from nanobot.bus.queue import MessageBus


@dataclass(frozen=True)
class SessionEventContext:
    """Transport-neutral identity shared by session-scoped core events."""

    session_key: str
    session_generation: str | None = None
    run_id: str | None = None
    turn_id: str | None = None


@dataclass(frozen=True)
class TurnOutputEvent(AgentEvent):
    """An in-turn output event emitted by the core (stream, progress, retry, compaction, ...)."""

    context: SessionEventContext
    event: AgentEvent
    response_input_ids: tuple[str, ...] | None = None
    # ``None`` means no attribution applies; ``()`` means known to be multi-source/unknown.
    response_sources: tuple[ResponseSource, ...] | None = None


@dataclass(frozen=True)
class TurnReplyEvent(AgentEvent):
    """A terminal or inline turn reply emitted by the core for edge routing."""

    context: SessionEventContext
    content: str = ""
    streamed: bool = False
    latency_ms: int | None = None
    failure: TurnFailureNotice | None = None
    delivery: DeliveryRequest | None = None
    response_input_ids: tuple[str, ...] | None = None
    response_sources: tuple[ResponseSource, ...] | None = None
    empty_reply: bool = False
    publish_completion: bool = True
    is_background: bool = False
    # Transition carrier while commands/direct replies still construct OutboundMessage;
    # removed in Phase 3 once commands return transport-neutral domain replies.
    outbound_override: OutboundMessage | None = None


@dataclass(frozen=True)
class SessionNotificationEvent(AgentEvent):
    """An out-of-turn session notification (for example, idle compaction)."""

    session_key: str
    session_generation: str | None
    scope_id: str
    event: AgentEvent


@dataclass(frozen=True)
class TurnBindingInfo:
    """Core-visible execution facts returned when an edge router binds a turn."""

    run_id: str
    streaming: bool = False
    publish_lifecycle: bool = False
    public_turn_id: str | None = None
    # Transition fields consumed by RequestContext / WorkspaceScopeResolver / ContextBuilder
    # until later phases replace them with capabilities and an injected DeliveryPort.
    channel: str = ""
    chat_id: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)


class TurnDeliveryPort(Protocol):
    """Narrow edge-routing seam consumed by core turn execution."""

    def bind_turn(
        self,
        run_id: str,
        msg: InboundMessage,
        session_key: str,
        *,
        enable_stream: bool = False,
        unrouted: bool = False,
    ) -> TurnBindingInfo: ...

    async def admit_generation(
        self,
        run_id: str,
        session_key: str,
        generation: str,
    ) -> TurnBindingInfo: ...

    def record_session_route(self, run_id: str, session_key: str) -> None: ...

    def release_turn(self, run_id: str) -> None: ...

    def accepts_turn_event(
        self,
        run_id: str,
        session_key: str,
        event_type: type[AgentEvent],
    ) -> bool: ...

    def accepts_session_event(
        self,
        session_key: str,
        event_type: type[AgentEvent],
        *,
        scope_id: str,
        generation: str | None = None,
    ) -> bool: ...

    def close_session_scope(self, scope_id: str) -> None: ...

    def runtime_event_context(
        self,
        run_id: str | None,
        *,
        fallback_msg: InboundMessage,
        session_key: str,
        for_lifecycle: bool = True,
        attributes: dict[str, Any] | None = None,
    ) -> RuntimeEventContext: ...

    def input_route_info(
        self,
        msg: InboundMessage,
        session_key: str,
    ) -> TurnBindingInfo: ...


class NullTurnDeliveryPort:
    """Headless default port used when no channel delivery router is attached to the bus."""

    def __init__(self, bus: MessageBus) -> None:
        self._bus = bus
        self._turns: dict[str, tuple[InboundMessage, str, bool, str | None]] = {}

    def bind_turn(
        self,
        run_id: str,
        msg: InboundMessage,
        session_key: str,
        *,
        enable_stream: bool = False,
        unrouted: bool = False,
    ) -> TurnBindingInfo:
        publish_lifecycle = (not unrouted) and msg.is_external_user_turn
        self._turns[run_id] = (msg, session_key, publish_lifecycle, msg.session_generation)
        wants_stream = bool(enable_stream and msg.metadata.get("_wants_stream"))
        return TurnBindingInfo(
            run_id=run_id,
            streaming=wants_stream,
            publish_lifecycle=publish_lifecycle,
            channel=msg.channel,
            chat_id=msg.chat_id,
            metadata=dict(msg.metadata or {}),
        )

    async def admit_generation(
        self,
        run_id: str,
        session_key: str,
        generation: str,
    ) -> TurnBindingInfo:
        entry = self._turns.get(run_id)
        if entry is None:
            return TurnBindingInfo(run_id=run_id)
        msg, key, publish_lifecycle, _ = entry
        self._turns[run_id] = (msg, key, publish_lifecycle, generation)
        return TurnBindingInfo(
            run_id=run_id,
            streaming=bool(msg.metadata.get("_wants_stream")),
            publish_lifecycle=publish_lifecycle,
            channel=msg.channel,
            chat_id=msg.chat_id,
            metadata=dict(msg.metadata or {}),
        )

    def record_session_route(self, run_id: str, session_key: str) -> None:
        return None

    def release_turn(self, run_id: str) -> None:
        self._turns.pop(run_id, None)

    def accepts_turn_event(
        self,
        run_id: str,
        session_key: str,
        event_type: type[AgentEvent],
    ) -> bool:
        if is_internal_session(session_key) and issubclass(event_type, ContextCompactionEvent):
            return False
        if not self._bus.has_subscribers(TurnOutputEvent):
            return False
        entry = self._turns.get(run_id)
        publish_lifecycle = entry[2] if entry is not None else False
        return notification_is_deliverable(
            event_type,
            publish_lifecycle=publish_lifecycle,
            interactive=True,
        )

    def accepts_session_event(
        self,
        session_key: str,
        event_type: type[AgentEvent],
        *,
        scope_id: str,
        generation: str | None = None,
    ) -> bool:
        if is_internal_session(session_key):
            return False
        if not self._bus.has_subscribers(SessionNotificationEvent):
            return False
        return notification_is_deliverable(
            event_type,
            publish_lifecycle=False,
            interactive=False,
        )

    def close_session_scope(self, scope_id: str) -> None:
        return None

    def runtime_event_context(
        self,
        run_id: str | None,
        *,
        fallback_msg: InboundMessage,
        session_key: str,
        for_lifecycle: bool = True,
        attributes: dict[str, Any] | None = None,
    ) -> RuntimeEventContext:
        entry = self._turns.get(run_id) if run_id is not None else None
        generation = entry[3] if entry is not None else fallback_msg.session_generation
        return RuntimeEventContext(
            channel=fallback_msg.channel,
            chat_id=fallback_msg.chat_id,
            session_key=session_key,
            session_generation=generation,
            metadata=dict(fallback_msg.metadata or {}),
            attributes=dict(attributes or {}),
        )

    def input_route_info(
        self,
        msg: InboundMessage,
        session_key: str,
    ) -> TurnBindingInfo:
        if msg.is_internal_input:
            raw = msg.chat_id or session_key
            channel, chat_id = (
                raw.split(":", 1) if ":" in raw else ("cli", raw)
            )
            return TurnBindingInfo(
                run_id="",
                channel=channel,
                chat_id=chat_id,
                metadata=dict(msg.metadata or {}),
            )
        return TurnBindingInfo(
            run_id="",
            publish_lifecycle=True,
            channel=msg.channel,
            chat_id=msg.chat_id,
            metadata=dict(msg.metadata or {}),
        )
