"""Edge delivery router translating session-centric core events to channel outputs.

``SessionDeliveryRouter`` lives on the channel/gateway side of the bus:
- Resolves turn-level reply targets and 1:N session subscribers.
- Applies pluggable ``ChannelDeliveryPolicy`` rules (WebUI, CLI, generic IM).
- Persists durable session routes in ``SessionRouteStore`` (``delivery/routes.sqlite3``).
- Projects ``TurnOutputEvent``, ``TurnReplyEvent``, and ``SessionNotificationEvent``
  into channel-addressed ``OutboundMessage`` envelopes on the bus.
"""

from __future__ import annotations

import dataclasses
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Generator, Sequence
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import dataclass, field
from typing import Any, Protocol, cast
from uuid import uuid4

from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.notification_delivery import notification_is_deliverable
from nanobot.bus.outbound_events import (
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
)
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeEventContext
from nanobot.bus.session_events import (
    SessionCapabilities,
    SessionNotificationEvent,
    TurnBindingInfo,
    TurnDeliveryPort,
    TurnOutputEvent,
    TurnReplyEvent,
)
from nanobot.channels.notification_routes import system_reply_metadata
from nanobot.channels.route_store import SessionRoute, SessionRouteStore
from nanobot.events import AgentEvent, ContextCompactionEvent, ResponseSourceEvent
from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY
from nanobot.session.keys import is_internal_session


@dataclass(frozen=True)
class TurnRoute:
    """Turn delivery destination and lifecycle policy, owned by the edge router."""

    channel: str
    chat_id: str
    metadata: dict[str, Any] = field(default_factory=dict)
    publish_lifecycle: bool = False
    # Public turn identity supplied by the owning channel adapter.
    turn_id: str | None = None
    interactive: bool = False
    persist_notification_route: bool = True


TurnRoutePolicy = Callable[[InboundMessage, str, TurnRoute], TurnRoute]
TurnRouteAdmission = Callable[[TurnRoute, str, str], Awaitable[TurnRoute]]


class ChannelDeliveryPolicy(Protocol):
    """Channel-specific delivery policy plugged into ``SessionDeliveryRouter``."""

    def matches(self, channel: str) -> bool: ...

    def is_interactive(self, route: TurnRoute) -> bool: ...

    def enrich_route(
        self,
        msg: InboundMessage,
        session_key: str,
        route: TurnRoute,
    ) -> TurnRoute: ...

    async def admit_route(
        self,
        route: TurnRoute,
        session_key: str,
        generation: str,
        *,
        previous_generation: str | None = None,
    ) -> TurnRoute: ...

    def should_publish_reply(
        self,
        route: TurnRoute,
        reply: TurnReplyEvent,
    ) -> bool: ...

    def should_persist_session_route(self, route: TurnRoute) -> bool: ...

    def project_empty_reply(
        self,
        route: TurnRoute,
        reply: TurnReplyEvent,
        *,
        lifecycle_channel: str,
        lifecycle_chat_id: str,
        lifecycle_metadata: dict[str, Any],
    ) -> OutboundMessage | None: ...

    def default_session_route_from_key(
        self,
        session_key: str,
        generation: str | None,
    ) -> SessionRoute | None: ...

    def prepare_session_notification_route(
        self,
        route: SessionRoute,
        generation: str | None,
    ) -> TurnRoute: ...

    def capabilities_for(
        self,
        msg: InboundMessage | None,
        session_key: str,
        route: TurnRoute,
    ) -> SessionCapabilities: ...

    def validate_message_target(
        self,
        *,
        default_channel: str,
        default_chat_id: str,
        target_channel: str,
        explicit_chat_id: str | None,
    ) -> str | None: ...

    def prepare_automation_metadata(
        self,
        channel: str,
        metadata: dict[str, Any],
        *,
        kind: str,
        source_id: str,
        source_label: str | None = None,
    ) -> dict[str, Any]: ...

    async def admit_outbound_route(
        self,
        route: TurnRoute,
        session_key: str,
        expected_generation: str | None,
    ) -> TurnRoute: ...


