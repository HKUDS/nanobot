from __future__ import annotations

from collections.abc import Mapping
from typing import Any, cast

from nanobot.session.automation_spec import AUTOMATION_HISTORY_META
from nanobot.session.history_visibility import HIDDEN_HISTORY_META, is_internal_continuation_message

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


def consume_no_notify(metadata: Mapping[str, Any], rows: list[dict[str, Any]], stop_reason: str) -> bool:
    if local_trigger(metadata) is None:
        return False
    for index, row in enumerate(rows, 1):
        if row.get("role") == "user" and not is_internal_continuation_message(row):
            return False
        content = row.get("content")
        if row.get("role") != "assistant" or row.get("tool_calls") or not isinstance(content, str):
            continue
        is_final = index == len(rows)
        if content.strip() == "NO_NOTIFY" and (not is_final or stop_reason == "completed"):
            row[HIDDEN_HISTORY_META] = {"kind": "no_notify"}
            if is_final:
                return True
    return False
