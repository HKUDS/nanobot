from __future__ import annotations

import asyncio
import dataclasses
import time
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
    PENDING_FOLLOWUP_ID_KEY,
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
    _startup_notice: tuple[float, str, int] | None = dataclasses.field(default=None, init=False)
    _active_recovery_tasks: dict[str, asyncio.Task[Any]] = dataclasses.field(
        default_factory=dict,
        init=False,
        repr=False,
    )

    def register_recovery_task(self, session_key: str, task: asyncio.Task[Any]) -> None:
        self._active_recovery_tasks[session_key] = task

    def unregister_recovery_task(self, session_key: str, task: asyncio.Task[Any]) -> None:
        if self._active_recovery_tasks.get(session_key) is task:
            self._active_recovery_tasks.pop(session_key, None)

    async def _cancel_active_recovery(self, session_key: str) -> None:
        task = self._active_recovery_tasks.get(session_key)
        if task is None or task is asyncio.current_task() or task.done():
            return
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    def startup_notice(self) -> dict[str, str | int] | None:
        if self._startup_notice is None:
            return None
        started, batch_id, count = self._startup_notice
        # A client opening the app hours later shouldn't see a stale restart toast.
        remaining = int(started + 300 - time.monotonic())
        return {"id": batch_id, "count": count, "ttl": remaining} if remaining > 0 else None

    async def scan(self) -> None:
        resumed = 0
        for key, unfinished in await self.sessions.state.recovery_candidates(WEBUI_SESSION_STORAGE_PREFIX):
            chat_id = webui_chat_id(key)
            if chat_id is None:
                continue
            session = await self.sessions.state.read(key)
            if session is None or not self.sessions.types.public_history(session.metadata):
                continue
            try:
                await self._recover_session(session, chat_id, unfinished=unfinished)
                await self._close_interrupted_turns(session)
                await self._requeue_pending_followups(session)
                state = recovery_state_from_metadata(session.metadata)
                if state and state.get("reason") == "auto_resumed":
                    resumed += 1
            except Exception:
                logger.exception("failed to recover interrupted WebUI session {}", session.key)
                state = recovery_state_from_metadata(session.metadata)
                await self._commit_state(
                    session, chat_id,
                    status="failed",
                    recovery_id=cast(str, state["recovery_id"]) if state else uuid4().hex,
                    attempts=cast(int, state.get("attempts", 0)) if state else 0,
                    reason="recovery_failed",
                    can_continue=False,
                )

        self._startup_notice = (time.monotonic(), uuid4().hex, resumed) if resumed else None

    async def admit(self, message: InboundMessage) -> bool:
        recovery_id = message.metadata.get(RECOVERY_INBOUND_METADATA_KEY)
        if isinstance(recovery_id, str):
            session = await self.sessions.state.get_header(message.session_key)
            state = recovery_state_from_metadata(session.metadata)
            return bool(
                state
                and state["status"] == "resuming"
                and state["recovery_id"] == recovery_id
            )
        from nanobot.session.session_messages import session_message_input

        chat_id = webui_chat_id(message.session_key) if message.channel == "websocket" else None
        if session_message_input(message) is not None:
            chat_id = webui_chat_id(message.session_key)
        if chat_id is None:
            return True
        session = await self.sessions.state.get_header(message.session_key)
        state = recovery_state_from_metadata(session.metadata)
        if state and state["status"] in {"resuming", "awaiting_user", "failed"}:
            await self._cancel_active_recovery(message.session_key)
            session = await self.sessions.state.get_replay(message.session_key)
            state = recovery_state_from_metadata(session.metadata)
            if not state or state["status"] not in {"resuming", "awaiting_user", "failed"}:
                return True
            if state.get("reason") != "model_request_failed":
                restore_runtime_checkpoint(session)
                if not restore_pending_interruption(session, superseded=True):
                    append_superseded_interruption(session)
            await self._commit_state(
                session, chat_id,
                status="recovered",
                recovery_id=cast(str, state["recovery_id"]),
                attempts=cast(int, state.get("attempts", 0)),
                reason="superseded",
            )
        return True

    async def turn_completed(
        self, session_key: str, *, failure_kind: str | None = None,
        failure_error_kind: str | None = None,
        failure_provider: str | None = None,
        failure_model: str | None = None,
        failure_detail: str | None = None,
    ) -> None:
        chat_id = webui_chat_id(session_key)
        if chat_id is None:
            return
        if failure_kind != "model":
            header = await self.sessions.state.get_header(session_key)
            state = recovery_state_from_metadata(header.metadata)
            if failure_kind and header.metadata.get(PENDING_USER_TURN_KEY) is True:
                # A terminal failure can leave the same journal as an interrupted turn.
                await self._commit_state(
                    await self.sessions.state.get_replay(session_key), chat_id, status="awaiting_user",
                    recovery_id=uuid4().hex, attempts=0, reason="turn_failed",
                )
                return
            if not state or state["status"] != "resuming":
                return
        session = await self.sessions.state.get_replay(session_key)
        state = recovery_state_from_metadata(session.metadata)
        if failure_kind == "model":
            reply_preserved = bool(session.messages and session.messages[-1].get("_interrupted") is True)
            input_rejected = (
                failure_error_kind in {"unsupported_image", "image_request_rejected"}
                and not reply_preserved
                and not self._has_saved_continuation_context(session, skip_hidden_user=True)
            )
            await self._commit_state(
                session, chat_id,
                status="recovered" if input_rejected else "awaiting_user",
                recovery_id=uuid4().hex,
                attempts=cast(int, state.get("attempts", 0)) if state else 0,
                reason="input_rejected" if input_rejected else "model_request_failed",
                can_continue=not input_rejected and any(message.get("role") == "user" for message in session.messages),
                failure_error_kind=public_recovery_failure_kind(failure_error_kind) or "unknown",
                failure_provider=sanitize_recovery_failure_provider(failure_provider),
                failure_model=sanitize_recovery_failure_model(failure_model),
                failure_detail=sanitize_recovery_failure_detail(failure_detail),
                reply_preserved=reply_preserved,
            )
            return
        if not state or state["status"] != "resuming":
            return
        await self._commit_state(
            session, chat_id,
            status="recovered",
            recovery_id=cast(str, state["recovery_id"]),
            attempts=cast(int, state.get("attempts", 0)),
            reason="continued",
        )

    async def handle_action(self, action: str, payload: dict[str, Any]) -> dict[str, Any]:
        chat_id = payload.get("chat_id")
        recovery_id = payload.get("recovery_id")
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
            return await self._commit_state(
                session, chat_id,
                status="recovered",
                recovery_id=recovery_id,
                attempts=cast(int, state.get("attempts", 0)),
                reason="dismissed",
            )
        if action != "continue":
            raise RecoveryActionError("unknown recovery action")
        if state["status"] not in {"awaiting_user", "failed"}:
            raise RecoveryActionError("recovery is not waiting for confirmation", status=409)
        if state.get("can_continue") is False:
            raise RecoveryActionError("recovery context is unavailable", status=409)
        return await self._resume(
            session, chat_id, recovery_id, attempts=cast(int, state.get("attempts", 0)) + 1, reason="user_confirmed",
        )

    async def _resume(
        self, session: Session, chat_id: str, recovery_id: str, *, attempts: int, reason: str,
    ) -> dict[str, Any]:
        next_state = await self._commit_state(
            session, chat_id,
            status="resuming",
            recovery_id=recovery_id,
            attempts=attempts,
            reason=reason,
            resume_message_count=session.total_message_count,
        )
        await self._queue_continuation(session, chat_id, next_state)
        return next_state

    async def _recover_session(self, session: Session, chat_id: str, *, unfinished: bool) -> None:
        checkpoint_value = cast(object, session.metadata.get(RUNTIME_CHECKPOINT_KEY))
        checkpoint = (
            cast(dict[str, Any], checkpoint_value)
            if isinstance(checkpoint_value, dict)
            else None
        )
        pending_input = session.metadata.get(PENDING_USER_TURN_KEY) is True
        has_pending_work = pending_input or checkpoint is not None
        state = recovery_state_from_metadata(session.metadata)
        if state and state["status"] == "resuming":
            if has_pending_work:
                restore_runtime_checkpoint(session)
                restore_pending_interruption(session)
                committed = False
            else:
                resume_count = self._resume_message_count(session)
                committed = resume_count is not None and session.total_message_count > resume_count
            await self._commit_state(
                session, chat_id,
                status="recovered" if committed else "awaiting_user",
                recovery_id=cast(str, state["recovery_id"]),
                attempts=cast(int, state.get("attempts", 0 if committed else 1)),
                reason="committed" if committed else "loop_guard",
            )
            return
        if not has_pending_work:
            if unfinished:
                can_continue = self._has_saved_continuation_context(session)
                await self._commit_state(
                    session, chat_id,
                    status="awaiting_user",
                    recovery_id=uuid4().hex,
                    attempts=0,
                    reason=(
                        "interrupted_with_saved_context"
                        if can_continue
                        else "interrupted_without_checkpoint"
                    ),
                    can_continue=can_continue,
                )
            return
        if state and state["status"] in {"awaiting_user", "failed"}:
            await self._publish(chat_id, state)
            return

        recovery_id = uuid4().hex
        phase = None
        if checkpoint is not None:
            phase = checkpoint.get("phase")
            unknown_phase = phase not in KNOWN_CHECKPOINT_PHASES
            if unknown_phase or not runtime_checkpoint_is_well_formed(checkpoint):
                discard_runtime_checkpoint(session)
                restore_pending_interruption(session)
                await self._commit_state(
                    session, chat_id,
                    status="awaiting_user",
                    recovery_id=recovery_id,
                    attempts=0,
                    reason="checkpoint_unknown" if unknown_phase else "checkpoint_invalid",
                    can_continue=False,
                )
                return

        restore_runtime_checkpoint(session)
        if phase == "final_response":
            status, reason = "recovered", "answer_restored"
        elif phase in UNCERTAIN_TOOL_PHASES or (checkpoint and any(
            row.get("_recovery_interrupted")
            for field in ("preceding_messages", "completed_tool_results")
            for row in checkpoint.get(field, [])
        )):
            # A cancelled tool batch can have a placeholder for every missing result.
            status, reason = "awaiting_user", "tool_state_unknown"
        elif not pending_input or not any(row.get("role") == "user" for row in session.messages):
            # System turns can also checkpoint tools in a conversation with older user messages.
            status, reason = "awaiting_user", "restart_requires_confirmation"
        elif checkpoint is None and (checkpoint_value is not None or session.messages[-1].get("role") != "user"):
            status, reason = "awaiting_user", "restart_requires_confirmation"
        elif any(
            message.metadata.get(PENDING_FOLLOWUP_ID_KEY) not in session.consumed_followup_ids
            for message in pending_followups(session)
        ):
            # The queued input continues the same conversation. Don't race it with a second request.
            restore_pending_interruption(session, superseded=True)
            status, reason = "recovered", "superseded"
        else:
            await self._resume(session, chat_id, recovery_id, attempts=1, reason="auto_resumed")
            return
        await self._commit_state(
            session, chat_id,
            status=status,
            recovery_id=recovery_id,
            attempts=0,
            reason=reason,
        )

    async def _queue_continuation(
        self,
        session: Session,
        chat_id: str,
        state: Mapping[str, Any],
    ) -> None:
        recovery_id = cast(str, state["recovery_id"])
        origin = request_origin_from_metadata(session.metadata)
        await self.bus.publish_inbound(
            InboundMessage(
                channel="websocket",
                sender_id="system:recovery",
                chat_id=chat_id,
                content=(
                    "Continue the interrupted request from the saved conversation context. "
                    "Do not repeat completed work or mention the restart unless it affects the answer."
                ),
                metadata={
                    "webui": True,
                    "_wants_stream": True,
                    WEBUI_TURN_METADATA_KEY: f"recovery:{recovery_id}",
                    RECOVERY_INBOUND_METADATA_KEY: recovery_id,
                    turn_continuation.INTERNAL_CONTINUATION_META: True,
                    turn_continuation.SKIP_USER_PERSIST_META: True,
                    **({REQUEST_ORIGIN_METADATA_KEY: origin} if origin is not None else {}),
                },
                session_key_override=session.key,
                require_existing_session=True,
            )
        )

    async def _close_interrupted_turns(self, session: Session) -> None:
        queued_turns = {message.metadata.get(WEBUI_TURN_METADATA_KEY) for message in pending_followups(session)}

        def completions(history: HistoryReader) -> list[HistoryFact]:
            return [HistoryFact(
                HistoryKind.COMPLETION, {"outcome": "interrupted"}, turn_id=turn_id,
                phase="complete", sequence=sequence + 1, created_at_ms=int(datetime.now().timestamp() * 1000),
            ) for turn_id, sequence in history.open_tail_sequences().items() if turn_id not in queued_turns]

        facts = await self.sessions.state.project_history(session.key, completions)
        if facts:
            await self.sessions.state.append_history(session.key, facts, expected_generation=session.generation)

    async def _requeue_pending_followups(self, session: Session) -> None:
        for message in pending_followups(session):
            await self.bus.publish_inbound(message)

    @staticmethod
    def _resume_message_count(session: Session) -> int | None:
        raw_value = cast(object, session.metadata.get(RECOVERY_METADATA_KEY))
        value = cast(dict[str, Any], raw_value) if isinstance(raw_value, dict) else None
        if value is None:
            return None
        count = value.get("resume_message_count")
        return count if isinstance(count, int) and count >= 0 else None

    async def _publish(
        self,
        chat_id: str,
        state: Mapping[str, Any],
    ) -> None:
        await self.bus.publish_outbound(
            outbound_message_for_event(
                channel="websocket",
                chat_id=chat_id,
                event=RecoveryStateEvent(
                    status=cast(str, state["status"]),
                    recovery_id=cast(str, state["recovery_id"]),
                    reason=cast(str | None, state.get("reason")),
                    attempts=cast(int, state.get("attempts", 0)),
                    can_continue=cast(bool | None, state.get("can_continue")),
                    failure_error_kind=cast(str | None, state.get("failure_error_kind")),
                    failure_provider=cast(str | None, state.get("failure_provider")),
                    failure_model=cast(str | None, state.get("failure_model")),
                    failure_detail=cast(str | None, state.get("failure_detail")),
                    reply_preserved=cast(bool | None, state.get("reply_preserved")),
                ),
            )
        )
        await self.bus.publish_outbound(
            outbound_message_for_event(
                channel="websocket",
                chat_id=chat_id,
                event=SessionUpdatedEvent(scope="thread"),
            )
        )

    async def _commit_state(
        self,
        session: Session,
        chat_id: str,
        *,
        status: str,
        recovery_id: str,
        attempts: int,
        reason: str,
        resume_message_count: int | None = None,
        can_continue: bool = True,
        failure_error_kind: str | None = None,
        failure_provider: str | None = None,
        failure_model: str | None = None,
        failure_detail: str | None = None,
        reply_preserved: bool = False,
    ) -> dict[str, Any]:
        state = {
            "status": status,
            "recovery_id": recovery_id,
            "attempts": max(0, attempts),
            "reason": reason,
            "updated_at": datetime.now().isoformat(),
        }
        if not can_continue:
            state["can_continue"] = False
        if resume_message_count is not None:
            state["resume_message_count"] = max(0, resume_message_count)
        if failure_error_kind is not None:
            state["failure_error_kind"] = failure_error_kind
        if failure_provider is not None:
            state["failure_provider"] = failure_provider
        if failure_model is not None:
            state["failure_model"] = failure_model
        if failure_detail is not None:
            state["failure_detail"] = failure_detail
        if reply_preserved:
            state["reply_preserved"] = True
        session.metadata[RECOVERY_METADATA_KEY] = state
        session.updated_at = datetime.now()
        await self.sessions.state.restore_interruption(session)
        await self._publish(chat_id, state)
        return state

    @staticmethod
    def _has_saved_continuation_context(session: Session, *, skip_hidden_user: bool = False) -> bool:
        last_user = next(
            (
                index
                for index in range(len(session.messages) - 1, -1, -1)
                if session.messages[index].get("role") == "user"
                and not (skip_hidden_user and is_hidden_history_message(session.messages[index]))
            ),
            None,
        )
        if last_user is None:
            return False
        tail = session.messages[last_user + 1 :]
        return bool(tail) and (
            tail[-1].get("role") == "tool"
            or any(message.get("_recovery_interrupted") is True for message in tail)
            or any(
                message.get("role") == "assistant" and bool(message.get("tool_calls"))
                for message in tail
            )
        )
