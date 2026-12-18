from __future__ import annotations

from collections.abc import Mapping
from typing import Any, cast

from nanobot.session.automation_spec import AUTOMATION_HISTORY_META

LOCAL_TRIGGER_META = "_local_trigger"


def local_trigger(metadata: Mapping[str, Any]) -> dict[str, Any] | None:
    trigger = metadata.get(LOCAL_TRIGGER_META)
    return cast(dict[str, Any], trigger) if isinstance(trigger, dict) else None


def local_trigger_history(trigger: Mapping[str, Any]) -> tuple[str, dict[str, Any]]:
    name = trigger.get("trigger_name")
    trigger_id = trigger.get("trigger_id")
    text = trigger.get("persist_content")
    if not isinstance(text, str) or not text.strip():
        label = name if isinstance(name, str) and name.strip() else trigger_id
        text = f"Local trigger received: {label}" if isinstance(label, str) and label.strip() else "Local trigger received"
    fields = {
        "trigger_id": trigger_id,
        "trigger_name": name,
        "trigger_delivery_id": trigger.get("delivery_id"),
    }
    return text, {**fields, AUTOMATION_HISTORY_META: {"kind": "local_trigger", **fields}}
