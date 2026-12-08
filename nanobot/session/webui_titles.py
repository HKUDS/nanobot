"""Persist sidebar titles proposed by the owning WebUI turn."""

from __future__ import annotations

import asyncio
from typing import Any

from nanobot.agent.tools.context import RequestContext
from nanobot.bus.outbound_events import SessionUpdatedEvent, outbound_message_for_event
from nanobot.bus.queue import MessageBus
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import request_origin_from_metadata
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.webui.session_identity import is_webui_session_key
from nanobot.webui.sidebar_state import has_webui_title_override
from nanobot.webui.title_context import normalize_webui_title, webui_rename_allowed


async def set_webui_title(
    *, sessions: SessionManager, bus: MessageBus, context: RequestContext, title: str,
) -> bool:
    """Set a validated title for this turn only; notify clients after a visible change."""
    normalized = normalize_webui_title(title)
    if normalized is None or not webui_rename_allowed(context) or context.session_key is None or not context.turn_id:
        return False
    key = context.session_key
    if await asyncio.to_thread(has_webui_title_override, key):
        return False

    def change(metadata: dict[str, Any]) -> None:
        origin = request_origin_from_metadata(metadata)
        if origin is None or origin["turn_id"] != context.turn_id:
            raise SessionConflictError("title belongs to another turn")
        if is_webui_session_key(key):
            if metadata.get("webui") is not True:
                raise SessionConflictError("session title is not managed by the WebUI agent")
        elif not sessions.types.public_history(metadata):
            raise SessionConflictError("channel session is not visible in WebUI")
        if metadata.get("title") == normalized:
            raise SessionConflictError("session already has this title")
        metadata["title"] = normalized

    try:
        await sessions.state.mutate_metadata(key, change, expected_generation=context.session_generation)
    except SessionConflictError:
        return False
    await bus.publish_outbound(outbound_message_for_event(
        channel=context.channel, chat_id=context.chat_id, event=SessionUpdatedEvent(scope="metadata"),
        metadata=context.metadata,
    ))
    return True
