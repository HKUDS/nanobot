from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path
from typing import Any

from loguru import logger
from pydantic import BaseModel, TypeAdapter, ValidationError
from websockets.asyncio.server import ServerConnection

from nanobot.session.manager import SessionManager
from nanobot.session.recovery import recovery_state_from_metadata
from nanobot.session.types import PARENT_SESSION_KEY, SessionTypes
from nanobot.session.webui_turns import latest_live_websocket_turn
from nanobot.utils.atomic_file import atomic_write_text
from nanobot.utils.cancellation import shield_and_drain
from nanobot.webui.metadata import WEBUI_PRESET_DRAFT_KEY
from nanobot.webui.session_identity import (
    channel_session_chat_id,
    is_valid_webui_chat_id,
    session_catalog_key_patterns,
    webui_chat_id,
)
from nanobot.webui.session_list_index import conversation_activity_ms
from nanobot.webui.sidebar_state import WebUISidebarState, ensure_webui_archives_imported

VIEW_MS = 8 * 60 * 60_000
INTERACTION_MS = 30 * 60_000


class PanelSlot(BaseModel):
    key: str
    generation: str
    sequence: int
    viewed_until_ms: int = 0
    queued: bool = False
    unread: bool = False
    pinned: bool = False


class PanelRow(PanelSlot):
    active_until_ms: int = 0
    running: bool = False
    recovery: bool = False

    def live(self, now: int) -> bool:
        return (
            self.pinned or self.queued or self.unread or self.running or self.recovery
            or max(self.viewed_until_ms, self.active_until_ms) > now
        )


_SLOTS = TypeAdapter(Sequence[PanelSlot])


def _panel_chat_id(key: str) -> str | None:
    native = webui_chat_id(key)
    return native if is_valid_webui_chat_id(native) else channel_session_chat_id(key)


def _project(stored: list[dict[str, Any]], types: SessionTypes, slots: dict[str, PanelRow], *,
             active_parents: set[str], sequence: int, cold: bool,
             target: str | None, hints: dict[str, bool],
             pinned_override: set[str] | None = None,
             cold_pins: set[str] | frozenset[str] = frozenset()) -> tuple[list[PanelRow], bool]:
    now = time.time_ns() // 1_000_000
    rows: list[PanelRow] = []
    accepted = False
    for session in reversed(stored):
        key, metadata = session["key"], session["metadata"]
        chat_id = _panel_chat_id(key)
        if (chat_id is None or metadata.get(WEBUI_PRESET_DRAFT_KEY)
                or not types.public_history(metadata)):
            continue
        old = slots.get(key)
        row = (old.model_copy() if old and old.generation == session["generation"]
               else PanelRow(key=key, generation=session["generation"], sequence=0))
        if cold and key in cold_pins:
            row.pinned = True
        activity = conversation_activity_ms(session)
        row.active_until_ms = min(activity, now) + INTERACTION_MS if activity else 0
        row.running = key in active_parents or latest_live_websocket_turn(chat_id) is not None
        recovery = recovery_state_from_metadata(metadata) if webui_chat_id(key) is not None else None
        row.recovery = recovery is not None and recovery["status"] in ("awaiting_user", "failed")
        keep_slot = row.live(now) if cold else old is not None and old.live(now)
        if pinned_override is not None:
            row.pinned = key in pinned_override
        if key == target:
            accepted = True
            if hints.get("viewed"):
                row.viewed_until_ms = now + VIEW_MS
            row.queued = hints.get("queued", row.queued)
            row.unread = hints.get("unread", row.unread)
            row.pinned = hints.get("pinned", row.pinned)
        if row.live(now):
            if not row.sequence or not keep_slot:
                sequence += 1
                row.sequence = sequence
            rows.append(row)
    return sorted(rows, key=lambda row: (not row.pinned, row.sequence)), accepted


