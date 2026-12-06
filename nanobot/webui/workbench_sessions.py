"""Admission, ownership and first-turn result delivery for saved workbench chats."""

from __future__ import annotations

import time
from collections.abc import Mapping
from typing import Any, cast
from uuid import uuid4

from nanobot.agent.tools.context import RequestContext
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnCompleted
from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY
from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY
from nanobot.session.manager import Session, SessionManager, SessionPolicy
from nanobot.session.session_handles import SESSION_HANDLE_METADATA_KEY, SessionHandleResolver
from nanobot.session.session_messages import SESSION_MESSAGE_METADATA_KEY, SessionMessageEnvelope
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.session.webui_turns import (
    clear_websocket_turn_if_current,
    register_queued_websocket_turn_if_idle,
)
from nanobot.utils.helpers import strip_think
from nanobot.webui.metadata import (
    WEBSOCKET_TURN_OWNER_METADATA_KEY,
    WEBUI_TURN_METADATA_KEY,
    webui_session_ops_allowed,
)
from nanobot.webui.session_identity import webui_session_key
from nanobot.webui.title_context import normalize_webui_title
from nanobot.webui.transcript import WebUITranscriptRecorder

_ASSIGNMENT = "_workbench_assignment"
_LAUNCH = "_workbench_launch"  # Server-minted; a client-chosen turn_id is not proof of dispatch.
_MAX_TASK_CHARS = 16_000
_MAX_RESULT_CHARS = 16_000


async def _parent(sessions: SessionManager, request: RequestContext) -> Session:
    if not webui_session_ops_allowed(request) or not request.session_key:
        raise ValueError("Operation requires the originating saved WebUI chat.")
    parent = await sessions.state.read_header(request.session_key)
    if (parent is None or parent.generation != request.session_generation or not parent.policy.persist
            or parent.metadata.get("webui") is not True):
        raise ValueError("The originating chat is no longer available.")
    return parent


def _assignment(child: Session) -> dict[str, object]:
    # Reset and fork may preserve user-facing metadata. A copied assignment
    # cannot grant ownership of a different chat or generation.
    raw = child.metadata.get(_ASSIGNMENT)
    if isinstance(raw, dict):
        link = cast(dict[str, object], raw)
        if link.get("child_generation") == child.generation:
            return link
    return {}


def _reject_existing(_: Mapping[str, Any]) -> None:
    raise SessionConflictError("Work session identity already exists.")


async def start_workbench_session(
    sessions: SessionManager, bus: MessageBus, request: RequestContext, title: str, task: object,
) -> tuple[str, str]:
    """Return (private session key, public @handle) once ordinary dispatch is queued."""
    label = normalize_webui_title(title)
    if label is None:
        raise ValueError("Use a non-empty, single-line title.")
    if not isinstance(task, str) or not task.strip() or len(task) > _MAX_TASK_CHARS:
        raise ValueError(f"Pass a non-empty task of at most {_MAX_TASK_CHARS} characters.")
    if task.lstrip().startswith("/"):
        raise ValueError("Slash commands cannot be launched as workbench tasks.")
    if request.workspace_scope is None or not request.can_receive_background_results:
        raise ValueError("Launching requires a scoped, running WebUI gateway.")
    parent = await _parent(sessions, request)
    if _assignment(parent):
        raise ValueError("A workbench child cannot launch another child.")
    scope = request.workspace_scope.metadata()
    chat_id = uuid4().hex
    key = webui_session_key(chat_id)
    turn_id = f"workbench-launch:{uuid4().hex}"
    with bus.admission.activity():
        owner = register_queued_websocket_turn_if_idle(chat_id, turn_id)
        if owner is None:
            raise ValueError("Work session identity already in use.")
        generation = None
        try:
            generation, _ = await sessions.state.open_with_metadata(
                key, {"webui": True, "title": label, WORKSPACE_SCOPE_METADATA_KEY: scope},
                validate_existing=_reject_existing,
            )
            await sessions.state.update_metadata(key, {_ASSIGNMENT: {
                "parent_key": parent.key, "parent_generation": parent.generation,
                "child_generation": generation, "pending_turn": turn_id,
            }}, expected_generation=generation)
            if parent.policy != SessionPolicy():
                await sessions.state.set_policy(key, parent.policy)
            handle = await SessionHandleResolver(sessions).ahandle_for_session(key)
            if handle is None:
                raise ValueError("Work session handle unavailable.")
            metadata = {
                "webui": True, "_wants_stream": True, WORKSPACE_SCOPE_METADATA_KEY: scope, _LAUNCH: True,
                WEBUI_TURN_METADATA_KEY: turn_id, HISTORY_GENERATION_METADATA_KEY: generation,
                WEBSOCKET_TURN_OWNER_METADATA_KEY: owner,
            }
            if not await WebUITranscriptRecorder(sessions).append_user_message(chat_id, task, metadata=metadata):
                raise ValueError("Could not save the work session's task.")
            # Never copy caller routing metadata, control bits, or ingress privileges.
            await _parent(sessions, request)
            await bus.publish_inbound(InboundMessage(
                channel="websocket", chat_id=chat_id, sender_id="workbench", content=task,
                metadata=metadata, session_generation=generation, require_existing_session=True,
            ))
        except BaseException:
            clear_websocket_turn_if_current(chat_id, owner)
            if generation is not None:
                try:
                    await sessions.state.delete(key, expected_generation=generation)
                except SessionConflictError:
                    pass  # A concurrent delete or reset already retired our draft.
            raise
    return key, f"@{handle.name}"


