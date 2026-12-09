from __future__ import annotations

import time
from collections.abc import Callable, Generator
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import dataclass, replace
from typing import Any, cast
from uuid import uuid4

from loguru import logger

from nanobot.agent.tools.context import current_request_context
from nanobot.bus.events import INBOUND_META_USER_SHELL, InboundMessage
from nanobot.bus.outbound_events import (
    GoalStateSyncEvent,
    GoalStatusEvent,
    RuntimeModelUpdatedEvent,
    SessionUpdatedEvent,
    TurnEndEvent,
    TurnModelUpdatedEvent,
    UserInputEvent,
    outbound_message_for_event,
)
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import (
    GoalStateChanged,
    RuntimeEventContext,
    RuntimeModelChanged,
    SessionTurnStarted,
    SubagentTaskChanged,
    TurnCompleted,
    TurnRunStatusChanged,
    TurnRuntimeAdmitted,
    UserInputAccepted,
)
from nanobot.bus.session_events import SessionCapabilities, TurnReplyEvent
from nanobot.channels.delivery_router import DefaultChannelDeliveryPolicy, TurnRoute
from nanobot.channels.route_store import SessionRoute
from nanobot.providers.base import LLMUsage
from nanobot.providers.fallback_provider import FallbackModelObserver, FallbackModelSelection
from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY
from nanobot.session.manager import Session, SessionManager
from nanobot.session.session_messages import (
    SESSION_MESSAGE_METADATA_KEY,
    session_message_envelope,
    session_message_public_metadata,
)
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.webui.goal_state import goal_state_ws_blob
from nanobot.webui.metadata import (
    WEBSOCKET_TURN_OWNER_METADATA_KEY,
    WEBUI_MESSAGE_SOURCE_METADATA_KEY,
    WEBUI_TURN_METADATA_KEY,
)
from nanobot.webui.recovery import RecoveryCoordinator
from nanobot.webui.session_identity import (
    channel_session_chat_id,
    is_webui_session_key,
    webui_display_session_key,
    webui_session_key,
)
from nanobot.webui.star_prompt import update_star_prompt
from nanobot.webui.transcript import WebUITranscriptRecorder

WEBUI_SESSION_METADATA_KEY = "webui"

# Latest active turn projection per ``chat_id`` (websocket only). It survives browser refresh
# while the gateway process stays up and is implicitly dropped on restart.
_WEBSOCKET_TURN_WALL_STARTED_AT: dict[str, float] = {}
_WEBSOCKET_TURN_IDS: dict[str, str] = {}
_WEBSOCKET_TURN_OWNERS: dict[str, str] = {}


@dataclass(frozen=True)
class _WebsocketTurn:
    started_at: float
    turn_id: str | None
    transcript_persistence_failed: bool = False
    ended: bool = False


# In-flight owners and any retained transcript-recovery markers, in admission
# order. The three maps above remain the latest-owner projection for the HTTP API.
_WEBSOCKET_ACTIVE_TURNS: dict[str, dict[str, _WebsocketTurn]] = {}


def _sync_websocket_turn_projection(chat_id: str) -> None:
    turns = _WEBSOCKET_ACTIVE_TURNS.get(chat_id)
    if not turns:
        _WEBSOCKET_ACTIVE_TURNS.pop(chat_id, None)
        _WEBSOCKET_TURN_WALL_STARTED_AT.pop(chat_id, None)
        _WEBSOCKET_TURN_IDS.pop(chat_id, None)
        _WEBSOCKET_TURN_OWNERS.pop(chat_id, None)
        return

    owner = next(reversed(turns))
    turn = turns[owner]
    _WEBSOCKET_TURN_WALL_STARTED_AT[chat_id] = turn.started_at
    _WEBSOCKET_TURN_OWNERS[chat_id] = owner
    if turn.turn_id is None:
        _WEBSOCKET_TURN_IDS.pop(chat_id, None)
    else:
        _WEBSOCKET_TURN_IDS[chat_id] = turn.turn_id


