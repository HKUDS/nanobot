"""Pure session-centric turn event emitter owned by the agent core.

Emits typed domain events onto ``MessageBus`` without importing channel
adapters, inspecting channel names, or publishing channel-routed
``OutboundMessage`` envelopes directly.
"""

from __future__ import annotations

import dataclasses
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from nanobot.bus.delivery import DeliveryRequest
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import (
    RetryStatusEvent,
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
    TurnFailureNotice,
)
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeEventContext, RuntimeEventPublisher
from nanobot.bus.session_events import (
    NullTurnDeliveryPort,
    SessionEventContext,
    SessionNotificationEvent,
    TurnBindingInfo,
    TurnDeliveryPort,
    TurnOutputEvent,
    TurnReplyEvent,
)
from nanobot.events import (
    AgentEvent,
    EventSink,
    ResponseInputsEvent,
    ResponseSource,
    ResponseSourceEvent,
)
from nanobot.providers.base import LLMUsage
from nanobot.session.keys import is_internal_session
from nanobot.session.message_metadata import input_history_metadata
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.helpers import strip_think

if TYPE_CHECKING:
    from nanobot.command.results import CommandReply
    from nanobot.utils.llm_runtime import LLMRuntime


def delivery_port_for(bus: MessageBus | None) -> TurnDeliveryPort:
    """Return the active edge delivery port for *bus*, or a headless default."""
    port = getattr(bus, "delivery_port", None)
    return port if port is not None else NullTurnDeliveryPort(bus)


def session_event_sink(
    bus: MessageBus,
    session_key: str,
    *,
    generation: str | None = None,
) -> EventSink:
    """Create a session-scoped event sink for out-of-turn notifications (e.g. AutoCompact)."""
    if is_internal_session(session_key):
        return EventSink()
    port = delivery_port_for(bus)
    scope_id = uuid4().hex

    def accepts(event_type: type[AgentEvent]) -> bool:
        return port.accepts_session_event(
            session_key,
            event_type,
            scope_id=scope_id,
            generation=generation,
        )

    async def publish(event: AgentEvent) -> None:
        if not accepts(type(event)):
            return
        await bus.publish(
            SessionNotificationEvent(
                session_key=session_key,
                session_generation=generation,
                scope_id=scope_id,
                event=event,
            )
        )

    return EventSink(publish, accepts)


