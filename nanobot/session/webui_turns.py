from __future__ import annotations

import time
from collections.abc import Callable, Generator
from contextlib import contextmanager
from dataclasses import dataclass, replace
from typing import Any, cast
from uuid import uuid4

from loguru import logger

from nanobot.agent.subagent import SUBAGENT_RUN_META
from nanobot.agent.tools.context import BACKGROUND_CHECK_META, current_request_context
from nanobot.bus.events import InboundMessage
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
    TurnCompleted,
    TurnRunStatusChanged,
    TurnRuntimeAdmitted,
    UserInputAccepted,
)
from nanobot.channels.notification_routes import TurnRoute
from nanobot.command.application import builtin_command_starts_agent_turn
from nanobot.providers.base import LLMUsage
from nanobot.providers.fallback_provider import FallbackModelObserver, FallbackModelSelection
from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import PENDING_FOLLOWUP_ID_KEY
from nanobot.session.session_messages import (
    SESSION_MESSAGE_METADATA_KEY,
    session_message_envelope,
    session_message_public_metadata,
)
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.session.turn_continuation import internal_continuation_inbound
from nanobot.webui.goal_state import goal_state_ws_blob
from nanobot.webui.metadata import (
    WEBSOCKET_TURN_OWNER_METADATA_KEY,
    WEBUI_MESSAGE_SOURCE_METADATA_KEY,
    WEBUI_SESSION_TOOLS_METADATA_KEY,
    WEBUI_SYSTEM_COMMAND_TURN_PREFIX,
    WEBUI_TURN_METADATA_KEY,
)
from nanobot.webui.recovery import RecoveryCoordinator
from nanobot.webui.session_identity import (
    channel_session_chat_id,
    is_webui_session_key,
    webui_chat_id,
    webui_display_session_key,
)
from nanobot.webui.sidebar_state import ensure_webui_archives_imported
from nanobot.webui.star_prompt import update_star_prompt
from nanobot.webui.transcript import WebUITranscriptRecorder

WEBUI_SESSION_METADATA_KEY = "webui"
_WEBSOCKET_TURN_WALL_STARTED_AT: dict[str, float] = {}
_WEBSOCKET_TURN_IDS: dict[str, str] = {}
_WEBSOCKET_TURN_OWNERS: dict[str, str] = {}

@dataclass(frozen=True)
class _WebsocketTurn:
    started_at: float
    turn_id: str | None
    transcript_persistence_failed: bool = False
    ended: bool = False
_WEBSOCKET_ACTIVE_TURNS: dict[str, dict[str, _WebsocketTurn]] = {}

def _sync_websocket_turn_projection(chat_id: str) -> None:
    if not (turns := _WEBSOCKET_ACTIVE_TURNS.get(chat_id)):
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

def websocket_turn_wall_started_at(chat_id: str) -> float | None: return _WEBSOCKET_TURN_WALL_STARTED_AT.get(chat_id)

def websocket_turn_id(chat_id: str) -> str | None: return _WEBSOCKET_TURN_IDS.get(chat_id)

def live_websocket_turns(chat_id: str) -> tuple[tuple[float, str | None], ...]:
    return (tuple((t.started_at, t.turn_id) for t in turns.copy().values() if not t.ended)
        if (turns := _WEBSOCKET_ACTIVE_TURNS.get(chat_id)) is not None else ())

def latest_live_websocket_turn(chat_id: str) -> tuple[float, str | None] | None:
    return turns[-1] if (turns := live_websocket_turns(chat_id)) else None

def register_queued_websocket_turn_if_idle(chat_id: str, turn_id: str | None) -> str | None:
    if latest_live_websocket_turn(chat_id) is not None:
        return None
    owner = uuid4().hex
    _WEBSOCKET_ACTIVE_TURNS.setdefault(chat_id, {})[owner] = _WebsocketTurn(started_at=time.time(), turn_id=turn_id)
    _sync_websocket_turn_projection(chat_id)
    return owner

def websocket_turn_owner_is_registered(chat_id: str, owner: str, turn_id: str | None) -> bool:
    return (turn := _WEBSOCKET_ACTIVE_TURNS.get(chat_id, {}).get(owner)) is not None and turn.turn_id == turn_id