def mark_webui_session(session: Session, metadata: dict[str, Any]) -> bool:
    """Persist a WebUI marker only when the inbound websocket frame opted in."""
    if metadata.get(WEBUI_SESSION_METADATA_KEY) is not True:
        return False
    session.metadata[WEBUI_SESSION_METADATA_KEY] = True
    return True


def websocket_turn_wall_started_at(chat_id: str) -> float | None:
    """Return the start time for the latest transcript owner, even if retired."""
    return _WEBSOCKET_TURN_WALL_STARTED_AT.get(chat_id)


def websocket_turn_id(chat_id: str) -> str | None:
    """Return the latest transcript owner's WebUI identity, even if retired."""
    return _WEBSOCKET_TURN_IDS.get(chat_id)


def live_websocket_turns(chat_id: str) -> tuple[tuple[float, str | None], ...]:
    """Return queued/running owners, excluding retired transcript-recovery markers."""
    turns = _WEBSOCKET_ACTIVE_TURNS.get(chat_id)
    if turns is None:
        return ()
    # HTTP session lists also sample from a reader thread.
    return tuple((turn.started_at, turn.turn_id) for turn in turns.copy().values() if not turn.ended)


def latest_live_websocket_turn(chat_id: str) -> tuple[float, str | None] | None:
    """Return the latest queued or running turn for status and admission."""
    turns = live_websocket_turns(chat_id)
    return turns[-1] if turns else None


def register_queued_websocket_turn_if_idle(
    chat_id: str,
    turn_id: str | None,
) -> str | None:
    """Track an accepted WebUI turn while it waits for AgentLoop admission."""
    if latest_live_websocket_turn(chat_id) is not None:
        return None
    owner = uuid4().hex
    _WEBSOCKET_ACTIVE_TURNS.setdefault(chat_id, {})[owner] = _WebsocketTurn(
        started_at=time.time(),
        turn_id=turn_id,
    )
    _sync_websocket_turn_projection(chat_id)
    return owner


def websocket_turn_owner_is_registered(
    chat_id: str,
    owner: str,
    turn_id: str | None,
) -> bool:
    """Return whether websocket ingress registered this owner for the turn."""
    turn = _WEBSOCKET_ACTIVE_TURNS.get(chat_id, {}).get(owner)
    return turn is not None and turn.turn_id == turn_id


def websocket_turn_transcript_persistence_failed(
    chat_id: str,
    owner: str | None = None,
) -> bool:
    """Return whether one active owner has an incomplete canonical transcript."""
    turns = _WEBSOCKET_ACTIVE_TURNS.get(chat_id)
    if not turns:
        return False
    selected_owner = owner or next(reversed(turns))
    turn = turns.get(selected_owner)
    return turn.transcript_persistence_failed if turn is not None else False


def mark_websocket_turn_transcript_persistence_failed(
    chat_id: str,
    owner: str | None,
) -> bool:
    """Remember that this owner's canonical transcript may be incomplete."""
    if not owner:
        return False
    turns = _WEBSOCKET_ACTIVE_TURNS.get(chat_id)
    if turns is None or owner not in turns:
        return False
    turns[owner] = replace(turns[owner], transcript_persistence_failed=True)
    return True


def clear_websocket_turn_if_current(
    chat_id: str,
    owner: str | None,
    *,
    preserve_persistence_failure: bool = False,
) -> bool:
    """Retire one owner, optionally keeping its transcript-recovery marker."""
    if not owner:
        return False
    turns = _WEBSOCKET_ACTIVE_TURNS.get(chat_id)
    if turns is None or owner not in turns:
        return False
    if preserve_persistence_failure and turns[owner].transcript_persistence_failed:
        turns[owner] = replace(turns[owner], ended=True)
        return False
    turns.pop(owner)
    _sync_websocket_turn_projection(chat_id)
    return True


def clear_websocket_turns(chat_id: str) -> None:
    """Forget every in-process turn projection for a discarded chat."""
    _WEBSOCKET_ACTIVE_TURNS.pop(chat_id, None)
    _sync_websocket_turn_projection(chat_id)


