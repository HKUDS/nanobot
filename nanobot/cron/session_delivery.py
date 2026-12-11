from __future__ import annotations

from collections.abc import Mapping
from typing import Any, cast

from nanobot.channels.notification_routes import notification_metadata
from nanobot.cron.types import CronJob


def _route_scalars(fields: Mapping[str, Any]) -> dict[str, str | int]:
    return {
        key: value
        for key, value in fields.items()
        if isinstance(value, (str, int)) and not isinstance(value, bool)
    }


def persistable_origin_metadata(
    channel: str | None,
    metadata: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """Retain only durable per-channel routing metadata, never turn-scoped state."""
    if not channel or not isinstance(metadata, Mapping):
        return {}
    kind = channel.split(".", 1)[0]
    if kind == "websocket":
        return {"webui": True} if metadata.get("webui") is True else {}
    if kind == "linear":
        linear = metadata.get(kind)
        if isinstance(linear, Mapping):
            org = cast(Mapping[str, Any], linear).get("organization_id")
            if isinstance(org, str) and org:
                return {kind: {"organization_id": org}}
        return {}
    if kind == "discord":
        return _route_scalars({
            key: metadata[key]
            for key in ("context_chat_id", "parent_channel_id", "thread_id")
            if key in metadata
        })
    if kind == "slack":
        nested = metadata.get("slack")
        if isinstance(nested, Mapping):
            nested_map = cast(Mapping[str, Any], nested)
            kept = _route_scalars({
                key: nested_map[key]
                for key in ("thread_ts", "channel_type")
                if key in nested_map
            })
            return {"slack": kept} if kept else {}
        return {}
    route = notification_metadata(channel, metadata)
    if kind == "mattermost":
        nested = _route_scalars(route.get("mattermost", {}))
        return {"mattermost": nested} if nested else {}
    return _route_scalars(route)


def origin_delivery_context(job: CronJob) -> tuple[str, str, dict[str, Any]]:
    """Return ``(channel, chat_id, metadata)`` for a session-bound cron job."""
    payload = job.payload
    if not payload.origin_channel or not payload.origin_chat_id:
        raise ValueError(f"cron job {job.id} is missing origin delivery context")
    return (
        payload.origin_channel,
        payload.origin_chat_id,
        persistable_origin_metadata(payload.origin_channel, payload.origin_metadata),
    )
