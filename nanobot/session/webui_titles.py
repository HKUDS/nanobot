"""Persist sidebar titles proposed by the owning WebUI turn."""

from __future__ import annotations

import asyncio
from typing import Any

from nanobot.agent.subagent import SUBAGENT_METADATA_KEY
from nanobot.agent.tools.context import RequestContext
from nanobot.bus.outbound_events import SessionUpdatedEvent, outbound_message_for_event
from nanobot.bus.queue import MessageBus
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import request_origin_from_metadata
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.session.types import PARENT_SESSION_KEY
from nanobot.webui.session_identity import webui_chat_id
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

    parent_key: str | None = None
    is_public = False

    def change(metadata: dict[str, Any]) -> None:
        nonlocal parent_key, is_public
        origin = request_origin_from_metadata(metadata)
        if origin is None or origin["turn_id"] != context.turn_id:
            raise SessionConflictError("title belongs to another turn")
        is_public = sessions.types.public_history(metadata)
        is_webui_subagent = metadata.get("webui") is True and SUBAGENT_METADATA_KEY in metadata
        if not is_public and not is_webui_subagent:
            raise SessionConflictError("session is not visible in WebUI")
        if metadata.get("title") == normalized:
            raise SessionConflictError("session already has this title")
        metadata["title"] = normalized
        raw_parent = metadata.get(PARENT_SESSION_KEY)
        parent_key = raw_parent if isinstance(raw_parent, str) and raw_parent else None

    try:
        await sessions.state.mutate_metadata(key, change, expected_generation=context.session_generation)
    except SessionConflictError:
        return False
    if is_public:
        await bus.publish_outbound(outbound_message_for_event(
            channel=context.channel, chat_id=context.chat_id, event=SessionUpdatedEvent(scope="metadata"),
            metadata=context.metadata,
        ))
    parent_chat_id = webui_chat_id(parent_key) if parent_key is not None else None
    if parent_chat_id is not None:
        await bus.publish_outbound(outbound_message_for_event(
            channel="websocket", chat_id=parent_chat_id, event=SessionUpdatedEvent(scope="subagents"),
        ))
    return True