@dataclass
class TurnEventEmitter:
    """Own core-side event emission, stream segmentation, and attribution for one turn."""

    bus: MessageBus
    runtime_event_publisher: RuntimeEventPublisher
    input_message: InboundMessage
    session_key: str
    port: TurnDeliveryPort
    enable_stream: bool = False
    unrouted: bool = False
    run_id: str = field(init=False)
    binding: TurnBindingInfo = field(init=False)
    session_generation: str | None = field(init=False, default=None)
    _stream_base_id: str | None = field(init=False, default=None)
    _stream_segment: int = field(init=False, default=0)
    _stream_open: bool = field(init=False, default=False)
    events: EventSink = field(init=False)
    completed: bool = field(init=False, default=False)
    released: bool = field(init=False, default=False)
    after_command_reply: Callable[[], None] | None = field(init=False, default=None)
    _stop_reason: str | None = field(init=False, default=None)
    _failure: TurnFailureNotice | None = field(init=False, default=None)
    _failure_message: str | None = field(init=False, default=None)
    _retry_status: RetryStatusEvent | None = field(init=False, default=None)
    _response_input_ids: tuple[str, ...] | None = field(init=False, default=None)
    _attribution: ResponseSourceEvent | None = field(init=False, default=None)
    _stream_sources: list[ResponseSource] = field(init=False, default_factory=list)
    _stream_source_unknown: bool = field(init=False, default=False)

    @classmethod
    def for_turn(
        cls,
        bus: MessageBus,
        msg: InboundMessage,
        session_key: str,
        *,
        runtime_event_publisher: RuntimeEventPublisher | None = None,
        enable_stream: bool = False,
        unrouted: bool = False,
    ) -> TurnEventEmitter:
        return cls(
            bus=bus,
            runtime_event_publisher=(
                runtime_event_publisher
                if runtime_event_publisher is not None
                else RuntimeEventPublisher(bus)
            ),
            input_message=msg,
            session_key=session_key,
            port=delivery_port_for(bus),
            enable_stream=enable_stream,
            unrouted=unrouted,
        )

    @staticmethod
    async def emit_command_reply(
        bus: MessageBus,
        session_key: str,
        reply: CommandReply,
        *,
        run_id: str | None = None,
        session_generation: str | None = None,
    ) -> None:
        """Emit a transport-neutral slash-command reply onto the session event bus."""
        reply_metadata = dict(reply.metadata)
        if reply.locale is not None and "locale" not in reply_metadata:
            reply_metadata["locale"] = reply.locale
        await bus.publish(
            TurnReplyEvent(
                context=SessionEventContext(
                    session_key=session_key,
                    session_generation=session_generation,
                    run_id=run_id,
                ),
                publish_completion=False,
                command_event=reply.event,
                reply_metadata=reply_metadata,
                sent=reply.sent,
            )
        )

    @staticmethod
    async def emit_inline_reply(
        bus: MessageBus,
        session_key: str,
        response: OutboundMessage,
        *,
        session_generation: str | None = None,
    ) -> None:
        """Emit an inline reply onto the session event bus."""
        await bus.publish(
            TurnReplyEvent(
                context=SessionEventContext(
                    session_key=session_key,
                    session_generation=session_generation,
                ),
                content=response.content,
                publish_completion=False,
                outbound_override=response,
            )
        )

    def __post_init__(self) -> None:
        self.run_id = uuid4().hex
        self.session_generation = self.input_message.session_generation
        input_id = input_history_metadata(self.input_message)["input_id"]
        self._response_input_ids = (input_id,) if input_id else None
        self.binding = self.port.bind_turn(
            self.run_id,
            self.input_message,
            self.session_key,
            enable_stream=self.enable_stream,
            unrouted=self.unrouted,
        )
        self.events = EventSink(
            self._publish_event,
            self._accepts_event,
        )
        if self.binding.streaming:
            self._stream_base_id = f"{self.session_key}:{time.time_ns()}"

    @property
    def streaming(self) -> bool:
        return self._stream_base_id is not None

    @property
    def event_context(self) -> SessionEventContext:
        return SessionEventContext(
            session_key=self.session_key,
            session_generation=self.session_generation,
            run_id=self.run_id,
            turn_id=self.binding.public_turn_id,
        )

    def _accepts_event(self, event_type: type[AgentEvent]) -> bool:
        if event_type is ResponseInputsEvent:
            return True
        return self.port.accepts_turn_event(self.run_id, self.session_key, event_type)

    def _runtime_context(
        self,
        *,
        for_lifecycle: bool = True,
        attributes: dict[str, Any] | None = None,
    ) -> RuntimeEventContext:
        return self.port.runtime_event_context(
            self.run_id,
            fallback_msg=self.input_message,
            session_key=self.session_key,
            for_lifecycle=for_lifecycle,
            attributes=attributes,
        )

    async def bind_session_generation(self, generation: str) -> None:
        """Admit the session generation before emitting any durable turn facts."""
        self.session_generation = generation
        self.binding = await self.port.admit_generation(
            self.run_id,
            self.session_key,
            generation,
        )

    def remember_session_route(self, *, only_if_missing: bool = False) -> None:
        """Ask the edge router to persist the current turn's route for future notifications."""
        self.port.record_session_route(
            self.run_id,
            self.session_key,
            only_if_missing=only_if_missing,
        )

    async def started(self) -> None:
        if self.binding.publish_lifecycle:
            await self.runtime_event_publisher.session_turn_started(
                context=self._runtime_context(for_lifecycle=False),
            )

    async def running(self, *, started_at: float) -> None:
        if self.binding.publish_lifecycle:
            await self.runtime_event_publisher.run_status_changed(
                status="running",
                started_at=started_at,
                context=self._runtime_context(for_lifecycle=False),
            )

    async def runtime_admitted(self, runtime: LLMRuntime) -> None:
        """Record the immutable runtime and expose it at the lifecycle seam."""
        if self.binding.publish_lifecycle:
            await self.runtime_event_publisher.turn_runtime_admitted(
                runtime=runtime,
                run_id=self.run_id,
                context=self._runtime_context(for_lifecycle=False),
            )
            return
        self.runtime_event_publisher.record_turn_runtime(
            self.session_key,
            runtime,
            run_id=self.run_id,
        )

    def record_latency(self, latency_ms: int | None) -> None:
        self.runtime_event_publisher.record_turn_latency(
            self.session_key,
            latency_ms,
            run_id=self.run_id,
        )

    def record_usage(self, round_usages: list[LLMUsage]) -> None:
        self.runtime_event_publisher.record_turn_usage(
            self.session_key,
            round_usages,
            run_id=self.run_id,
        )

    def record_stop_reason(
        self,
        stop_reason: str,
        *,
        failure_error_kind: str | None = None,
        failure_message: str | None = None,
    ) -> TurnFailureNotice | None:
        self._stop_reason = stop_reason
        self._failure_message = failure_message
        if stop_reason in {"error", "empty_final_response"}:
            error_kind = failure_error_kind or (
                self._retry_status.error_kind if self._retry_status else None
            )
            self._failure = TurnFailureNotice("model", error_kind)
        elif stop_reason == "tool_error":
            self._failure = TurnFailureNotice("tool", failure_error_kind)
        else:
            self._failure = None
            self._failure_message = None
        return self._failure

    def failure_response(self, notice: TurnFailureNotice) -> OutboundMessage:
        return OutboundMessage(
            channel=self.binding.channel,
            chat_id=self.binding.chat_id,
            metadata=dict(self.binding.metadata),
            content="",
            event=notice,
        )

    def background_response(
        self,
        content: str | None,
        *,
        streamed: bool,
        latency_ms: int | None,
    ) -> OutboundMessage:
        metadata = dict(self.binding.metadata)
        if self.binding.publish_lifecycle and latency_ms is not None:
            metadata["latency_ms"] = int(latency_ms)
        event = (
            StreamedResponseEvent()
            if self.binding.publish_lifecycle and streamed
            else None
        )
        return OutboundMessage(
            channel=self.binding.channel,
            chat_id=self.binding.chat_id,
            content=content or "Background task completed.",
            metadata=metadata,
            event=event,
        )

    async def complete(
        self,
        response: OutboundMessage | CommandReply | None,
        *,
        publish_completion: bool,
    ) -> str | None:
        """Emit the terminal reply event and lifecycle completion independently."""
        from nanobot.command.results import CommandReply

        failure = (
            response.event
            if isinstance(response, OutboundMessage) and isinstance(response.event, TurnFailureNotice)
            else self._failure
        )
        if isinstance(response, CommandReply):
            delivery = DeliveryRequest.from_context(
                self.input_message.metadata,
                self.session_key,
                self.session_generation,
            )
            reply_metadata = dict(response.metadata)
            if response.locale is not None and "locale" not in reply_metadata:
                reply_metadata["locale"] = response.locale
            await self.bus.publish(
                TurnReplyEvent(
                    context=self.event_context,
                    delivery=delivery,
                    response_input_ids=self._response_input_ids,
                    publish_completion=publish_completion,
                    command_event=response.event,
                    reply_metadata=reply_metadata,
                    sent=response.sent,
                )
            )
        elif response is not None:
            attribution = self._attribution
            response_sources: tuple[ResponseSource, ...] | None = None
            if (
                attribution is not None
                and attribution.source is not None
                and attribution.content is not None
                and strip_think(attribution.content).strip() == response.content.strip()
                and failure is None
            ):
                response_sources = (attribution.source,)
            delivery = DeliveryRequest.from_context(
                self.input_message.metadata,
                self.session_key,
                self.session_generation,
            )
            await self.bus.publish(
                TurnReplyEvent(
                    context=self.event_context,
                    content=response.content,
                    streamed=isinstance(response.event, StreamedResponseEvent),
                    failure=failure,
                    delivery=delivery,
                    response_input_ids=self._response_input_ids,
                    response_sources=response_sources,
                    publish_completion=publish_completion,
                    outbound_override=response,
                )
            )
        else:
            await self.bus.publish(
                TurnReplyEvent(
                    context=self.event_context,
                    failure=failure,
                    empty_reply=True,
                    publish_completion=publish_completion,
                )
            )

        if publish_completion:
            completion_context = self._runtime_context(for_lifecycle=True)
            if isinstance(response, OutboundMessage):
                completion_context = dataclasses.replace(
                    completion_context,
                    channel=response.channel,
                    chat_id=response.chat_id,
                )
            await self._publish_completion(
                context=completion_context,
                outcome="failed" if failure else "completed",
                failure_kind=failure.failure_kind if failure else None,
                failure_error_kind=failure.failure_error_kind if failure else None,
                failure_attempts=(
                    self._retry_status.attempt
                    if failure and failure.failure_kind == "model" and self._retry_status
                    else None
                ),
                failure_message=self._failure_message if failure else None,
            )

        return (
            (failure.failure_error_kind or self._stop_reason or failure.failure_kind)
            if failure
            else None
        )

    async def cancelled(self) -> None:
        await self._publish_completion(outcome="cancelled")

    async def fail(self, *, publish_completion: bool) -> None:
        await self.complete(
            self.failure_response(TurnFailureNotice("internal")),
            publish_completion=publish_completion,
        )

    async def _publish_completion(
        self,
        *,
        outcome: str,
        context: RuntimeEventContext | None = None,
        failure_kind: str | None = None,
        failure_error_kind: str | None = None,
        failure_attempts: int | None = None,
        failure_message: str | None = None,
    ) -> None:
        if self.completed:
            return
        completion_context = (
            context if context is not None else self._runtime_context(for_lifecycle=True)
        )

        async def publish() -> None:
            await self.runtime_event_publisher.turn_completed(
                context=completion_context,
                outcome=outcome,
                failure_kind=failure_kind,
                failure_error_kind=failure_error_kind,
                failure_attempts=failure_attempts,
                failure_message=failure_message,
                run_id=self.run_id,
            )
            self.completed = True

        await shield_and_drain(publish())

    async def idle(self) -> None:
        try:
            await self.runtime_event_publisher.run_status_changed(
                status="idle",
                context=self._runtime_context(for_lifecycle=True),
            )
        finally:
            self.release()

    def release(self) -> None:
        """Release ephemeral turn routing and per-turn runtime facts."""
        if self.released:
            return
        self.released = True
        self.port.release_turn(self.run_id)
        self.runtime_event_publisher.clear_turn(self.session_key, run_id=self.run_id)

    def _stream_id(self) -> str:
        assert self._stream_base_id is not None
        return f"{self._stream_base_id}:{self._stream_segment}"

    async def _publish_event(self, event: AgentEvent) -> None:
        if isinstance(event, ResponseInputsEvent):
            self._response_input_ids = event.input_ids
            return
        if isinstance(event, ResponseSourceEvent):
            self._attribution = event
            return
        if isinstance(event, RetryStatusEvent):
            self._retry_status = event if event.state == "exhausted" else None

        if isinstance(event, StreamDeltaEvent | StreamEndEvent):
            if not self.streaming:
                return
            event = dataclasses.replace(event, stream_id=self._stream_id())
            if isinstance(event, StreamDeltaEvent) and event.content:
                attribution = self._attribution
                source = attribution.source if attribution is not None else None
                if (
                    attribution is not None
                    and attribution.content is not None
                    and event.content.strip() not in strip_think(attribution.content)
                ):
                    source = None
                if source is None:
                    self._stream_source_unknown = True
                if source is not None and source not in self._stream_sources:
                    self._stream_sources.append(source)
            if self.port.accepts_turn_event(self.run_id, self.session_key, type(event)):
                response_sources: tuple[ResponseSource, ...] | None = None
                if self._attribution is not None:
                    response_sources = (
                        () if self._stream_source_unknown else tuple(self._stream_sources)
                    )
                await self.bus.publish(
                    TurnOutputEvent(
                        context=self.event_context,
                        event=event,
                        response_input_ids=self._response_input_ids,
                        response_sources=response_sources,
                    )
                )
        elif self.port.accepts_turn_event(self.run_id, self.session_key, type(event)):
            await self.bus.publish(
                TurnOutputEvent(
                    context=self.event_context,
                    event=event,
                )
            )

        if isinstance(event, StreamDeltaEvent):
            self._stream_open = True
        elif isinstance(event, StreamEndEvent):
            self._stream_open = event.merge_next
            if not event.merge_next:
                self._stream_segment += 1
                self._stream_sources.clear()
                self._stream_source_unknown = False

    async def abort_stream(self) -> None:
        """Close an interrupted stream so stateful observers can release their buffers."""
        if self._stream_open:
            await self._publish_event(StreamEndEvent())
