from __future__ import annotations

import asyncio
import dataclasses
from collections.abc import Mapping
from datetime import datetime
from typing import Any, cast
from uuid import uuid4

from loguru import logger

from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import (
    RecoveryStateEvent,
    SessionUpdatedEvent,
    outbound_message_for_event,
)
from nanobot.bus.queue import MessageBus
from nanobot.session import turn_continuation
from nanobot.session.display_history import HistoryFact, HistoryKind, HistoryReader
from nanobot.session.history_visibility import is_hidden_history_message
from nanobot.session.manager import Session, SessionManager
from nanobot.session.recovery import (
    KNOWN_CHECKPOINT_PHASES,
    PENDING_USER_TURN_KEY,
    RECOVERY_INBOUND_METADATA_KEY,
    RECOVERY_METADATA_KEY,
    REQUEST_ORIGIN_METADATA_KEY,
    RUNTIME_CHECKPOINT_KEY,
    UNCERTAIN_TOOL_PHASES,
    append_superseded_interruption,
    discard_runtime_checkpoint,
    pending_followups,
    public_recovery_failure_kind,
    recovery_state_from_metadata,
    request_origin_from_metadata,
    restore_pending_interruption,
    restore_runtime_checkpoint,
    runtime_checkpoint_is_well_formed,
    sanitize_recovery_failure_detail,
    sanitize_recovery_failure_model,
    sanitize_recovery_failure_provider,
)
from nanobot.webui.metadata import WEBUI_TURN_METADATA_KEY
from nanobot.webui.session_identity import (
    WEBUI_SESSION_STORAGE_PREFIX,
    webui_chat_id,
    webui_session_key,
)


class RecoveryActionError(ValueError):
    def __init__(self, message: str, *, status: int = 400) -> None:
        super().__init__(message)
        self.status = status

