"""Offer the current automatic title to the agent handling a saved WebUI chat."""

from __future__ import annotations

import asyncio
import json
import unicodedata

from nanobot.agent.tools.context import RequestContext
from nanobot.runtime_context import RuntimeContextBlock, wrap_runtime_context_lines
from nanobot.session.manager import SessionManager, metadata_title
from nanobot.utils.helpers import strip_think
from nanobot.webui.metadata import WEBUI_SESSION_TOOLS_METADATA_KEY
from nanobot.webui.session_identity import webui_session_key
from nanobot.webui.sidebar_state import has_webui_title_override

WEBUI_TITLE_MAX_CHARS = 60
_FORBIDDEN_TITLE_CATEGORIES = frozenset({"Cc", "Cs", "Zl", "Zp"})
_BIDI_CONTROL_CHARS = frozenset("\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069")


def normalize_webui_title(raw: object) -> str | None:
    """Validate and normalize a single-line automatic WebUI title, or return None."""
    if not isinstance(raw, str):
        return None
    if any(
        ch in _BIDI_CONTROL_CHARS or unicodedata.category(ch) in _FORBIDDEN_TITLE_CATEGORIES
        for ch in raw
    ):
        return None
    title = " ".join(strip_think(raw).split())
    if not title or len(title) > WEBUI_TITLE_MAX_CHARS:
        return None
    return title


def webui_rename_allowed(request: RequestContext) -> bool:
    return (
        request.channel == "websocket"
        and request.metadata.get(WEBUI_SESSION_TOOLS_METADATA_KEY) is True
        and request.persist_session
        and bool(request.session_generation)
        and request.session_key == webui_session_key(request.chat_id)
    )


async def webui_title_context(sessions: SessionManager, request: RequestContext) -> RuntimeContextBlock | None:
    if not webui_rename_allowed(request) or request.session_key is None:
        return None
    header = await sessions.state.read_header(request.session_key)
    if (
        header is None or header.generation != request.session_generation
        or header.metadata.get("title_user_edited") is True
    ):
        return None
    if await asyncio.to_thread(has_webui_title_override, request.session_key):
        return None
    title = metadata_title(header.metadata)
    if title:
        # Older sessions may contain arbitrary text; keep it bounded and inside a JSON string.
        label = json.dumps(title[:WEBUI_TITLE_MAX_CHARS], ensure_ascii=False).replace("[", "\\u005b").replace("]", "\\u005d")
        guidance = (
            f"Current automatic title (JSON): {label}\n"
            "Keep it for follow-ups; rename only if the main task changes or the title is too vague."
        )
    else:
        guidance = "No automatic title yet. Once the task is clear, you can name this chat."
    return RuntimeContextBlock(source="webui_title", content=wrap_runtime_context_lines([
        guidance,
        "To rename, find mcp_nanobot_op_rename_session with tool_search. Use a short title in the user's language.",
    ]))