class DefaultChannelDeliveryPolicy:
    """Fallback delivery policy for standard IM and custom channels."""

    def matches(self, channel: str) -> bool:
        return True

    def is_interactive(self, route: TurnRoute) -> bool:
        return route.interactive

    def enrich_route(
        self,
        msg: InboundMessage,
        session_key: str,
        route: TurnRoute,
    ) -> TurnRoute:
        return route

    async def admit_route(
        self,
        route: TurnRoute,
        session_key: str,
        generation: str,
        *,
        previous_generation: str | None = None,
    ) -> TurnRoute:
        return route

    def should_publish_reply(
        self,
        route: TurnRoute,
        reply: TurnReplyEvent,
    ) -> bool:
        return True

    def should_persist_session_route(self, route: TurnRoute) -> bool:
        return True

    def project_empty_reply(
        self,
        route: TurnRoute,
        reply: TurnReplyEvent,
        *,
        lifecycle_channel: str,
        lifecycle_chat_id: str,
        lifecycle_metadata: dict[str, Any],
    ) -> OutboundMessage | None:
        return None

    def default_session_route_from_key(
        self,
        session_key: str,
        generation: str | None,
    ) -> SessionRoute | None:
        return None

    def prepare_session_notification_route(
        self,
        route: SessionRoute,
        generation: str | None,
    ) -> TurnRoute:
        metadata = deepcopy(route.metadata)
        if route.generation is not None:
            metadata[HISTORY_GENERATION_METADATA_KEY] = route.generation
        return TurnRoute(
            channel=route.channel,
            chat_id=route.chat_id,
            metadata=metadata,
            publish_lifecycle=False,
            interactive=route.interactive,
        )

    def capabilities_for(
        self,
        msg: InboundMessage | None,
        session_key: str,
        route: TurnRoute,
    ) -> SessionCapabilities:
        return SessionCapabilities(interactive=self.is_interactive(route))

    def validate_message_target(
        self,
        *,
        default_channel: str,
        default_chat_id: str,
        target_channel: str,
        explicit_chat_id: str | None,
    ) -> str | None:
        return None

    def prepare_automation_metadata(
        self,
        channel: str,
        metadata: dict[str, Any],
        *,
        kind: str,
        source_id: str,
        source_label: str | None = None,
    ) -> dict[str, Any]:
        out = dict(metadata)
        if kind == "cron":
            # External scheduled results need one recoverable final message, not a
            # transient stream whose completion marker cannot be replayed safely.
            out.pop("_wants_stream", None)
        return out

    async def admit_outbound_route(
        self,
        route: TurnRoute,
        session_key: str,
        expected_generation: str | None,
    ) -> TurnRoute:
        return route


class CliDeliveryPolicy(DefaultChannelDeliveryPolicy):
    """Delivery policy for interactive CLI sessions."""

    def matches(self, channel: str) -> bool:
        return channel == "cli"

    def should_persist_session_route(self, route: TurnRoute) -> bool:
        return False

    def project_empty_reply(
        self,
        route: TurnRoute,
        reply: TurnReplyEvent,
        *,
        lifecycle_channel: str,
        lifecycle_chat_id: str,
        lifecycle_metadata: dict[str, Any],
    ) -> OutboundMessage | None:
        if lifecycle_channel != "cli":
            return None
        return OutboundMessage(
            channel=lifecycle_channel,
            chat_id=lifecycle_chat_id,
            content="",
            metadata=dict(lifecycle_metadata),
        )

    def default_session_route_from_key(
        self,
        session_key: str,
        generation: str | None,
    ) -> SessionRoute | None:
        parts = session_key.split(":", 1)
        if len(parts) == 2 and parts[0] == "cli":
            return SessionRoute(channel="cli", chat_id=parts[1], metadata={}, generation=generation)
        return None


@dataclass
class _ActiveTurnBinding:
    run_id: str
    session_key: str
    input_message: InboundMessage
    route: TurnRoute
    session_generation: str | None = None
    unrouted: bool = False
    streaming: bool = False


