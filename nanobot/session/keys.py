from __future__ import annotations

HEARTBEAT_SESSION_KEY = "heartbeat"


def is_dream_session(key: str) -> bool:
    return key.startswith("dream:")


def is_internal_session(key: str) -> bool:
    return key == HEARTBEAT_SESSION_KEY or is_dream_session(key)
