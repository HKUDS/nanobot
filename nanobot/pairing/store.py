from __future__ import annotations

import json
import secrets
import string
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal, cast

from loguru import logger

from nanobot.config.paths import get_data_dir
from nanobot.utils.helpers import _write_text_atomic  # pyright: ignore[reportPrivateUsage]

_LOCK = threading.Lock()
_ALPHABET = string.ascii_uppercase + string.digits
_CODE_LENGTH = 8
_TTL_DEFAULT_S = 600


def _store_path() -> Path:
    return get_data_dir() / "pairing.json"


def _load() -> dict[str, Any]:
    path = _store_path()
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {"approved": {}, "pending": {}}
    except json.JSONDecodeError:
        logger.warning("Corrupted pairing store, resetting")
        return {"approved": {}, "pending": {}}
    except OSError:
        logger.warning("Pairing store temporarily unreadable: {}", path)
        raise
    if not isinstance(data, dict):
        logger.warning("Corrupted pairing store, resetting")
        return {"approved": {}, "pending": {}}

    data = cast(dict[str, Any], data)
    raw_approved = data.get("approved")
    approved = cast(dict[str, Any], raw_approved) if isinstance(raw_approved, dict) else {}
    data["approved"] = approved
    raw_pending = data.get("pending")
    pending = cast(dict[str, Any], raw_pending) if isinstance(raw_pending, dict) else {}
    data["pending"] = pending

    for channel, users in approved.items():
        if not isinstance(users, list):
            users = []
        data["approved"][channel] = {str(user) for user in cast(list[object], users)}
    return data


def _save(data: dict[str, Any]) -> None:
    path = _store_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    raw_approved = data.get("approved")
    approved = cast(dict[str, Any], raw_approved) if isinstance(raw_approved, dict) else {}
    raw_pending = data.get("pending")
    pending = cast(dict[str, Any], raw_pending) if isinstance(raw_pending, dict) else {}
    payload: dict[str, Any] = {
        "approved": {ch: sorted(list(cast(set[str], users))) for ch, users in approved.items()},
        "pending": dict(pending),
    }
    _write_text_atomic(path, json.dumps(payload, indent=2, ensure_ascii=False))


def _notify_changed(on_change: Callable[[], object] | None) -> None:
    if on_change is not None:
        try:
            on_change()
        except Exception:
            logger.exception("Could not publish pairing change")


def _gc_pending(data: dict[str, Any]) -> None:
    now = time.time()
    pending: dict[str, Any] = data.get("pending") or {}
    expired: list[str] = []
    for code, info in pending.items():
        if not isinstance(info, dict):
            expired.append(code)
            continue
        entry = cast(dict[str, Any], info)
        expires_at = entry.get("expires_at")
        if (
            not isinstance(entry.get("channel"), str)
            or not entry["channel"]
            or entry.get("sender_id") is None
            or isinstance(expires_at, bool)
            or not isinstance(expires_at, (int, float))
            or expires_at < now
        ):
            expired.append(code)
    for code in expired:
        del pending[code]
    data["pending"] = pending


def generate_code(
    channel: str,
    sender_id: str,
    ttl: int = _TTL_DEFAULT_S,
    *,
    on_change: Callable[[], object] | None = None,
) -> str:
    with _LOCK:
        data = _load()
        _gc_pending(data)
        sender = str(sender_id)
        for code, info in data.get("pending", {}).items():
            if info["channel"] == channel and str(info["sender_id"]) == sender:
                return code

        raw = "".join(secrets.choice(_ALPHABET) for _ in range(_CODE_LENGTH))
        code = f"{raw[:4]}-{raw[4:]}"

        data.setdefault("pending", {})[code] = {
            "channel": channel,
            "sender_id": sender,
            "created_at": time.time(),
            "expires_at": time.time() + ttl,
        }
        _save(data)
        logger.info("Generated pairing code {} for {}@{}", code, sender_id, channel)
    _notify_changed(on_change)
    return code


def record_delivery(
    code: str, status: Literal["sending", "sent", "failed"],
    *, on_change: Callable[[], object] | None = None,
) -> None:
    try:
        with _LOCK:
            data = _load()
            _gc_pending(data)
            info = data["pending"].get(code)
            if info is None or info.get("delivery_status") in ("sent", status):
                return
            info["delivery_status"] = status
            _save(data)
    except OSError:
        logger.warning("Could not persist pairing reply delivery status")
        return
    _notify_changed(on_change)


def approve_code(
    code: str, *, on_change: Callable[[], object] | None = None,
) -> tuple[str, str] | None:
    with _LOCK:
        data = _load()
        _gc_pending(data)
        pending: dict[str, Any] = data.get("pending", {})
        info = pending.pop(code, None)
        if info is None:
            return None
        channel = info["channel"]
        sender_id = str(info["sender_id"])
        data.setdefault("approved", {}).setdefault(channel, set()).add(sender_id)
        _save(data)
        logger.info("Approved pairing code {} for {}@{}", code, sender_id, channel)
    _notify_changed(on_change)
    return channel, sender_id


def deny_code(code: str, *, on_change: Callable[[], object] | None = None) -> bool:
    with _LOCK:
        data = _load()
        _gc_pending(data)
        pending: dict[str, Any] = data.get("pending", {})
        if code not in pending:
            return False
        del pending[code]
        _save(data)
        logger.info("Denied pairing code {}", code)
    _notify_changed(on_change)
    return True


def is_approved(channel: str, sender_id: str) -> bool:
    with _LOCK:
        try:
            data = _load()
        except OSError:
            return False
        approved: dict[str, set[str]] = data.get("approved", {})
        return str(sender_id) in approved.get(channel, set())


def list_pending() -> list[dict[str, Any]]:
    with _LOCK:
        try:
            data = _load()
        except OSError:
            return []
        _gc_pending(data)
        return [
            {"code": code, **info}
            for code, info in data.get("pending", {}).items()
            if isinstance(info, dict)
        ]


def revoke(
    channel: str, sender_id: str, *, on_change: Callable[[], object] | None = None,
) -> bool:
    with _LOCK:
        data = _load()
        approved: dict[str, set[str]] = data.get("approved", {})
        users = approved.get(channel, set())
        sid = str(sender_id)
        if sid not in users:
            return False
        users.discard(sid)
        if not users:
            del approved[channel]
        _save(data)
        logger.info("Revoked {} from {}", sid, channel)
    _notify_changed(on_change)
    return True


def clear_channel(channel: str) -> dict[str, int]:
    with _LOCK:
        data = _load()
        _gc_pending(data)
        approved: dict[str, set[str]] = data.get("approved", {})
        approved_users = approved.pop(channel, set())

        pending: dict[str, Any] = data.get("pending", {})
        pending_codes = [
            code
            for code, info in pending.items()
            if str(info.get("channel", "")) == channel
        ]
        for code in pending_codes:
            del pending[code]

        if not approved_users and not pending_codes:
            return {"approved": 0, "pending": 0}

        _save(data)
        logger.info(
            "Cleared {} approved sender(s) and {} pending request(s) from {}",
            len(approved_users),
            len(pending_codes),
            channel,
        )
        return {"approved": len(approved_users), "pending": len(pending_codes)}


def format_pairing_reply(code: str) -> str:
    return (
        "Hi! This is your private nanobot.\n\n"
        f"Your pairing code is: `{code}`\n\n"
        "Open the nanobot WebUI and enter this code to pair your chat account.\n"
        f"Without the WebUI, approve it from an already paired chat with "
        f"`/pairing approve {code}`."
    )