def websocket_turn_transcript_persistence_failed(chat_id: str, owner: str | None = None) -> bool:
    if not (turns := _WEBSOCKET_ACTIVE_TURNS.get(chat_id)):
        return False
    return (turn := turns.get(owner or next(reversed(turns)))) is not None and turn.transcript_persistence_failed

def mark_websocket_turn_transcript_persistence_failed(chat_id: str, owner: str | None) -> bool:
    if not owner or (turns := _WEBSOCKET_ACTIVE_TURNS.get(chat_id)) is None or owner not in turns:
        return False
    turns[owner] = replace(turns[owner], transcript_persistence_failed=True)
    return True

def clear_websocket_turn_if_current(chat_id: str, owner: str | None, *,
    preserve_persistence_failure: bool = False) -> bool:
    if not owner or (turns := _WEBSOCKET_ACTIVE_TURNS.get(chat_id)) is None or owner not in turns:
        return False
    if preserve_persistence_failure and turns[owner].transcript_persistence_failed:
        turns[owner] = replace(turns[owner], ended=True)
        return False
    turns.pop(owner)
    _sync_websocket_turn_projection(chat_id)
    return True

def clear_websocket_turns(chat_id: str) -> None:
    _WEBSOCKET_ACTIVE_TURNS.pop(chat_id, None)
    _sync_websocket_turn_projection(chat_id)

async def publish_turn_run_status(bus: MessageBus, msg: InboundMessage, status: str, *,
    started_at: float | None = None) -> None:
    if msg.channel != "websocket":
        return
    cid = str(msg.chat_id)
    started_at_event: float | None = None
    if status == "running":
        t0 = float(started_at) if isinstance(started_at, int | float) and started_at > 0 else time.time()
        started_at_event = t0
        owner = msg.metadata.get(WEBSOCKET_TURN_OWNER_METADATA_KEY)
        if not isinstance(owner, str) or not owner:
            owner = uuid4().hex
            msg.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] = owner
        turn_id = msg.metadata.get(WEBUI_TURN_METADATA_KEY)
        current_turn_id = turn_id if isinstance(turn_id, str) and turn_id else None
        turns = _WEBSOCKET_ACTIVE_TURNS.setdefault(cid, {})
        turns.pop(owner, None)
        turns[owner] = _WebsocketTurn(started_at=t0, turn_id=current_turn_id)
        _sync_websocket_turn_projection(cid)
    await bus.publish_outbound(outbound_message_for_event(channel=msg.channel, chat_id=cid,
        event=GoalStatusEvent(status=status, started_at=started_at_event), metadata=msg.metadata))