async def resolve_workbench_child(sessions: SessionManager, request: RequestContext, handle: object) -> str:
    """Resolve only an assigned child of the current parent generation, archived or not."""
    parent = await _parent(sessions, request)
    if isinstance(handle, str) and handle.startswith("@"):
        target = await SessionHandleResolver(sessions).aresolve(handle)
        if target and handle == f"@{target.name}":
            child = await sessions.state.read_header(target.session_key)
            if child and child.metadata.get(SESSION_HANDLE_METADATA_KEY) == target.name:
                link = _assignment(child)
                if (link.get("parent_key"), link.get("parent_generation")) == (parent.key, parent.generation):
                    return child.key
    raise ValueError("No assigned work session with that @handle.")


async def handoff_workbench_result(sessions: SessionManager, bus: MessageBus, event: TurnCompleted) -> None:
    """Forward only the launched turn, never subsequent direct WebUI conversation."""
    ctx = event.context
    turn = ctx.metadata.get(WEBUI_TURN_METADATA_KEY)
    if ctx.metadata.get(_LAUNCH) is not True or not isinstance(turn, str) or ctx.channel != "websocket":
        return
    generation = ctx.metadata.get(HISTORY_GENERATION_METADATA_KEY)
    child = await sessions.state.read_header(ctx.session_key)
    if (child is None or child.key != webui_session_key(ctx.chat_id) or child.generation != generation):
        return
    link = _assignment(child)
    parent_key = link.get("parent_key")
    handle = child.metadata.get(SESSION_HANDLE_METADATA_KEY)
    if link.get("pending_turn") != turn or not isinstance(parent_key, str) or not isinstance(handle, str):
        return
    parent = await sessions.state.read_header(parent_key)
    if parent is None or parent.generation != link.get("parent_generation"):
        return

    def consume(metadata: dict[str, Any]) -> None:
        if metadata.get(_ASSIGNMENT) != link:
            raise SessionConflictError("Work session launch has already finished.")
        metadata[_ASSIGNMENT] = {key: value for key, value in link.items() if key != "pending_turn"}

    envelope: SessionMessageEnvelope = {
        "message_id": turn, "created_at_ms": int(time.time() * 1000), "expect_reply": False,
        "source_handle": handle, "source_session_key": child.key, "target_session_key": parent_key,
    }
    text = strip_think(event.response_text or "").strip() if event.outcome == "completed" else ""
    if len(text) > _MAX_RESULT_CHARS:
        text = text[:_MAX_RESULT_CHARS] + "\n[See the child chat for the full result.]"
    if not text:
        text = f"Needs user input: the assigned turn {event.outcome} without a final answer. Review @{handle}."
    with bus.admission.activity():
        try:
            await sessions.state.mutate_metadata(child.key, consume, expected_generation=child.generation)
        except SessionConflictError:
            return
        # A session message has provenance in history and may enter a busy parent's
        # ordinary inbox. Its content is never interpreted as a transport command.
        await bus.publish_inbound(InboundMessage(
            channel="system", input_role="user", chat_id=parent.key, sender_id="session",
            content=text, metadata={SESSION_MESSAGE_METADATA_KEY: envelope},
            session_key_override=parent.key, require_existing_session=True, session_generation=parent.generation,
        ))
