from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from nanobot.session.automation_spec import AUTOMATION_HISTORY_META as AUTOMATION_HISTORY_META

CRON_HISTORY_META = "_cron_turn"


def is_automation_history_message(message: Mapping[str, Any] | None) -> bool:
    """Keep old direct cron inputs hidden when replaying saved sessions."""
    if not message:
        return False
    marker = message.get(AUTOMATION_HISTORY_META)
    return marker is True or isinstance(marker, Mapping) or message.get(CRON_HISTORY_META) is True


def is_automation_kind(value: Any) -> bool:
    return isinstance(value, str) and value in {"cron", "trigger", "local_trigger"}