@dataclasses.dataclass(slots=True)
class RecoveryCoordinator:
    sessions: SessionManager
    bus: MessageBus
    _active_recovery_tasks: dict[str, asyncio.Task[Any]] = dataclasses.field(default_factory=dict,
        init=False, repr=False)

    def register_recovery_task(self, session_key: str, task: asyncio.Task[Any]) -> None:
        self._active_recovery_tasks[session_key] = task

    def unregister_recovery_task(self, session_key: str, task: asyncio.Task[Any]) -> None:
        if self._active_recovery_tasks.get(session_key) is task:
            self._active_recovery_tasks.pop(session_key, None)

    async def _commit_state(self, session: Session, chat_id: str, *, status: str, recovery_id: str,
        attempts: int, reason: str, resume_message_count: int | None = None, can_continue: bool = True,
        extra: Mapping[str, Any] | None = None) -> dict[str, Any]:
        state = self._set_state(session, status=status, recovery_id=recovery_id, attempts=attempts,
            reason=reason, resume_message_count=resume_message_count, can_continue=can_continue)
        if extra:
            state.update(extra)
        await self.sessions.state.restore_interruption(session)
        await self._publish(chat_id, state)
        return state

    async def scan(self) -> None:
        for key, unfinished in await self.sessions.state.recovery_candidates(WEBUI_SESSION_STORAGE_PREFIX):
            if (chat_id := webui_chat_id(key)) is None or (session := await self.sessions.state.read(key)) is None:
                continue
            try:
                await self._recover_session(session, chat_id, unfinished=unfinished)
                followups = pending_followups(session)
                queued_turns = {m.metadata.get(WEBUI_TURN_METADATA_KEY) for m in followups}
                def completions(history: HistoryReader) -> list[HistoryFact]:
                    now_ms = int(datetime.now().timestamp() * 1000)
                    return [HistoryFact(HistoryKind.COMPLETION, {"outcome": "interrupted"}, turn_id=tid,
                        phase="complete", sequence=seq + 1, created_at_ms=now_ms)
                        for tid, seq in history.open_tail_sequences().items() if tid not in queued_turns]
                if facts := await self.sessions.state.project_history(session.key, completions):
                    await self.sessions.state.append_history(session.key, facts, expected_generation=session.generation)
                for message in followups:
                    await self.bus.publish_inbound(message)
            except Exception:
                logger.exception("failed to recover interrupted WebUI session {}", session.key)
                state = recovery_state_from_metadata(session.metadata)
                await self._commit_state(session, chat_id, status="failed", recovery_id=cast(str,
                    state["recovery_id"]) if state else uuid4().hex, attempts=cast(int, state.get("attempts",
                    0)) if state else 0, reason="recovery_failed", can_continue=False)

    async def admit(self, message: InboundMessage) -> bool:
        if isinstance((recovery_id := message.metadata.get(RECOVERY_INBOUND_METADATA_KEY)), str):
            state = recovery_state_from_metadata((await self.sessions.state.get_header(message.session_key)).metadata)
            return bool(state and state["status"] == "resuming" and state["recovery_id"] == recovery_id)
        from nanobot.session.session_messages import session_message_input
        chat_id = (webui_chat_id(message.session_key)
            if message.channel == "websocket" or session_message_input(message) is not None else None)
        if chat_id is None:
            return True
        state = recovery_state_from_metadata((await self.sessions.state.get_header(message.session_key)).metadata)
        if state and state["status"] in {"resuming", "awaiting_user", "failed"}:
            task = self._active_recovery_tasks.get(message.session_key)
            if task is not None and task is not asyncio.current_task() and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            session = await self.sessions.state.get_replay(message.session_key)
            state = recovery_state_from_metadata(session.metadata)
            if not state or state["status"] not in {"resuming", "awaiting_user", "failed"}:
                return True
            if state.get("reason") != "model_request_failed":
                restore_runtime_checkpoint(session)
                if not restore_pending_interruption(session, superseded=True):
                    append_superseded_interruption(session)
            await self._commit_state(session, chat_id, status="recovered", recovery_id=cast(str,
                state["recovery_id"]), attempts=cast(int, state.get("attempts", 0)), reason="superseded")
        return True

    async def turn_completed(self, session_key: str, *, failure_kind: str | None = None,
        failure_error_kind: str | None = None, failure_provider: str | None = None,
        failure_model: str | None = None, failure_detail: str | None = None) -> None:
        if (chat_id := webui_chat_id(session_key)) is None:
            return
        if failure_kind != "model":
            state = recovery_state_from_metadata((await self.sessions.state.get_header(session_key)).metadata)
            if not state or state["status"] != "resuming":
                return
        session = await self.sessions.state.get_replay(session_key)
        state = recovery_state_from_metadata(session.metadata)
        if failure_kind == "model":
            reply_preserved = bool(session.messages and session.messages[-1].get("_interrupted") is True)
            input_rejected = (failure_error_kind in {"unsupported_image", "image_request_rejected"}
                and not reply_preserved and not self._has_saved_continuation_context(session, skip_hidden_user=True))
            extra: dict[str, Any] = {"failure_error_kind": public_recovery_failure_kind(failure_error_kind) or "unknown"}
            if (provider := sanitize_recovery_failure_provider(failure_provider)) is not None:
                extra["failure_provider"] = provider
            if (model := sanitize_recovery_failure_model(failure_model)) is not None:
                extra["failure_model"] = model
            if (detail := sanitize_recovery_failure_detail(failure_detail)) is not None:
                extra["failure_detail"] = detail
            if reply_preserved:
                extra["reply_preserved"] = True
            await self._commit_state(session, chat_id, status="recovered" if input_rejected else "awaiting_user",
                recovery_id=uuid4().hex, attempts=cast(int, state.get("attempts", 0)) if state else 0,
                reason="input_rejected" if input_rejected else "model_request_failed",
                can_continue=not input_rejected and any(m.get("role") == "user" for m in session.messages),
                extra=extra)
            return
        if not state or state["status"] != "resuming":
            return
        await self._commit_state(session, chat_id, status="recovered", recovery_id=cast(str, state["recovery_id"]),
            attempts=cast(int, state.get("attempts", 0)), reason="continued")

    async def handle_action(self, action: str, payload: dict[str, Any]) -> dict[str, Any]:
        chat_id, recovery_id = payload.get("chat_id"), payload.get("recovery_id")
        if not isinstance(chat_id, str) or not chat_id:
            raise RecoveryActionError("missing chat_id")
        if not isinstance(recovery_id, str) or not recovery_id:
            raise RecoveryActionError("missing recovery_id")
        session = await self.sessions.state.get_replay(webui_session_key(chat_id))
        state = recovery_state_from_metadata(session.metadata)
        if not state or state["recovery_id"] != recovery_id:
            raise RecoveryActionError("recovery state is stale", status=409)
        if action == "dismiss":
            restore_runtime_checkpoint(session)
            restore_pending_interruption(session)
            return await self._commit_state(session, chat_id, status="recovered", recovery_id=recovery_id,
                attempts=cast(int, state.get("attempts", 0)), reason="dismissed")
        if action != "continue":
            raise RecoveryActionError("unknown recovery action")
        if state["status"] not in {"awaiting_user", "failed"}:
            raise RecoveryActionError("recovery is not waiting for confirmation", status=409)
        if state.get("can_continue") is False:
            raise RecoveryActionError("recovery context is unavailable", status=409)
        next_state = await self._commit_state(session, chat_id, status="resuming", recovery_id=recovery_id,
            attempts=cast(int, state.get("attempts", 0)) + 1, reason="user_confirmed",
            resume_message_count=session.total_message_count)
        origin = request_origin_from_metadata(session.metadata)
        await self.bus.publish_inbound(InboundMessage(channel="websocket", sender_id="system:recovery",
            chat_id=chat_id,
            content=("Continue the interrupted request from the saved conversation context. " "Do not repeat completed work or mention the restart unless it affects the answer."),
            metadata={"webui": True, "_wants_stream": True, WEBUI_TURN_METADATA_KEY: f"recovery:{recovery_id}",
            RECOVERY_INBOUND_METADATA_KEY: recovery_id, turn_continuation.INTERNAL_CONTINUATION_META: True,
            turn_continuation.SKIP_USER_PERSIST_META: True,
            **({REQUEST_ORIGIN_METADATA_KEY: origin} if origin is not None else {})},
            session_key_override=session.key, require_existing_session=True))
        return next_state

    async def _recover_session(self, session: Session, chat_id: str, *, unfinished: bool) -> None:
        raw_cp = cast(object, session.metadata.get(RUNTIME_CHECKPOINT_KEY))
        checkpoint = cast(dict[str, Any], raw_cp) if isinstance(raw_cp, dict) else None
        pending = session.metadata.get(PENDING_USER_TURN_KEY) is True
        state = recovery_state_from_metadata(session.metadata)
        if not pending and checkpoint is None:
            if state and state["status"] == "resuming":
                raw_rec = cast(object, session.metadata.get(RECOVERY_METADATA_KEY))
                count = cast(dict[str, Any], raw_rec).get("resume_message_count") if isinstance(raw_rec, dict) else None
                committed = isinstance(count, int) and count >= 0 and session.total_message_count > count
                await self._commit_state(session, chat_id, status="recovered" if committed else "awaiting_user",
                    recovery_id=cast(str, state["recovery_id"]), attempts=cast(int, state.get("attempts",
                    0 if committed else 1)), reason="committed" if committed else "loop_guard")
            elif unfinished:
                can_continue = self._has_saved_continuation_context(session)
                await self._commit_state(session, chat_id, status="awaiting_user", recovery_id=uuid4().hex,
                    attempts=0, can_continue=can_continue,
                    reason="interrupted_with_saved_context" if can_continue else "interrupted_without_checkpoint")
            return
        if state and state["status"] in {"awaiting_user", "failed"}:
            await self._publish(chat_id, state)
            return
        if state and state["status"] == "resuming":
            restore_runtime_checkpoint(session)
            restore_pending_interruption(session)
            await self._commit_state(session, chat_id, status="awaiting_user", recovery_id=cast(str,
                state["recovery_id"]), attempts=cast(int, state.get("attempts", 1)), reason="loop_guard")
            return
        recovery_id = uuid4().hex
        phase = checkpoint.get("phase") if checkpoint is not None else None
        pending_calls = checkpoint.get("pending_tool_calls") if checkpoint is not None else None
        if checkpoint is not None and (phase not in KNOWN_CHECKPOINT_PHASES or not runtime_checkpoint_is_well_formed(checkpoint)):
            discard_runtime_checkpoint(session)
            restore_pending_interruption(session)
            await self._commit_state(session, chat_id, status="awaiting_user", recovery_id=recovery_id, attempts=0,
                reason="checkpoint_unknown" if phase not in KNOWN_CHECKPOINT_PHASES else "checkpoint_invalid",
                can_continue=False)
            return
        restore_runtime_checkpoint(session)
        if phase == "final_response":
            await self._commit_state(session, chat_id, status="recovered", recovery_id=recovery_id, attempts=0,
                reason="answer_restored")
            return
        await self._commit_state(session, chat_id, status="awaiting_user", recovery_id=recovery_id, attempts=0,
            reason="tool_state_unknown" if phase in UNCERTAIN_TOOL_PHASES or pending_calls else "restart_requires_confirmation")

    async def _publish(self, chat_id: str, state: Mapping[str, Any]) -> None:
        await self.bus.publish_outbound(outbound_message_for_event(channel="websocket", chat_id=chat_id,
            event=RecoveryStateEvent(status=cast(str, state["status"]), recovery_id=cast(str, state["recovery_id"]),
            reason=cast(str | None, state.get("reason")), attempts=cast(int, state.get("attempts", 0)),
            can_continue=cast(bool | None, state.get("can_continue")), failure_error_kind=cast(str | None,
            state.get("failure_error_kind")), failure_provider=cast(str | None, state.get("failure_provider")),
            failure_model=cast(str | None, state.get("failure_model")), failure_detail=cast(str | None,
            state.get("failure_detail")), reply_preserved=cast(bool | None, state.get("reply_preserved")))))
        await self.bus.publish_outbound(outbound_message_for_event(channel="websocket", chat_id=chat_id,
            event=SessionUpdatedEvent(scope="thread")))

    @staticmethod
    def _set_state(session: Session, *, status: str, recovery_id: str, attempts: int, reason: str,
        resume_message_count: int | None = None, can_continue: bool = True) -> dict[str, Any]:
        state = {"status": status, "recovery_id": recovery_id, "attempts": max(0, attempts),
            "reason": reason, "updated_at": datetime.now().isoformat()}
        if not can_continue:
            state["can_continue"] = False
        if resume_message_count is not None:
            state["resume_message_count"] = max(0, resume_message_count)
        session.metadata[RECOVERY_METADATA_KEY] = state
        session.updated_at = datetime.now()
        return state

    @staticmethod
    def _has_saved_continuation_context(session: Session, *, skip_hidden_user: bool = False) -> bool:
        if (last_user := next((index for index in range(len(session.messages) - 1, -1, -1) if session.messages[index].get('role') == 'user' and (not (skip_hidden_user and is_hidden_history_message(session.messages[index])))), None)) is None:
            return False
        tail = session.messages[last_user + 1 :]
        return bool(tail) and (tail[-1].get("role") == "tool"
            or any(message.get("_recovery_interrupted") is True for message in tail) or any(
            message.get("role") == "assistant" and bool(message.get("tool_calls")) for message in tail))
