from __future__ import annotations

import hashlib
import json
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast

from nanobot.utils.helpers import atomic_write_lines

_SEEN_MAX = 2000


def token_fingerprint(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest() if token else ""


def default_state_dir() -> Path:
    from nanobot.config.paths import get_runtime_subdir

    return get_runtime_subdir("whatsapp-agent")


@dataclass
class WhatsAppAgentState:
    # next_offset is an opaque signed 64-bit cursor. The server rejects computed offsets.
    offset: int | None = None
    initialized: bool = False
    ignore_before: int | None = None
    token_fingerprint: str = ""
    creator_id: str = ""
    seen: OrderedDict[str, None] = field(default_factory=OrderedDict)
    last_status: dict[str, str] = field(default_factory=dict)

    @classmethod
    def load(cls, path: Path) -> WhatsAppAgentState:
        try:
            decoded = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError, TypeError):
            return cls()
        payload = _json_object(decoded)
        if payload is None:
            return cls()

        raw_seen = payload.get("seen")
        seen_items = cast(list[object], raw_seen) if isinstance(raw_seen, list) else []
        seen_entries = [
            str(item) for item in seen_items if isinstance(item, str | int)
        ]
        statuses = _string_map(payload.get("last_status"))
        return cls(
            offset=_optional_int(payload.get("offset")),
            initialized=bool(payload.get("initialized")),
            ignore_before=_optional_int(payload.get("ignore_before")),
            token_fingerprint=str(payload.get("token_fingerprint") or ""),
            creator_id=str(payload.get("creator_id") or ""),
            seen=OrderedDict.fromkeys(seen_entries[-_SEEN_MAX:]),
            last_status=statuses,
        )

    def save(self, path: Path) -> None:
        payload = {
            "offset": self.offset,
            "initialized": self.initialized,
            "ignore_before": self.ignore_before,
            "token_fingerprint": self.token_fingerprint,
            "creator_id": self.creator_id,
            "seen": list(self.seen),
            "last_status": self.last_status,
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_lines(path, [json.dumps(payload, ensure_ascii=False)])

    def reset_for_token(self, token: str) -> bool:
        fingerprint = token_fingerprint(token)
        if fingerprint and fingerprint == self.token_fingerprint:
            return False
        self.offset = None
        self.initialized = False
        self.ignore_before = None
        self.creator_id = ""
        self.seen.clear()
        self.last_status.clear()
        self.token_fingerprint = fingerprint
        return True

    def note_creator(self, sender: str) -> None:
        if sender:
            self.creator_id = sender

    def accept_offset(self, next_offset: int) -> None:
        self.offset = next_offset
        self.initialized = True

    def note_message(self, wamid: str) -> None:
        if not wamid:
            return
        self.seen[wamid] = None
        self.seen.move_to_end(wamid)
        while len(self.seen) > _SEEN_MAX:
            self.seen.popitem(last=False)

    def has_message(self, wamid: str) -> bool:
        return bool(wamid) and wamid in self.seen

    def note_status(self, wamid: str, status: str) -> None:
        if not wamid or not status:
            return
        self.last_status[wamid] = status
        while len(self.last_status) > _SEEN_MAX:
            self.last_status.pop(next(iter(self.last_status)))


def _json_object(value: object) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    return cast(dict[str, Any], value)


def _string_map(value: object) -> dict[str, str]:
    if not isinstance(value, dict):
        return {}
    mapping = cast(dict[object, object], value)
    return {
        str(key): str(item)
        for key, item in mapping.items()
        if item is not None and not isinstance(item, bool)
    }


def _optional_int(value: object) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return None


__all__ = [
    "WhatsAppAgentState",
    "default_state_dir",
    "token_fingerprint",
]