class ActiveDialogueFeed:
    def __init__(self, sessions: SessionManager | None, path: Path, authorized: set[ServerConnection],
                 send: Callable[..., Awaitable[None]], *,
                 sidebar_state: WebUISidebarState | None = None) -> None:
        self._sessions = sessions
        self._path = path
        self._authorized = authorized
        self._send = send
        self._sidebar_state = sidebar_state
        self._subscribers: set[ServerConnection] = set()
        self._rows: list[PanelRow] | None = None
        self._sequence = 0
        self._lock = asyncio.Lock()

    def discard(self, connection: ServerConnection) -> None:
        self._subscribers.discard(connection)

    def _load(self) -> list[PanelRow]:
        try:
            slots = _SLOTS.validate_json(self._path.read_bytes(), strict=True)
        except FileNotFoundError:
            return []
        except (OSError, ValidationError):
            logger.warning("Could not read active conversation list {}", self._path)
            return []
        return [PanelRow(**slot.model_dump()) for slot in slots]

    async def command(self, connection: ServerConnection, envelope: dict[str, Any]) -> bool:
        if connection not in self._authorized or self._sessions is None:
            await self._send(connection, "error", detail="access_denied")
            return False
        if envelope["type"] == "get_active_dialogues":
            await shield_and_drain(self._refresh(None, requester=connection))
            return False
        key = envelope.get("key")
        hints = {k: v for k, v in envelope.items() if k not in ("type", "key")}
        if (not isinstance(key, str) or _panel_chat_id(key) is None or not hints
                or hints.keys() - {"viewed", "queued", "unread", "pinned"} or not all(type(v) is bool for v in hints.values())
                or hints.get("viewed", True) is not True):
            await self._send(connection, "error", detail="invalid_active_dialogue")
            return False
        if not await shield_and_drain(self._refresh([key], hints=hints)):
            await self._send(connection, "error", detail="active_dialogue_unavailable")
            return False
        return True

    async def changed(self, keys: Sequence[str], *, confirmed_removal: bool = False) -> None:
        if self._sessions is not None and (self._rows is not None or confirmed_removal):
            await shield_and_drain(self._refresh(keys))

    async def mark_viewed(self, key: str) -> None:
        if self._sessions is not None:
            await shield_and_drain(self._refresh([key], hints={"viewed": True}))

    async def sync_pins(self, pinned_keys: Sequence[str]) -> None:
        if self._sessions is not None:
            await shield_and_drain(self._refresh(pinned_keys, pinned_override=set(pinned_keys)))

    async def _refresh(self, keys: Sequence[str] | None, *, requester: ServerConnection | None = None,
                       hints: dict[str, bool] | None = None,
                       pinned_override: set[str] | None = None) -> bool:
        sessions = self._sessions
        assert sessions is not None
        async with self._lock:
            cold = self._rows is None
            previous = await asyncio.to_thread(self._load) if self._rows is None else self._rows
            slots = {row.key: row for row in previous}
            if cold:
                self._sequence = max((r.sequence for r in previous), default=0)
            cold_pins: set[str] = set()
            if cold and self._sidebar_state is not None and pinned_override is None:
                saved_sidebar = await self._sidebar_state.read()
                cold_pins = set(saved_sidebar.get("pinned_keys", ()))
            if pinned_override is not None:
                current_pinned = {row.key for row in previous if row.pinned}
                if pinned_override == current_pinned:
                    return True
            target = keys[0] if hints and keys else None
            lookup = (
                None
                if keys is None and not self._subscribers
                else list(slots.keys() | set(keys or ()) | cold_pins)
            )
            await ensure_webui_archives_imported(sessions.state)
            active_parents = {
                parent
                for _, metadata in await sessions.state.active_subagent_headers()
                if not sessions.types.public_history(metadata)
                and isinstance(parent := metadata.get(PARENT_SESSION_KEY), str)
            }
            rows, accepted = await sessions.state.query_metadata(
                lambda stored: _project(stored, sessions.types, slots, active_parents=active_parents,
                                        sequence=self._sequence, cold=cold, target=target, hints=hints or {},
                                        pinned_override=pinned_override, cold_pins=cold_pins),
                archived=False, keys=lookup, key_patterns=await asyncio.to_thread(session_catalog_key_patterns),
            )
            if rows:
                self._sequence = max(self._sequence, max(row.sequence for row in rows))
            if cold and self._sidebar_state is not None and pinned_override is None:
                imported = None
                for row in rows:
                    if row.pinned and row.key not in cold_pins:
                        try:
                            state, changed = await self._sidebar_state.set_pinned(row.key, True)
                            if changed:
                                imported = state
                        except (OSError, ValueError):
                            logger.warning("Could not sync pinned topic {} to sidebar state", row.key)
                if imported is not None:
                    for client in tuple(self._authorized):
                        await self._send(client, "sidebar_state_updated", state=imported)
            recipients: set[ServerConnection] = set()
            if rows != previous:
                saved = _SLOTS.dump_json(rows)
                if saved != _SLOTS.dump_json(previous):
                    try:
                        await asyncio.to_thread(atomic_write_text, self._path, saved.decode())
                    except OSError:
                        logger.opt(exception=True).warning("Could not save active conversation list {}", self._path)
                recipients.update(self._subscribers)
            self._rows = rows
            if requester is not None and requester in self._authorized:
                self._subscribers.add(requester)
                recipients.add(requester)
            if recipients:
                wire = [row.model_dump(exclude={"generation"}) for row in rows]
                for client in recipients & self._authorized:
                    await self._send(client, "active_dialogues", rows=wire)
            return accepted
