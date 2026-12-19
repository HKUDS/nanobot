from __future__ import annotations

from collections.abc import Mapping
from typing import Any, cast

from nanobot.session.automation_turns import is_automation_history_message

HIDDEN_HISTORY_META = "_hidden_history"
INTERNAL_CONTINUATION_KIND = "internal_continuation"


def internal_continuation_meta() -> dict[str, str]:
    return {"kind": INTERNAL_CONTINUATION_KIND}


def _has_hidden_history_marker(message: Mapping[str, Any] | None) -> bool:
    if not message:
        return False
    marker = message.get(HIDDEN_HISTORY_META)
    return marker is True or isinstance(marker, Mapping)


def is_internal_continuation_message(message: Mapping[str, Any] | None) -> bool:
    if not message:
        return False
    marker = message.get(HIDDEN_HISTORY_META)
    return isinstance(marker, Mapping) and cast(Mapping[Any, Any], marker).get("kind") == INTERNAL_CONTINUATION_KIND


def is_hidden_history_message(message: Mapping[str, Any] | None) -> bool:
    return _has_hidden_history_marker(message) or is_automation_history_message(message)