async def publish_turn_run_status(
    bus: MessageBus,
    msg: InboundMessage,
    status: str,
    *,
    started_at: float | None = None,
) -> None:
    """Notify WebSocket clients while a user turn is executing (timing strip)."""
    if msg.channel != "websocket":
        return
    cid = str(msg.chat_id)
    started_at_event: float | None = None
    if status == "running":
        if isinstance(started_at, int | float) and started_at > 0:
            t0 = float(started_at)
        else:
            t0 = time.time()
        started_at_event = t0
        owner = msg.metadata.get(WEBSOCKET_TURN_OWNER_METADATA_KEY)
        if not isinstance(owner, str) or not owner:
            owner = uuid4().hex
            msg.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] = owner
        turn_id = msg.metadata.get(WEBUI_TURN_METADATA_KEY)
        current_turn_id = turn_id if isinstance(turn_id, str) and turn_id else None
        turns = _WEBSOCKET_ACTIVE_TURNS.setdefault(cid, {})
        # Re-registration makes this owner the latest projection.
        turns.pop(owner, None)
        turns[owner] = _WebsocketTurn(started_at=t0, turn_id=current_turn_id)
        _sync_websocket_turn_projection(cid)
    await bus.publish_outbound(
        outbound_message_for_event(
            channel=msg.channel,
            chat_id=cid,
            event=GoalStatusEvent(status=status, started_at=started_at_event),
            metadata=msg.metadata,
        ),
    )

