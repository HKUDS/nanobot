from collections.abc import Mapping
from copy import deepcopy
from dataclasses import dataclass, field
from typing import Any, cast


@dataclass(frozen=True)
class TurnRoute:
    """Turn delivery destination and lifecycle policy, separate from execution input."""

    channel: str
    chat_id: str
    metadata: dict[str, Any] = field(default_factory=dict)
    publish_lifecycle: bool = False
    # Public turn identity supplied by the owning channel adapter.
    turn_id: str | None = None
    persist_notification_route: bool = True


def notification_metadata(channel: str, source: Mapping[str, Any]) -> dict[str, Any]:
    """Keep thread addresses without retaining sender data or a completed turn owner."""
    channel_type = channel.split(".", 1)[0]
    fields = {
        "telegram": ("message_thread_id",),
        "matrix": ("thread_root_event_id", "thread_reply_to_event_id"),
        "feishu": ("message_id", "thread_id", "chat_type"),
    }.get(channel_type, ())
    metadata = {key: source[key] for key in fields if key in source}
    if channel_type in {"slack", "mattermost"}:
        nested = source.get(channel_type)
        if isinstance(nested, dict):
            nested = cast(dict[str, Any], nested)
            fields = ("thread_ts",) if channel_type == "slack" else ("root_id", "thread_ts")
            metadata[channel_type] = {key: nested[key] for key in fields if key in nested}
    return deepcopy(metadata)


def input_route(channel: str, chat_id: str, metadata: Mapping[str, Any], session_key: str) -> TurnRoute:
    """Resolve an input's destination without acquiring a turn lifecycle owner."""
    if channel == "subagent":
        return TurnRoute(channel, chat_id, dict(metadata or {}), publish_lifecycle=False, persist_notification_route=False)
    if channel != "system":
        return TurnRoute(channel, chat_id, dict(metadata or {}), publish_lifecycle=True)

    channel, chat_id = chat_id.split(":", 1) if ":" in chat_id else ("cli", chat_id)
    if channel == "subagent":
        return TurnRoute(channel, chat_id, {}, publish_lifecycle=False, persist_notification_route=False)
    reply_metadata = system_reply_metadata(channel, session_key)
    if origin_message_id := metadata.get("origin_message_id"):
        reply_metadata["origin_message_id"] = origin_message_id
    return TurnRoute(channel, chat_id, reply_metadata)


def system_reply_metadata(channel: str, session_key: str) -> dict[str, Any]:
    """Restore the thread address for an independently dispatched system reply."""
    if (
        channel == "slack"
        and session_key.startswith("slack:")
        and session_key.count(":") >= 2
    ):
        return {"slack": {"thread_ts": session_key.split(":", 2)[2]}}
    return {}
