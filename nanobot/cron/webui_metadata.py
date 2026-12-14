from __future__ import annotations

import uuid
from typing import Any

from nanobot.bus.events import INBOUND_META_MESSAGE_SOURCE, INBOUND_META_TURN_ID


def cron_proactive_delivery_metadata(
    channel: str,
    metadata: dict[str, Any] | None,
    *,
    turn_seed: str,
    source_label: str | None = None,
) -> dict[str, Any]:
    """Return channel metadata for a fresh proactive cron delivery turn."""
    out = dict(metadata or {})
    out.pop(INBOUND_META_TURN_ID, None)
    if channel == "websocket":
        out[INBOUND_META_TURN_ID] = f"{turn_seed}:{uuid.uuid4().hex}"
        source: dict[str, str] = {"kind": "cron"}
        if source_label:
            source["label"] = source_label
        out[INBOUND_META_MESSAGE_SOURCE] = source
    return out