@dataclass(frozen=True)
class WebuiTurnRoutePolicy:
    sessions: SessionManager

    def __call__(self, msg: InboundMessage, session_key: str, route: TurnRoute) -> TurnRoute:
        routed = route
        internal_user_input = msg.channel == "system" and msg.is_user_input
        # Progress messages can wake the parent more than once before the final result.
        subagent_wakeup = msg.channel == "system" and msg.sender_id == "subagent"
        if (internal_user_input or subagent_wakeup) and route.channel == "websocket":
            metadata_snapshot = self.sessions.state.peek_metadata(session_key)
            if metadata_snapshot is not None and metadata_snapshot.get(WEBUI_SESSION_METADATA_KEY) is True:
                subagent_run_id = msg.metadata.get(SUBAGENT_RUN_META)
                if isinstance(subagent_run_id, str) and subagent_run_id:
                    turn_id = f"subagent:{subagent_run_id}"
                elif subagent_wakeup:
                    kind = "result" if msg.metadata.get("injected_event") == "subagent_result" else "message"
                    turn_id = f"subagent-{kind}:{uuid4().hex}"
                else:
                    turn_id = f"session-input:{uuid4().hex}"
                metadata = dict(route.metadata)
                metadata.update({WEBUI_SESSION_METADATA_KEY: True, "_wants_stream": True,
                    WEBUI_TURN_METADATA_KEY: turn_id})
                if subagent_wakeup and WEBUI_MESSAGE_SOURCE_METADATA_KEY in msg.metadata:
                    metadata[WEBUI_MESSAGE_SOURCE_METADATA_KEY] = msg.metadata[WEBUI_MESSAGE_SOURCE_METADATA_KEY]
                if (isinstance(subagent_run_id, str) and subagent_run_id and is_webui_session_key(session_key)
                        and not msg.metadata.get(BACKGROUND_CHECK_META)):
                    tools_scope = [route.chat_id, session_key]
                    metadata[WEBUI_SESSION_TOOLS_METADATA_KEY] = tools_scope
                    msg.metadata[WEBUI_SESSION_TOOLS_METADATA_KEY] = tools_scope
                routed = replace(route, metadata=metadata, publish_lifecycle=True)
        if routed.channel == "websocket" and routed.publish_lifecycle:
            metadata = dict(routed.metadata)
            turn_id = metadata.get(WEBUI_TURN_METADATA_KEY)
            current_turn_id = turn_id if isinstance(turn_id, str) and turn_id else None
            queued_owner = metadata.get(WEBSOCKET_TURN_OWNER_METADATA_KEY)
            owner = (queued_owner if (msg.channel == "websocket" and isinstance(queued_owner, str)
                and websocket_turn_owner_is_registered(str(msg.chat_id), queued_owner, current_turn_id))
                else uuid4().hex)
            metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] = owner
            routed = replace(routed, metadata=metadata, turn_id=current_turn_id)
            if msg.channel == "websocket":
                msg.metadata[WEBSOCKET_TURN_OWNER_METADATA_KEY] = owner
                if not is_webui_session_key(session_key):
                    routed = replace(routed, persist_notification_route=False)
        return routed

    async def admit(self, route: TurnRoute, session_key: str, generation: str | None) -> TurnRoute:
        if route.channel != "websocket":
            return route
        target_key = webui_display_session_key(route.chat_id)
        metadata = dict(route.metadata)
        if target_key == session_key and generation is not None:
            metadata.setdefault(HISTORY_GENERATION_METADATA_KEY, generation)
            return replace(route, metadata=metadata)
        revision = await self.sessions.state.project_history(target_key, lambda history: history.revision)
        if revision is None:
            raise SessionConflictError("display destination is no longer active")
        if metadata.get(HISTORY_GENERATION_METADATA_KEY) not in (None, generation, revision[0]):
            raise SessionConflictError("display destination generation was replaced")
        metadata[HISTORY_GENERATION_METADATA_KEY] = revision[0]
        return replace(route, metadata=metadata)

def build_webui_fallback_model_observer(bus: MessageBus) -> FallbackModelObserver:
    async def _publish(selection: FallbackModelSelection) -> None:
        context = current_request_context()
        if context is None or context.channel != "websocket":
            return
        if not (chat_id := str(context.chat_id or '').strip()):
            return
        await bus.publish_outbound(outbound_message_for_event(channel=context.channel, chat_id=chat_id,
            event=TurnModelUpdatedEvent(model=selection.model, model_preset=(context.runtime.model_preset
            if context.runtime is not None else None), fallback=True,
            reauth_provider=selection.reauth_provider), metadata=context.metadata))
    return _publish

