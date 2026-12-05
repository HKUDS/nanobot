"""Persist sidebar titles proposed by the owning WebUI turn."""

from __future__ import annotations

from typing import Any

from nanobot.agent.tools.context import RequestContext
from nanobot.bus.outbound_events import SessionUpdatedEvent, outbound_message_for_event
from nanobot.bus.queue import MessageBus
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import request_origin_from_metadata
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.webui.title_context import webui_rename_allowed


async def set_webui_title(
    *, sessions: SessionManager, bus: MessageBus, context: RequestContext, title: str,
) -> bool:
    """Set a validated title for this turn only; notify clients after a visible change."""
    if not webui_rename_allowed(context) or context.session_key is None or not context.turn_id:
        return False

    def change(metadata: dict[str, Any]) -> None:
        origin = request_origin_from_metadata(metadata)
        if origin is None or origin["turn_id"] != context.turn_id:
            raise SessionConflictError("title belongs to another turn")
        if metadata.get("webui") is not True or metadata.get("title_user_edited") is True:
            raise SessionConflictError("session title is not managed by the WebUI agent")
        if metadata.get("title") == title:
            raise SessionConflictError("session already has this title")
        metadata["title"] = title

    try:
        await sessions.state.mutate_metadata(context.session_key, change, expected_generation=context.session_generation)
    except SessionConflictError:
        return False
    await bus.publish_outbound(outbound_message_for_event(
        channel=context.channel, chat_id=context.chat_id, event=SessionUpdatedEvent(scope="metadata"),
        metadata=context.metadata,
    ))
    return True
