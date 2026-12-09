from __future__ import annotations

from collections.abc import Callable
from typing import Any

from nanobot.cron.types import CronJob

SessionRouteLookup = Callable[[str], tuple[str, str, dict[str, Any]] | None]


def origin_delivery_context(
    job: CronJob,
    *,
    resolve_session_route: SessionRouteLookup | None = None,
) -> tuple[str, str, dict[str, Any]]:
    """Return ``(channel, chat_id, metadata)`` for a session-bound cron job."""
    payload = job.payload
    if payload.origin_channel and payload.origin_chat_id:
        return payload.origin_channel, payload.origin_chat_id, dict(payload.origin_metadata or {})
    if resolve_session_route is not None and payload.session_key:
        resolved = resolve_session_route(payload.session_key)
        if resolved is not None:
            channel, chat_id, metadata = resolved
            if channel and chat_id:
                return channel, chat_id, dict(metadata or {})
    raise ValueError(f"cron job {job.id} is missing origin delivery context")