@dataclass
class WebuiTurnCoordinator:
    bus: MessageBus
    sessions: SessionManager
    recovery: RecoveryCoordinator | None = None

    def subscribe(self) -> Callable[[], None]:
        async def on_input(event: UserInputAccepted) -> None:
            ctx = event.context
            if ctx.channel != "system":
                turn_id = ctx.metadata.get(WEBUI_TURN_METADATA_KEY)
                if (not builtin_command_starts_agent_turn(event.content) or internal_continuation_inbound(ctx.metadata) or PENDING_FOLLOWUP_ID_KEY in ctx.metadata or (isinstance(turn_id,
                    str) and turn_id.startswith(WEBUI_SYSTEM_COMMAND_TURN_PREFIX))):
                    return
                if (chat_id := (webui_chat_id(ctx.session_key) or channel_session_chat_id(ctx.session_key))) is None:
                    return
                await ensure_webui_archives_imported(self.sessions.state)
                if await self.sessions.state.unarchive_on_input(ctx.session_key, expected_generation=ctx.session_generation):
                    await self.bus.publish_event(SessionUpdatedEvent(scope="metadata"), channel="websocket", chat_id=chat_id)
                return
            session_key = ctx.session_key
            if not is_webui_session_key(session_key):
                return
            envelope, subagent_run_id = session_message_envelope(ctx.metadata), ctx.metadata.get(SUBAGENT_RUN_META)
            is_subagent_spawn = isinstance(subagent_run_id, str) and bool(subagent_run_id)
            if envelope is not None:
                if envelope["target_session_key"] != session_key:
                    return
            elif not is_subagent_spawn:
                return
            persisted = await self.sessions.state.read_metadata(session_key)
            metadata_value: object = persisted.get("metadata") if persisted is not None else None
            metadata = cast(dict[str, Any], metadata_value) if isinstance(metadata_value, dict) else None
            if metadata is None or metadata.get(WEBUI_SESSION_METADATA_KEY) is not True:
                return
            if (revision := await self.sessions.state.project_history(session_key, lambda history: history.revision)) is None:
                return
            generation, chat_id = ctx.session_generation or revision[0], session_key.split(":", 1)[1]
            if envelope is not None:
                record_meta: dict[str, Any] = {SESSION_MESSAGE_METADATA_KEY: envelope, HISTORY_GENERATION_METADATA_KEY: generation}
                if not await WebUITranscriptRecorder(self.sessions).append_user_message(chat_id, event.content, metadata=record_meta):
                    logger.warning("Failed to persist session input {}", envelope["message_id"])
                    return
                await self.bus.publish_outbound(outbound_message_for_event(channel="websocket", chat_id=chat_id,
                    event=UserInputEvent(content=event.content, created_at_ms=envelope["created_at_ms"],
                    input_id=f"session-message:{envelope['message_id']}",
                    provenance={"session_message": session_message_public_metadata(envelope)})))
                return
            assert isinstance(subagent_run_id, str)
            turn_id = f"subagent:{subagent_run_id}"
            if not await WebUITranscriptRecorder(self.sessions).append_user_message(
                chat_id, event.content, metadata={HISTORY_GENERATION_METADATA_KEY: generation, WEBUI_TURN_METADATA_KEY: turn_id}):
                logger.warning("Failed to persist subagent prompt {}", subagent_run_id)
                return
            if self.sessions.types.public_history(metadata):
                await self.bus.publish_outbound(outbound_message_for_event(channel="websocket", chat_id=chat_id,
                    event=UserInputEvent(content=event.content, created_at_ms=int(time.time() * 1000),
                    input_id=f"user:{turn_id}", provenance={})))
        async def on_started(event: SessionTurnStarted) -> None:
            ctx = event.context
            if self._is_websocket_event(ctx) and is_webui_session_key(ctx.session_key) and ctx.metadata.get(WEBUI_SESSION_METADATA_KEY) is True:
                await self.sessions.state.update_metadata(ctx.session_key, {WEBUI_SESSION_METADATA_KEY: True},
                    expected_generation=ctx.session_generation, create_if_missing=False)
        async def on_status(event: TurnRunStatusChanged) -> None:
            ctx = event.context
            if self._is_websocket_event(ctx):
                await publish_turn_run_status(self.bus, self._ctx_msg(ctx), event.status, started_at=event.started_at)
                return
            if (chat_id := channel_session_chat_id(ctx.session_key)) is None or ctx.session_generation is None:
                return
            owner = f"channel:{ctx.session_generation}"
            if event.status == "running":
                header = await self.sessions.state.read_header(ctx.session_key)
                if header is None or header.generation != ctx.session_generation or not self.sessions.types.public_history(header.metadata):
                    return
            elif event.status != "idle" or not clear_websocket_turn_if_current(chat_id, owner):
                return
            await publish_turn_run_status(self.bus, InboundMessage(channel="websocket", sender_id="runtime",
                chat_id=chat_id, content="", metadata={WEBSOCKET_TURN_OWNER_METADATA_KEY: owner}),
                event.status, started_at=event.started_at)
            await self.bus.publish_event(SessionUpdatedEvent(scope="metadata" if event.status == "running" else "thread"),
                channel="websocket", chat_id=chat_id)
        async def on_admitted(event: TurnRuntimeAdmitted) -> None:
            if self._is_websocket_event(event.context):
                await self.bus.publish_outbound(outbound_message_for_event(channel=event.context.channel,
                    chat_id=event.context.chat_id, event=TurnModelUpdatedEvent(model=event.runtime.model,
                    model_preset=event.runtime.model_preset, context_window_tokens=event.runtime.context_window_tokens),
                    metadata=event.context.metadata))
        async def on_completed(event: TurnCompleted) -> None:
            ctx = event.context
            if not self._is_websocket_event(ctx):
                return
            await self.handle_turn_end(self._ctx_msg(ctx), session_key=ctx.session_key, latency_ms=event.latency_ms,
                usage=event.usage, round_usages=event.round_usages,
                context_window_tokens=event.runtime.context_window_tokens if event.runtime is not None else None,
                outcome=event.outcome, failure_kind=event.failure_kind,
                failure_error_kind=event.failure_error_kind, failure_attempts=event.failure_attempts)
            if self.recovery is not None and is_webui_session_key(ctx.session_key):
                rt = event.runtime
                fp = getattr(rt.provider, "provider_name", None) if rt is not None else None
                await self.recovery.turn_completed(ctx.session_key, failure_kind=event.failure_kind,
                    failure_error_kind=event.failure_error_kind, failure_provider=fp if isinstance(fp, str) else None,
                    failure_model=rt.model if rt is not None else None, failure_detail=event.failure_message)
            if event.outcome == "completed" and is_webui_session_key(ctx.session_key) and SUBAGENT_RUN_META not in ctx.metadata:
                if isinstance((turn_id := ctx.metadata.get(WEBUI_TURN_METADATA_KEY)), str) and turn_id:
                    try:
                        update_star_prompt("completed", turn_id=turn_id)
                    except (OSError, ValueError, TimeoutError):
                        logger.warning("Could not persist Star invitation usage")
        async def on_goal(event: GoalStateChanged) -> None:
            if self._is_websocket_event(event.context) and (cid := str(event.context.chat_id or "").strip()):
                await self.bus.publish_outbound(outbound_message_for_event(channel=event.context.channel,
                    chat_id=cid, event=GoalStateSyncEvent(goal_state=goal_state_ws_blob(event.session_metadata)),
                    metadata=event.context.metadata))
        async def on_model(event: RuntimeModelChanged) -> None:
            await self.bus.publish_outbound(outbound_message_for_event(channel="websocket", chat_id="*",
                event=RuntimeModelUpdatedEvent(model=event.model, model_preset=event.model_preset)))
        unsubscribe = [self.bus.subscribe(on_input, UserInputAccepted), self.bus.subscribe(on_started, SessionTurnStarted),
            self.bus.subscribe(on_status, TurnRunStatusChanged), self.bus.subscribe(on_admitted, TurnRuntimeAdmitted),
            self.bus.subscribe(on_completed, TurnCompleted), self.bus.subscribe(on_goal, GoalStateChanged),
            self.bus.subscribe(on_model, RuntimeModelChanged)]
        def _unsubscribe() -> None:
            for fn in reversed(unsubscribe):
                fn()
        return _unsubscribe

    @contextmanager
    def connected(self) -> Generator[None, None, None]:
        disconnect = self.subscribe()
        try:
            yield
        finally:
            disconnect()

    @staticmethod
    def _ctx_msg(ctx: RuntimeEventContext) -> InboundMessage:
        return InboundMessage(channel=ctx.channel, sender_id="runtime", chat_id=ctx.chat_id, content="",
            metadata=dict(ctx.metadata or {}), session_key_override=ctx.session_key,
            session_generation=ctx.session_generation)

    @staticmethod
    def _is_websocket_event(ctx: RuntimeEventContext) -> bool: return ctx.channel == "websocket"

    async def handle_turn_end(self, msg: InboundMessage, *, session_key: str, latency_ms: int | None,
        usage: LLMUsage | None = None, round_usages: tuple[LLMUsage,...] = (),
        context_window_tokens: int | None = None, outcome: str = "completed", failure_kind: str | None = None,
        failure_error_kind: str | None = None, failure_attempts: int | None = None) -> None:
        if msg.channel != "websocket":
            return
        if is_webui_session_key(session_key):
            session = await self.sessions.state.get_header(session_key)
        else:
            session = await self.sessions.state.read_header(session_key)
            if session is None or (msg.session_generation is not None and session.generation != msg.session_generation):
                return
        await self.bus.publish_outbound(outbound_message_for_event(channel=msg.channel, chat_id=msg.chat_id,
            event=TurnEndEvent(latency_ms=latency_ms, goal_state=goal_state_ws_blob(session.metadata),
            usage=usage, round_usages=round_usages, context_window_tokens=context_window_tokens,
            outcome=outcome, failure_kind=failure_kind, failure_error_kind=failure_error_kind,
            failure_attempts=failure_attempts), metadata=msg.metadata))