class SessionDeliveryRouter(TurnDeliveryPort):
    """Subscribe to pure session events on *bus* and project them to bound channels.

    Supports both:
    - Turn-level reply routing (preserving exact per-message ``message_id`` / thread metadata).
    - 1:N session subscriptions (multiple channels/observers watching the same ``session_key``).
    """

    def __init__(
        self,
        bus: MessageBus,
        *,
        route_store: SessionRouteStore | None = None,
        policies: Sequence[ChannelDeliveryPolicy] | None = None,
        route_policy: TurnRoutePolicy | None = None,
        route_admission: TurnRouteAdmission | None = None,
        legacy_session_metadata: Callable[[str], dict[str, Any] | None] | None = None,
        reply_format_for: Callable[[str], str] | None = None,
    ) -> None:
        self.bus = bus
        self.route_store = route_store if route_store is not None else SessionRouteStore()
        self._default_policy = DefaultChannelDeliveryPolicy()
        self._policies: list[ChannelDeliveryPolicy] = (
            list(policies)
            if policies is not None
            else [CliDeliveryPolicy(), self._default_policy]
        )
        self.route_policy = route_policy
        self.route_admission = route_admission
        self._legacy_session_metadata = legacy_session_metadata
        self._reply_format_for = reply_format_for
        self._turns: dict[str, _ActiveTurnBinding] = {}
        self._session_subscribers: dict[str, list[SessionRoute]] = {}
        self._scopes: OrderedDict[str, list[TurnRoute]] = OrderedDict()
        self._active_disconnect: Callable[[], None] | None = None

    def add_policy(self, policy: ChannelDeliveryPolicy, *, prepend: bool = True) -> None:
        """Register an additional channel delivery policy."""
        if prepend:
            self._policies.insert(0, policy)
        else:
            self._policies.append(policy)

    def _policy_for(self, channel: str) -> ChannelDeliveryPolicy:
        for policy in self._policies:
            if policy.matches(channel):
                return policy
        return self._default_policy

    def subscribe_session(
        self,
        session_key: str,
        route: SessionRoute,
    ) -> Callable[[], None]:
        """Attach a live observer/target to *session_key* (1:N fan-out)."""
        subscribers = self._session_subscribers.setdefault(session_key, [])
        subscribers.append(route)
        active = True

        def _unsubscribe() -> None:
            nonlocal active
            if not active:
                return
            active = False
            bucket = self._session_subscribers.get(session_key)
            if bucket is not None:
                try:
                    bucket.remove(route)
                except ValueError:
                    pass
                if not bucket:
                    self._session_subscribers.pop(session_key, None)

        return _unsubscribe

    def connect(self) -> Callable[[], None]:
        """Attach this router as the bus's delivery port and event subscriber."""
        if self._active_disconnect is not None:
            self._active_disconnect()
        previous_port = self.bus.delivery_port
        self.bus.delivery_port = self
        unsubscribers = [
            self.bus.subscribe(self._handle_turn_output, TurnOutputEvent),
            self.bus.subscribe(self._handle_turn_reply, TurnReplyEvent),
            self.bus.subscribe(self._handle_session_notification, SessionNotificationEvent),
        ]
        disconnected = False

        def _disconnect() -> None:
            nonlocal disconnected
            if disconnected:
                return
            disconnected = True
            for unsub in reversed(unsubscribers):
                unsub()
            if self.bus.delivery_port is self:
                self.bus.delivery_port = previous_port
            if self._active_disconnect is _disconnect:
                self._active_disconnect = None

        self._active_disconnect = _disconnect
        return _disconnect

    def disconnect(self) -> None:
        """Detach this router from the bus if currently connected."""
        if self._active_disconnect is not None:
            self._active_disconnect()

    @contextmanager
    def connected(self) -> Generator[SessionDeliveryRouter, None, None]:
        """Keep this router connected for the duration of a managed block."""
        disconnect = self.connect()
        try:
            yield self
        finally:
            disconnect()

    def _resolve_input_route(self, msg: InboundMessage, session_key: str) -> TurnRoute:
        """Resolve the default destination route for an inbound message."""
        if msg.is_external_user_turn and msg.channel:
            return TurnRoute(
                channel=msg.channel,
                chat_id=msg.chat_id,
                metadata=deepcopy(msg.metadata or {}),
                publish_lifecycle=True,
            )

        origin_message_id = msg.metadata.get("origin_message_id")
        # Prefer the session's persisted route from SessionRouteStore so internal
        # inputs (subagent results, session messages) target the exact channel & thread.
        stored = self.route_store.primary_route(session_key) if not is_internal_session(session_key) else None
        if stored is not None:
            metadata = deepcopy(stored.metadata)
            if stored.generation is not None:
                metadata.setdefault(HISTORY_GENERATION_METADATA_KEY, stored.generation)
            if origin_message_id:
                metadata["origin_message_id"] = origin_message_id
            return TurnRoute(
                channel=stored.channel,
                chat_id=stored.chat_id,
                metadata=metadata,
                publish_lifecycle=False,
                interactive=stored.interactive,
            )

        if not is_internal_session(session_key) and self._legacy_session_metadata is not None:
            legacy = self._legacy_session_metadata(session_key)
            saved_route = legacy.get("_compaction_route") if isinstance(legacy, dict) else None
            if isinstance(saved_route, dict):
                saved = cast(dict[str, Any], saved_route)
                saved_ch, saved_chat = saved.get("channel"), saved.get("chat_id")
                saved_meta = saved.get("metadata", {})
                if isinstance(saved_ch, str) and isinstance(saved_chat, str) and isinstance(saved_meta, dict):
                    metadata = deepcopy(cast(dict[str, Any], saved_meta))
                    if isinstance(saved_gen := saved.get("generation"), str):
                        metadata.setdefault(HISTORY_GENERATION_METADATA_KEY, saved_gen)
                    if origin_message_id:
                        metadata["origin_message_id"] = origin_message_id
                    return TurnRoute(
                        channel=saved_ch,
                        chat_id=saved_chat,
                        metadata=metadata,
                        publish_lifecycle=False,
                    )

        # Fallback for unpersisted/new sessions or legacy chat_id="channel:chat_id" callers.
        raw_target = msg.chat_id or session_key
        if ":" in raw_target:
            channel, chat_id = raw_target.split(":", 1)
        else:
            channel, chat_id = "cli", raw_target
        metadata = system_reply_metadata(channel, session_key)
        if origin_message_id:
            metadata["origin_message_id"] = origin_message_id
        return TurnRoute(channel=channel, chat_id=chat_id, metadata=metadata)

    @staticmethod
    def resolve_input_route(msg: InboundMessage, session_key: str) -> TurnRoute:
        """Stateless default destination resolution without route-store lookup."""
        if msg.is_external_user_turn and msg.channel:
            return TurnRoute(
                channel=msg.channel,
                chat_id=msg.chat_id,
                metadata=deepcopy(msg.metadata or {}),
                publish_lifecycle=True,
            )
        raw_target = msg.chat_id or session_key
        channel, chat_id = (
            raw_target.split(":", 1) if ":" in raw_target else ("cli", raw_target)
        )
        metadata = system_reply_metadata(channel, session_key)
        if origin_message_id := msg.metadata.get("origin_message_id"):
            metadata["origin_message_id"] = origin_message_id
        return TurnRoute(channel=channel, chat_id=chat_id, metadata=metadata)

    def _capabilities_for_route(
        self,
        msg: InboundMessage | None,
        session_key: str,
        route: TurnRoute,
    ) -> SessionCapabilities:
        policy = self._policy_for(route.channel)
        caps = policy.capabilities_for(msg, session_key, route)
        if caps.reply_format is None and self._reply_format_for is not None and route.channel:
            caps = dataclasses.replace(caps, reply_format=self._reply_format_for(route.channel))
        return caps

    def _to_binding_info(self, binding: _ActiveTurnBinding) -> TurnBindingInfo:
        return TurnBindingInfo(
            run_id=binding.run_id,
            streaming=binding.streaming,
            publish_lifecycle=binding.route.publish_lifecycle,
            public_turn_id=binding.route.turn_id,
            capabilities=self._capabilities_for_route(
                binding.input_message,
                binding.session_key,
                binding.route,
            ),
            channel=binding.route.channel,
            chat_id=binding.route.chat_id,
            metadata=dict(binding.route.metadata),
        )

    def bind_turn(
        self,
        run_id: str,
        msg: InboundMessage,
        session_key: str,
        *,
        enable_stream: bool = False,
        unrouted: bool = False,
    ) -> TurnBindingInfo:
        if unrouted:
            route = TurnRoute(
                channel=msg.channel,
                chat_id=msg.chat_id,
                metadata=deepcopy(msg.metadata or {}),
                publish_lifecycle=False,
            )
            policy = self._policy_for(route.channel)
            route = dataclasses.replace(route, interactive=policy.is_interactive(route))
            binding = _ActiveTurnBinding(
                run_id=run_id,
                session_key=session_key,
                input_message=msg,
                route=route,
                session_generation=msg.session_generation,
                unrouted=True,
                streaming=False,
            )
            self._turns[run_id] = binding
            return self._to_binding_info(binding)

        route = self._resolve_input_route(msg, session_key)
        policy = self._policy_for(route.channel)
        route = policy.enrich_route(msg, session_key, route)
        if self.route_policy is not None:
            route = self.route_policy(msg, session_key, route)
            if not isinstance(cast(object, route), TurnRoute):
                raise TypeError("turn route policy must return TurnRoute")
        policy = self._policy_for(route.channel)
        route = dataclasses.replace(route, interactive=policy.is_interactive(route))
        streaming = bool(enable_stream and (
            route.metadata.get("_wants_stream")
            or self._has_streaming_subscriber(session_key, route)
        ))
        binding = _ActiveTurnBinding(
            run_id=run_id,
            session_key=session_key,
            input_message=msg,
            route=route,
            session_generation=msg.session_generation,
            unrouted=False,
            streaming=streaming,
        )
        self._turns[run_id] = binding
        return self._to_binding_info(binding)

    def _has_streaming_subscriber(self, session_key: str, primary: TurnRoute) -> bool:
        for sub in self._session_subscribers.get(session_key, ()):
            if (sub.channel, sub.chat_id) != (primary.channel, primary.chat_id):
                if sub.metadata.get("_wants_stream") or sub.interactive:
                    return True
        return False

    async def admit_generation(
        self,
        run_id: str,
        session_key: str,
        generation: str,
    ) -> TurnBindingInfo:
        binding = self._turns.get(run_id)
        if binding is None:
            return TurnBindingInfo(run_id=run_id)
        previous = binding.session_generation
        policy = self._policy_for(binding.route.channel)
        route = await policy.admit_route(
            binding.route,
            session_key,
            generation,
            previous_generation=previous,
        )
        if self.route_admission is not None:
            route = await self.route_admission(route, session_key, generation)
        policy = self._policy_for(route.channel)
        route = dataclasses.replace(route, interactive=policy.is_interactive(route))
        binding.route = route
        binding.session_generation = generation
        if HISTORY_GENERATION_METADATA_KEY in route.metadata:
            binding.input_message.metadata[HISTORY_GENERATION_METADATA_KEY] = route.metadata[
                HISTORY_GENERATION_METADATA_KEY
            ]
        return self._to_binding_info(binding)

    def record_session_route(
        self,
        run_id: str,
        session_key: str,
        *,
        only_if_missing: bool = False,
    ) -> None:
        if is_internal_session(session_key):
            self.route_store.clear_session(session_key)
            return
        if only_if_missing and self.route_store.primary_route(session_key) is not None:
            return
        binding = self._turns.get(run_id)
        if binding is None:
            return
        route = binding.route
        if (
            not route.persist_notification_route
            or not self._policy_for(route.channel).should_persist_session_route(route)
        ):
            return
        generation_value = route.metadata.get(HISTORY_GENERATION_METADATA_KEY)
        generation = generation_value if isinstance(generation_value, str) else None
        self.route_store.upsert(
            session_key,
            SessionRoute(
                channel=route.channel,
                chat_id=route.chat_id,
                metadata=route.metadata,
                generation=generation,
                interactive=route.interactive,
            ),
            primary=True,
        )

    def release_turn(self, run_id: str) -> None:
        self._turns.pop(run_id, None)

    def _turn_targets(self, binding: _ActiveTurnBinding) -> list[tuple[TurnRoute, bool]]:
        targets: list[tuple[TurnRoute, bool]] = [(binding.route, True)]
        seen = {(binding.route.channel, binding.route.chat_id)}
        for sub in self._session_subscribers.get(binding.session_key, ()):
            key = (sub.channel, sub.chat_id)
            if key in seen:
                continue
            seen.add(key)
            policy = self._policy_for(sub.channel)
            sub_meta = deepcopy(sub.metadata)
            if sub.generation is not None:
                sub_meta.setdefault(HISTORY_GENERATION_METADATA_KEY, sub.generation)
            sub_route = TurnRoute(
                channel=sub.channel,
                chat_id=sub.chat_id,
                metadata=sub_meta,
                publish_lifecycle=binding.route.publish_lifecycle,
                interactive=sub.interactive or policy.is_interactive(
                    TurnRoute(channel=sub.channel, chat_id=sub.chat_id, metadata=sub_meta),
                ),
            )
            targets.append((sub_route, False))
        return targets

    def _route_accepts(
        self,
        route: TurnRoute,
        session_key: str,
        event_type: type[AgentEvent],
    ) -> bool:
        if is_internal_session(session_key) and issubclass(event_type, ContextCompactionEvent):
            return False
        policy = self._policy_for(route.channel)
        return notification_is_deliverable(
            event_type,
            publish_lifecycle=route.publish_lifecycle,
            interactive=policy.is_interactive(route),
        )

    def accepts_turn_event(
        self,
        run_id: str,
        session_key: str,
        event_type: type[AgentEvent],
    ) -> bool:
        binding = self._turns.get(run_id)
        if binding is None:
            return False
        return any(
            self._route_accepts(route, session_key, event_type)
            for route, _ in self._turn_targets(binding)
        )

    def _resolve_session_routes(
        self,
        session_key: str,
        generation: str | None,
    ) -> list[TurnRoute]:
        if is_internal_session(session_key):
            return []
        stored: list[SessionRoute] = self.route_store.list_routes(session_key)
        if not stored and self._legacy_session_metadata is not None:
            legacy = self._legacy_session_metadata(session_key)
            saved_route = legacy.get("_compaction_route") if isinstance(legacy, dict) else None
            if isinstance(saved_route, dict):
                saved = cast(dict[str, Any], saved_route)
                channel, chat_id = saved.get("channel"), saved.get("chat_id")
                metadata = saved.get("metadata", {})
                if isinstance(channel, str) and isinstance(chat_id, str) and isinstance(metadata, dict):
                    saved_gen = saved.get("generation")
                    stored.append(
                        SessionRoute(
                            channel=channel,
                            chat_id=chat_id,
                            metadata=dict(cast(dict[str, Any], metadata)),
                            generation=saved_gen if isinstance(saved_gen, str) else None,
                        )
                    )
        if not stored:
            for policy in self._policies:
                fallback = policy.default_session_route_from_key(session_key, generation)
                if fallback is not None:
                    stored.append(fallback)
                    break

        combined: list[SessionRoute] = list(stored)
        seen = {(route.channel, route.chat_id) for route in combined}
        for sub in self._session_subscribers.get(session_key, ()):
            key = (sub.channel, sub.chat_id)
            if key not in seen:
                seen.add(key)
                combined.append(sub)

        resolved: list[TurnRoute] = []
        for item in combined:
            policy = self._policy_for(item.channel)
            turn_route = policy.prepare_session_notification_route(item, generation)
            turn_route = dataclasses.replace(
                turn_route,
                interactive=policy.is_interactive(turn_route),
            )
            resolved.append(turn_route)
        return resolved

    def _scope_routes(
        self,
        scope_id: str,
        session_key: str,
        generation: str | None,
    ) -> list[TurnRoute]:
        cached = self._scopes.get(scope_id)
        if cached is not None:
            return cached
        routes = self._resolve_session_routes(session_key, generation)
        self._scopes[scope_id] = routes
        while len(self._scopes) > 2048:
            self._scopes.popitem(last=False)
        return routes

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
        routes = self._scope_routes(scope_id, session_key, generation)
        return any(
            self._route_accepts(route, session_key, event_type)
            for route in routes
        )

    def close_session_scope(self, scope_id: str) -> None:
        self._scopes.pop(scope_id, None)

    def runtime_event_context(
        self,
        run_id: str | None,
        *,
        fallback_msg: InboundMessage,
        session_key: str,
        for_lifecycle: bool = True,
        attributes: dict[str, Any] | None = None,
    ) -> RuntimeEventContext:
        binding = self._turns.get(run_id) if run_id is not None else None
        if binding is None:
            return RuntimeEventContext(
                channel=fallback_msg.channel,
                chat_id=fallback_msg.chat_id,
                session_key=session_key,
                session_generation=fallback_msg.session_generation,
                metadata=dict(fallback_msg.metadata or {}),
                attributes=dict(attributes or {}),
            )
        if for_lifecycle and not binding.route.publish_lifecycle:
            metadata = dict(binding.input_message.metadata or {})
            return RuntimeEventContext(
                channel=binding.input_message.channel,
                chat_id=binding.input_message.chat_id,
                session_key=session_key,
                session_generation=binding.session_generation,
                metadata=metadata,
                attributes=dict(attributes or {}),
            )
        return RuntimeEventContext(
            channel=binding.route.channel,
            chat_id=binding.route.chat_id,
            session_key=session_key,
            session_generation=binding.session_generation,
            metadata=dict(binding.route.metadata),
            attributes=dict(attributes or {}),
        )

    def input_route_info(
        self,
        msg: InboundMessage,
        session_key: str,
    ) -> TurnBindingInfo:
        route = self._resolve_input_route(msg, session_key)
        return TurnBindingInfo(
            run_id="",
            publish_lifecycle=route.publish_lifecycle,
            public_turn_id=route.turn_id,
            capabilities=self._capabilities_for_route(msg, session_key, route),
            channel=route.channel,
            chat_id=route.chat_id,
            metadata=dict(route.metadata),
        )

    def input_capabilities(
        self,
        msg: InboundMessage,
        session_key: str,
    ) -> SessionCapabilities:
        return self.input_route_info(msg, session_key).capabilities

    def session_capabilities(
        self,
        session_key: str,
    ) -> SessionCapabilities:
        routes = self._resolve_session_routes(session_key, generation=None)
        if routes:
            return self._capabilities_for_route(None, session_key, routes[0])
        if ":" in session_key:
            channel, chat_id = session_key.split(":", 1)
            return self._capabilities_for_route(
                None,
                session_key,
                TurnRoute(channel=channel, chat_id=chat_id),
            )
        return SessionCapabilities()

    def capture_reply_scope(
        self,
        msg: InboundMessage,
        session_key: str,
    ) -> str:
        run_id = uuid4().hex
        self.bind_turn(run_id, msg, session_key, unrouted=True)
        return run_id

    def restart_notice_target(
        self,
        session_key: str,
        *,
        fallback_msg: InboundMessage | None = None,
    ) -> tuple[str, str, dict[str, Any]] | None:
        if fallback_msg is not None and fallback_msg.channel:
            return (fallback_msg.channel, fallback_msg.chat_id, deepcopy(fallback_msg.metadata or {}))
        routes = self._resolve_session_routes(session_key, generation=None)
        if routes:
            primary = routes[0]
            return (primary.channel, primary.chat_id, deepcopy(primary.metadata))
        return None

    def validate_message_target(
        self,
        *,
        default_channel: str,
        default_chat_id: str,
        target_channel: str,
        explicit_chat_id: str | None,
    ) -> str | None:
        return self._policy_for(target_channel).validate_message_target(
            default_channel=default_channel,
            default_chat_id=default_chat_id,
            target_channel=target_channel,
            explicit_chat_id=explicit_chat_id,
        )

    def resolve_session_target(
        self,
        session_key: str,
    ) -> tuple[str, str, dict[str, Any]] | None:
        if is_internal_session(session_key):
            return None
        stored = self.route_store.primary_route(session_key)
        if stored is not None:
            return (stored.channel, stored.chat_id, deepcopy(stored.metadata))
        if self._legacy_session_metadata is not None:
            legacy = self._legacy_session_metadata(session_key)
            saved_route = legacy.get("_compaction_route") if isinstance(legacy, dict) else None
            if isinstance(saved_route, dict):
                saved = cast(dict[str, Any], saved_route)
                channel, chat_id = saved.get("channel"), saved.get("chat_id")
                metadata = saved.get("metadata", {})
                if isinstance(channel, str) and isinstance(chat_id, str) and isinstance(metadata, dict):
                    return (channel, chat_id, deepcopy(cast(dict[str, Any], metadata)))
        return None

    def prepare_automation_metadata(
        self,
        channel: str,
        metadata: dict[str, Any],
        *,
        kind: str,
        source_id: str,
        source_label: str | None = None,
    ) -> dict[str, Any]:
        return self._policy_for(channel).prepare_automation_metadata(
            channel,
            metadata,
            kind=kind,
            source_id=source_id,
            source_label=source_label,
        )

    async def admit_outbound_route(
        self,
        route: TurnRoute,
        session_key: str,
        expected_generation: str | None,
    ) -> TurnRoute:
        return await self._policy_for(route.channel).admit_outbound_route(
            route,
            session_key,
            expected_generation,
        )

    def get_turn_route(self, run_id: str) -> TurnRoute | None:
        """Inspect the active primary route bound to *run_id*."""
        binding = self._turns.get(run_id)
        return binding.route if binding is not None else None

    async def _handle_turn_output(self, event: TurnOutputEvent) -> None:
        run_id = event.context.run_id
        if run_id is None:
            return
        binding = self._turns.get(run_id)
        if binding is None:
            return
        inner = event.event
        is_stream = isinstance(inner, StreamDeltaEvent | StreamEndEvent)
        for route, _ in self._turn_targets(binding):
            if not self._route_accepts(route, event.context.session_key, type(inner)):
                continue
            metadata = deepcopy(route.metadata)
            if is_stream:
                if event.response_input_ids is not None:
                    metadata["response_input_ids"] = list(event.response_input_ids)
                if (
                    event.response_sources is not None
                    and self._route_accepts(route, event.context.session_key, ResponseSourceEvent)
                ):
                    metadata["response_sources"] = [
                        dataclasses.asdict(source) for source in event.response_sources
                    ]
            await self.bus.publish_event(
                inner,
                channel=route.channel,
                chat_id=route.chat_id,
                metadata=metadata,
            )

    async def _handle_turn_reply(self, reply: TurnReplyEvent) -> None:
        binding = self._turns.get(reply.context.run_id) if reply.context.run_id else None
        if reply.command_event is not None:
            await self._deliver_command_reply(reply, binding)
            return
        if reply.outbound_override is not None:
            await self._deliver_override_reply(reply, binding)
            return
        if binding is None:
            return
        if reply.empty_reply:
            lifecycle_channel = (
                binding.route.channel if binding.route.publish_lifecycle else binding.input_message.channel
            )
            lifecycle_chat_id = (
                binding.route.chat_id if binding.route.publish_lifecycle else binding.input_message.chat_id
            )
            lifecycle_metadata = (
                dict(binding.route.metadata)
                if binding.route.publish_lifecycle
                else dict(binding.input_message.metadata or {})
            )
            for route, is_primary in self._turn_targets(binding):
                if not is_primary:
                    continue
                policy = self._policy_for(lifecycle_channel)
                empty_msg = policy.project_empty_reply(
                    route,
                    reply,
                    lifecycle_channel=lifecycle_channel,
                    lifecycle_chat_id=lifecycle_chat_id,
                    lifecycle_metadata=lifecycle_metadata,
                )
                if empty_msg is not None:
                    await self.bus.publish_outbound(empty_msg)
            return

        for route, is_primary in self._turn_targets(binding):
            policy = self._policy_for(route.channel)
            if not policy.should_publish_reply(route, reply):
                continue
            outbound = self._build_outbound_for_route(route, reply, is_primary=is_primary)
            await self.bus.publish_outbound(outbound)

    async def _deliver_command_reply(
        self,
        reply: TurnReplyEvent,
        binding: _ActiveTurnBinding | None,
    ) -> None:
        assert reply.command_event is not None
        targets: list[tuple[TurnRoute, bool]] = []
        if binding is not None:
            targets = self._turn_targets(binding)
        else:
            routes = self._resolve_session_routes(
                reply.context.session_key,
                reply.context.session_generation,
            )
            if routes:
                targets = [(route, idx == 0) for idx, route in enumerate(routes)]
        for route, is_primary in targets:
            policy = self._policy_for(route.channel)
            if not policy.should_publish_reply(route, reply):
                continue
            metadata = {**deepcopy(route.metadata), **reply.reply_metadata}
            if is_primary and reply.response_input_ids is not None:
                metadata["response_input_ids"] = list(reply.response_input_ids)
            outbound = OutboundMessage(
                channel=route.channel,
                chat_id=route.chat_id,
                content="",
                metadata=metadata,
                event=reply.command_event,
                delivery=reply.delivery if is_primary else None,
                sent=reply.sent if is_primary else None,
            )
            await self.bus.publish_outbound(outbound)

    async def _deliver_override_reply(
        self,
        reply: TurnReplyEvent,
        binding: _ActiveTurnBinding | None,
    ) -> None:
        response = reply.outbound_override
        assert response is not None
        if binding is not None:
            primary = binding.route
            same_route = (response.channel, response.chat_id) == (primary.channel, primary.chat_id)
            extra_meta: dict[str, Any] = {}
            generation = primary.metadata.get(HISTORY_GENERATION_METADATA_KEY)
            if same_route and generation is not None:
                extra_meta[HISTORY_GENERATION_METADATA_KEY] = generation
            if reply.response_sources is not None and reply.failure is None:
                extra_meta["response_sources"] = [
                    dataclasses.asdict(source) for source in reply.response_sources
                ]
            if same_route and reply.response_input_ids is not None:
                extra_meta["response_input_ids"] = list(reply.response_input_ids)
            if extra_meta:
                response = dataclasses.replace(response, metadata={**response.metadata, **extra_meta})

            target_route = primary if same_route else TurnRoute(
                channel=response.channel,
                chat_id=response.chat_id,
                metadata=dict(response.metadata),
                publish_lifecycle=primary.publish_lifecycle,
            )
            policy = self._policy_for(response.channel)
            if policy.should_publish_reply(target_route, reply):
                if reply.delivery is not None:
                    response = dataclasses.replace(response, delivery=reply.delivery)
                await self.bus.publish_outbound(response)

            # Fan out to any additional live session subscribers on the same session.
            for sub_route, is_primary in self._turn_targets(binding):
                if is_primary:
                    continue
                if (sub_route.channel, sub_route.chat_id) == (response.channel, response.chat_id):
                    continue
                sub_policy = self._policy_for(sub_route.channel)
                if not sub_policy.should_publish_reply(sub_route, reply):
                    continue
                sub_meta = {**deepcopy(sub_route.metadata)}
                if "latency_ms" in response.metadata:
                    sub_meta["latency_ms"] = response.metadata["latency_ms"]
                if "response_sources" in response.metadata:
                    sub_meta["response_sources"] = response.metadata["response_sources"]
                if reply.response_input_ids is not None:
                    sub_meta["response_input_ids"] = list(reply.response_input_ids)
                await self.bus.publish_outbound(
                    OutboundMessage(
                        channel=sub_route.channel,
                        chat_id=sub_route.chat_id,
                        content=response.content,
                        media=list(response.media),
                        buttons=[list(row) for row in response.buttons],
                        metadata=sub_meta,
                        event=response.event,
                    )
                )
            return

        # Inline/untracked override (e.g. inline slash command with no active turn binding).
        policy = self._policy_for(response.channel)
        inline_route = TurnRoute(
            channel=response.channel,
            chat_id=response.chat_id,
            metadata=dict(response.metadata),
        )
        if policy.should_publish_reply(inline_route, reply):
            if reply.delivery is not None:
                response = dataclasses.replace(response, delivery=reply.delivery)
            await self.bus.publish_outbound(response)

    @staticmethod
    def _build_outbound_for_route(
        route: TurnRoute,
        reply: TurnReplyEvent,
        *,
        is_primary: bool,
    ) -> OutboundMessage:
        metadata = deepcopy(route.metadata)
        if reply.failure is not None:
            return OutboundMessage(
                channel=route.channel,
                chat_id=route.chat_id,
                content="",
                metadata=metadata,
                event=reply.failure,
                delivery=reply.delivery if is_primary else None,
            )
        if reply.is_background:
            if route.publish_lifecycle and reply.latency_ms is not None:
                metadata["latency_ms"] = int(reply.latency_ms)
            event = StreamedResponseEvent() if route.publish_lifecycle and reply.streamed else None
            content = reply.content or "Background task completed."
        else:
            if reply.latency_ms is not None:
                metadata["latency_ms"] = int(reply.latency_ms)
            event = StreamedResponseEvent() if reply.streamed else None
            content = reply.content
        if reply.response_sources is not None:
            metadata["response_sources"] = [
                dataclasses.asdict(source) for source in reply.response_sources
            ]
        if reply.response_input_ids is not None:
            metadata["response_input_ids"] = list(reply.response_input_ids)
        return OutboundMessage(
            channel=route.channel,
            chat_id=route.chat_id,
            content=content,
            metadata=metadata,
            event=event,
            delivery=reply.delivery if is_primary else None,
        )

    async def _handle_session_notification(self, notification: SessionNotificationEvent) -> None:
        if is_internal_session(notification.session_key):
            return
        routes = self._scope_routes(
            notification.scope_id,
            notification.session_key,
            notification.session_generation,
        )
        for route in routes:
            if not self._route_accepts(
                route,
                notification.session_key,
                type(notification.event),
            ):
                continue
            await self.bus.publish_event(
                notification.event,
                channel=route.channel,
                chat_id=route.chat_id,
                metadata=deepcopy(route.metadata),
            )