@dataclass(frozen=True)
class WebuiTurnRoutePolicy(DefaultChannelDeliveryPolicy):
    """WebSocket/WebUI delivery policy: turn ownership, generation admission, interactive events."""

    sessions: SessionManager | None = None

    def matches(self, channel: str) -> bool:
        return channel == "websocket"

    def is_interactive(self, route: TurnRoute) -> bool:
        return route.channel == "websocket"

    def enrich_route(
        self,
        msg: InboundMessage,
        session_key: str,
        route: TurnRoute,
    ) -> TurnRoute:
        return self(msg, session_key, route)

    def __call__(
        self,
        msg: InboundMessage,
        session_key: str,
        route: TurnRoute,
    ) -> TurnRoute:
        """Make an independently dispatched agent turn visible in WebUI."""
        routed = route
        kind = msg.effective_input_kind
        internal_user_input = kind == "session_message" and msg.is_user_input
        if (
            self.sessions is not None
            and (kind == "subagent_result" or internal_user_input)
            and route.channel == "websocket"
        ):
            metadata_snapshot = self.sessions.state.peek_metadata(session_key)
            if metadata_snapshot is not None and metadata_snapshot.get(WEBUI_SESSION_METADATA_KEY) is True:
                metadata = dict(route.metadata)
                turn_prefix = "session-input" if internal_user_input else "subagent"
                metadata.update({
                    WEBUI_SESSION_METADATA_KEY: True,
                    "_wants_stream": True,
                    WEBUI_TURN_METADATA_KEY: f"{turn_prefix}:{uuid4().hex}",
                })
                routed = replace(route, metadata=metadata, publish_lifecycle=True)

        if self.sessions is not None and routed.channel == "websocket" and routed.publish_lifecycle:
            metadata = dict(routed.metadata)
            turn_id = metadata.get(WEBUI_TURN_METADATA_KEY)
            current_turn_id = turn_id if isinstance(turn_id, str) and turn_id else None
            queued_owner = metadata.get(WEBSOCKET_TURN_OWNER_METADATA_KEY)
            owner = (
                queued_owner
                if (
                    msg.channel == "websocket"
                    and isinstance(queued_owner, str)
                    and websocket_turn_owner_is_registered(
                        str(msg.chat_id),
                        queued_owner,
                        current_turn_id,
                    )
                )
                else uuid4().hex
            )
            metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] = owner
            routed = replace(routed, metadata=metadata, turn_id=current_turn_id)
            # Direct websocket turns publish their final idle transition from
            # the original input message. Carry the same server-owned identity
            # there, overwriting any untrusted client-supplied value.
            if msg.channel == "websocket":
                msg.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] = owner
                if not is_webui_session_key(session_key):
                    # The browser owns this reply, not the native channel's idle notifications.
                    routed = replace(routed, persist_notification_route=False)

        return routed

    async def admit_route(
        self,
        route: TurnRoute,
        session_key: str,
        generation: str,
        *,
        previous_generation: str | None = None,
    ) -> TurnRoute:
        if route.channel != "websocket":
            return route
        metadata = dict(route.metadata)
        stored_generation = metadata.get(HISTORY_GENERATION_METADATA_KEY)
        if stored_generation is None or stored_generation == previous_generation:
            metadata[HISTORY_GENERATION_METADATA_KEY] = generation
        updated = replace(route, metadata=metadata)
        if self.sessions is None:
            return updated
        return await self.admit(updated, session_key, generation)

    async def admit(self, route: TurnRoute, session_key: str, generation: str | None) -> TurnRoute:
        """Bind replies to the display destination's admitted lifetime."""
        if route.channel != "websocket":
            return route
        target_key = webui_display_session_key(route.chat_id)
        metadata = dict(route.metadata)
        if target_key == session_key and generation is not None:
            metadata.setdefault(HISTORY_GENERATION_METADATA_KEY, generation)
            return replace(route, metadata=metadata)
        if self.sessions is None:
            return replace(route, metadata=metadata)
        revision = await self.sessions.state.project_history(target_key, lambda history: history.revision)
        if revision is None:
            raise SessionConflictError("display destination is no longer active")
        admitted = metadata.get(HISTORY_GENERATION_METADATA_KEY)
        # An admitted display destination must still be current.
        if admitted not in (None, generation, revision[0]):
            raise SessionConflictError("display destination generation was replaced")
        metadata[HISTORY_GENERATION_METADATA_KEY] = revision[0]
        return replace(route, metadata=metadata)

    def should_publish_reply(
        self,
        route: TurnRoute,
        reply: TurnReplyEvent,
    ) -> bool:
        # A websocket turn_end already carries the failure. A standalone notice
        # has no such lifecycle event and must reach the destination.
        return not (reply.failure is not None and route.channel == "websocket" and reply.publish_completion)

    def default_session_route_from_key(
        self,
        session_key: str,
        generation: str | None,
    ) -> SessionRoute | None:
        parts = session_key.split(":", 1)
        if len(parts) == 2 and parts[0] == "websocket":
            return SessionRoute(
                channel="websocket",
                chat_id=parts[1],
                metadata={},
                generation=generation,
                interactive=True,
            )
        return None

    def prepare_session_notification_route(
        self,
        route: SessionRoute,
        generation: str | None,
    ) -> TurnRoute:
        metadata = deepcopy(route.metadata)
        effective_generation = route.generation if route.generation is not None else generation
        if effective_generation is not None:
            metadata.setdefault(HISTORY_GENERATION_METADATA_KEY, effective_generation)
        return TurnRoute(
            channel=route.channel,
            chat_id=route.chat_id,
            metadata=metadata,
            publish_lifecycle=False,
            interactive=True,
        )

    def capabilities_for(
        self,
        msg: InboundMessage | None,
        session_key: str,
        route: TurnRoute,
    ) -> SessionCapabilities:
        meta = route.metadata
        is_webui = meta.get(WEBUI_SESSION_METADATA_KEY) is True
        return SessionCapabilities(
            supports_workspace_scope=(
                route.channel == "websocket" and is_webui_session_key(session_key)
            ),
            supports_user_shell=(
                route.channel == "websocket"
                and is_webui
                and meta.get(INBOUND_META_USER_SHELL) is True
            ),
            chat_ui_surface=route.channel == "websocket" and is_webui,
            interactive=route.channel == "websocket",
        )

    def validate_message_target(
        self,
        *,
        default_channel: str,
        default_chat_id: str,
        target_channel: str,
        explicit_chat_id: str | None,
    ) -> str | None:
        if (
            default_channel == "websocket"
            and target_channel == "websocket"
            and explicit_chat_id is not None
            and str(explicit_chat_id).strip() != ""
            and str(explicit_chat_id).strip() != str(default_chat_id).strip()
        ):
            return (
                "Error: chat_id does not match the active WebSocket conversation. "
                "Omit chat_id (and usually channel) so delivery uses the current "
                "conversation id from context — WebSocket client_id strings "
                "(e.g. anon-…) are not chat ids."
            )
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
        if channel != "websocket":
            return super().prepare_automation_metadata(
                channel,
                metadata,
                kind=kind,
                source_id=source_id,
                source_label=source_label,
            )
        out = dict(metadata)
        out.pop(WEBUI_TURN_METADATA_KEY, None)
        if kind == "cron":
            out[WEBUI_SESSION_METADATA_KEY] = True
            out[WEBUI_TURN_METADATA_KEY] = f"cron:{source_id}:{uuid4().hex}"
            source: dict[str, str] = {"kind": "cron"}
            if source_label:
                source["label"] = source_label
            out[WEBUI_MESSAGE_SOURCE_METADATA_KEY] = source
        elif kind == "local_trigger":
            out[WEBUI_TURN_METADATA_KEY] = f"trigger:{source_id}:{uuid4().hex}"
            source = {"kind": "local_trigger"}
            if source_label:
                source["label"] = source_label
            out[WEBUI_MESSAGE_SOURCE_METADATA_KEY] = source
        return out

    async def admit_outbound_route(
        self,
        route: TurnRoute,
        session_key: str,
        expected_generation: str | None,
    ) -> TurnRoute:
        return await self.admit(route, session_key, expected_generation)


def build_webui_fallback_model_observer(bus: MessageBus) -> FallbackModelObserver:
    """Translate provider fallback choices into chat-scoped WebUI events."""

    async def _publish(selection: FallbackModelSelection) -> None:
        context = current_request_context()
        if context is None or context.channel != "websocket":
            return
        chat_id = str(context.chat_id or "").strip()
        if not chat_id:
            return
        await bus.publish_outbound(
            outbound_message_for_event(
                channel=context.channel,
                chat_id=chat_id,
                event=TurnModelUpdatedEvent(
                    model=selection.model,
                    model_preset=(
                        context.runtime.model_preset
                        if context.runtime is not None
                        else None
                    ),
                    fallback=True,
                    reauth_provider=selection.reauth_provider,
                ),
                metadata=context.metadata,
            )
        )

    return _publish


@dataclass
class WebuiTurnCoordinator:
    """Translate generic runtime events into WebUI/WebSocket wire messages."""

    bus: MessageBus
    sessions: SessionManager
    recovery: RecoveryCoordinator | None = None

    def subscribe(self) -> Callable[[], None]:
        """Subscribe this coordinator to runtime events."""
        unsubscribe = [
            self.bus.subscribe(
                self._handle_user_input_accepted,
                UserInputAccepted,
            ),
            self.bus.subscribe(
                self._handle_session_turn_started,
                SessionTurnStarted,
            ),
            self.bus.subscribe(
                self._handle_run_status_changed,
                TurnRunStatusChanged,
            ),
            self.bus.subscribe(
                self._handle_turn_runtime_admitted,
                TurnRuntimeAdmitted,
            ),
            self.bus.subscribe(
                self._handle_turn_completed_event,
                TurnCompleted,
            ),
            self.bus.subscribe(
                self._handle_goal_state_changed,
                GoalStateChanged,
            ),
            self.bus.subscribe(self._handle_subagent_task_changed, SubagentTaskChanged),
            self.bus.subscribe(
                self._handle_runtime_model_changed,
                RuntimeModelChanged,
            ),
        ]

        def _unsubscribe() -> None:
            for fn in reversed(unsubscribe):
                fn()

        return _unsubscribe

    @contextmanager
    def connected(self) -> Generator[None, None, None]:
        """Keep connections alive through shutdown, then release the coordinator."""
        disconnect = self.subscribe()
        try:
            yield
        finally:
            disconnect()

    @staticmethod
    def _ctx_msg(ctx: RuntimeEventContext) -> InboundMessage:
        return InboundMessage(
            channel=ctx.channel,
            sender_id="runtime",
            chat_id=ctx.chat_id,
            content="",
            metadata=dict(ctx.metadata or {}),
            session_key_override=ctx.session_key,
            session_generation=ctx.session_generation,
        )

    @staticmethod
    def _is_websocket_event(ctx: RuntimeEventContext) -> bool:
        return ctx.channel == "websocket"

    async def _handle_user_input_accepted(self, event: UserInputAccepted) -> None:
        envelope = session_message_envelope(event.context.metadata)
        session_key = event.context.session_key
        is_session_message = (
            event.input_kind == "session_message" or event.context.channel == "system"
        )
        if (
            not is_session_message
            or envelope is None
            or envelope["target_session_key"] != session_key
            or not is_webui_session_key(session_key)
        ):
            return
        persisted = await self.sessions.state.read_metadata(session_key)
        metadata_value: object = persisted.get("metadata") if persisted is not None else None
        metadata = (
            cast(dict[str, Any], metadata_value)
            if isinstance(metadata_value, dict)
            else None
        )
        if metadata is None or metadata.get(WEBUI_SESSION_METADATA_KEY) is not True:
            return
        public_metadata = session_message_public_metadata(envelope)
        revision = await self.sessions.state.project_history(session_key, lambda history: history.revision)
        if revision is None:
            return
        generation = event.context.session_generation or revision[0]
        metadata = {SESSION_MESSAGE_METADATA_KEY: envelope, HISTORY_GENERATION_METADATA_KEY: generation}
        if not await WebUITranscriptRecorder(self.sessions).append_user_message(
            session_key.split(":", 1)[1], event.content, metadata=metadata,
        ):
            logger.warning("Failed to persist session input {}", envelope["message_id"])
            return
        await self.bus.publish_outbound(outbound_message_for_event(
            channel="websocket",
            chat_id=session_key.split(":", 1)[1],
            event=UserInputEvent(
                content=event.content,
                created_at_ms=envelope["created_at_ms"],
                input_id=f"session-message:{envelope['message_id']}",
                provenance={"session_message": public_metadata},
            ),
        ))

    async def _handle_session_turn_started(self, event: SessionTurnStarted) -> None:
        if (self._is_websocket_event(event.context)
                and is_webui_session_key(event.context.session_key)
                and event.context.metadata.get(WEBUI_SESSION_METADATA_KEY) is True):
            await self.sessions.state.update_metadata(
                event.context.session_key,
                {WEBUI_SESSION_METADATA_KEY: True},
                expected_generation=event.context.session_generation,
                create_if_missing=False,
            )

    async def _handle_run_status_changed(self, event: TurnRunStatusChanged) -> None:
        ctx = event.context
        if self._is_websocket_event(ctx):
            await publish_turn_run_status(
                self.bus, self._ctx_msg(ctx), event.status, started_at=event.started_at,
            )
            return
        chat_id = channel_session_chat_id(ctx.session_key)
        if chat_id is None or ctx.session_generation is None:
            return
        owner = f"channel:{ctx.session_generation}"
        if event.status == "running":
            header = await self.sessions.state.read_header(ctx.session_key)
            if (header is None or header.generation != ctx.session_generation
                    or not self.sessions.types.public_history(header.metadata)):
                return
        elif event.status != "idle" or not clear_websocket_turn_if_current(chat_id, owner):
            return
        # Mirror lifecycle only. External text still goes to the actual channel,
        # and the WebUI reads the durable result when that turn finishes.
        await publish_turn_run_status(
            self.bus,
            InboundMessage(
                channel="websocket", sender_id="runtime", chat_id=chat_id, content="",
                metadata={WEBSOCKET_TURN_OWNER_METADATA_KEY: owner},
            ),
            event.status, started_at=event.started_at,
        )
        await self.bus.publish_event(
            SessionUpdatedEvent(scope="metadata" if event.status == "running" else "thread"),
            channel="websocket", chat_id=chat_id,
        )

    async def _handle_turn_runtime_admitted(self, event: TurnRuntimeAdmitted) -> None:
        if not self._is_websocket_event(event.context):
            return
        await self.bus.publish_outbound(
            outbound_message_for_event(
                channel=event.context.channel,
                chat_id=event.context.chat_id,
                event=TurnModelUpdatedEvent(
                    model=event.runtime.model,
                    model_preset=event.runtime.model_preset,
                    context_window_tokens=event.runtime.context_window_tokens,
                ),
                metadata=event.context.metadata,
            )
        )

    async def _handle_turn_completed_event(self, event: TurnCompleted) -> None:
        if not self._is_websocket_event(event.context):
            return
        msg = self._ctx_msg(event.context)
        await self.handle_turn_end(
            msg,
            session_key=event.context.session_key,
            latency_ms=event.latency_ms,
            usage=event.usage,
            round_usages=event.round_usages,
            context_window_tokens=(
                event.runtime.context_window_tokens if event.runtime is not None else None
            ),
            outcome=event.outcome,
            failure_kind=event.failure_kind,
            failure_error_kind=event.failure_error_kind,
            failure_attempts=event.failure_attempts,
        )
        if self.recovery is not None and is_webui_session_key(event.context.session_key):
            runtime = event.runtime
            failure_provider = (
                getattr(runtime.provider, "provider_name", None)
                if runtime is not None else None
            )
            failure_model = runtime.model if runtime is not None else None
            await self.recovery.turn_completed(
                event.context.session_key,
                failure_kind=event.failure_kind,
                failure_error_kind=event.failure_error_kind,
                failure_provider=failure_provider if isinstance(failure_provider, str) else None,
                failure_model=failure_model,
                failure_detail=event.failure_message,
            )
        if event.outcome == "completed" and is_webui_session_key(event.context.session_key):
            turn_id = event.context.metadata.get(WEBUI_TURN_METADATA_KEY)
            if isinstance(turn_id, str) and turn_id:
                try:
                    update_star_prompt("completed", turn_id=turn_id)
                except (OSError, ValueError, TimeoutError):
                    logger.warning("Could not persist Star invitation usage")

    async def _handle_goal_state_changed(self, event: GoalStateChanged) -> None:
        if not self._is_websocket_event(event.context):
            return
        cid = str(event.context.chat_id or "").strip()
        if not cid:
            return
        await self.bus.publish_outbound(
            outbound_message_for_event(
                channel=event.context.channel,
                chat_id=cid,
                event=GoalStateSyncEvent(
                    goal_state=goal_state_ws_blob(event.session_metadata),
                ),
                metadata=event.context.metadata,
            ),
        )

    async def _handle_subagent_task_changed(self, event: SubagentTaskChanged) -> None:
        ctx = event.context
        if self._is_websocket_event(ctx) and ctx.session_key == webui_session_key(ctx.chat_id):
            chat_id = ctx.chat_id
        elif not ctx.channel and is_webui_session_key(ctx.session_key):
            chat_id = ctx.session_key.split(":", 1)[1]
        else:
            return
        await self.bus.publish_event(event, channel="websocket", chat_id=chat_id)

    async def _handle_runtime_model_changed(self, event: RuntimeModelChanged) -> None:
        await self.bus.publish_outbound(
            outbound_message_for_event(
                channel="websocket",
                chat_id="*",
                event=RuntimeModelUpdatedEvent(
                    model=event.model,
                    model_preset=event.model_preset,
                ),
            )
        )

    async def handle_turn_end(
        self,
        msg: InboundMessage,
        *,
        session_key: str,
        latency_ms: int | None,
        usage: LLMUsage | None = None,
        round_usages: tuple[LLMUsage, ...] = (),
        context_window_tokens: int | None = None,
        outcome: str = "completed",
        failure_kind: str | None = None,
        failure_error_kind: str | None = None,
        failure_attempts: int | None = None,
    ) -> None:
        if msg.channel != "websocket":
            return

        if is_webui_session_key(session_key):
            session = await self.sessions.state.get_header(session_key)
        else:
            session = await self.sessions.state.read_header(session_key)
            if session is None or (msg.session_generation is not None and session.generation != msg.session_generation):
                return
        await self.bus.publish_outbound(
            outbound_message_for_event(
                channel=msg.channel,
                chat_id=msg.chat_id,
                event=TurnEndEvent(
                    latency_ms=latency_ms,
                    goal_state=goal_state_ws_blob(session.metadata),
                    usage=usage,
                    round_usages=round_usages,
                    context_window_tokens=context_window_tokens,
                    outcome=outcome,
                    failure_kind=failure_kind,
                    failure_error_kind=failure_error_kind,
                    failure_attempts=failure_attempts,
                ),
                metadata=msg.metadata,
            )
        )
