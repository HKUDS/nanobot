"""Ordered durable dialogue membership. WebUI protocol:

On every connect/reconnect send {type: "get_active_dialogues"}. The response
and later deltas have event: "active_dialogues", snapshot: bool, revision: int,
rows: ActiveDialogueRow[], removed: string[]. A snapshot replaces all rows;
a delta upserts rows and removes keys. Ignore stale deltas; get a fresh snapshot
on a revision gap. Sort by ascending sequence. Clients expire timed reasons
locally; re-admission after all reasons expire obtains a new sequence.

Client commands: {type: "update_active_dialogue", key: durableSessionKey,
viewed?: true, queued?: boolean, unread?: boolean}. Send explicit navigations
and known flag edges, not initial false defaults or stream updates. Omitted
fields are unchanged. The gateway owns running, recovery and interaction expiry.
"""

from __future__ import annotations

import sqlite3
import time
from collections.abc import Callable
from datetime import datetime
from typing import TypedDict

from nanobot.session.types import SESSION_TYPE_KEY, SessionTypes
from nanobot.session.webui_identity import (
    WEBUI_PRESET_DRAFT_KEY,
    is_valid_webui_chat_id,
    webui_chat_id,
)

VIEW_MS = 8 * 60 * 60 * 1000
INTERACTION_MS = 30 * 60 * 1000
# SQLite can range-seek exactly the live rows, even after years of expired views.
_EXPIRY = "CASE WHEN queued OR unread OR running OR recovery THEN 9223372036854775807 ELSE max(viewed_until_ms, active_until_ms) END"
_LIVE = f"SELECT * FROM active_dialogues WHERE ({_EXPIRY}) > ? ORDER BY sequence"


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def timestamp_ms(value: str | None) -> int:
    try:
        return int(datetime.fromisoformat(value).timestamp() * 1000) if value else 0
    except (ValueError, OverflowError, OSError):
        return 0


def valid_dialogue_key(key: str) -> bool:
    return is_valid_webui_chat_id(webui_chat_id(key))


class ActiveDialogueRow(TypedDict):
    key: str
    sequence: int
    viewed_until_ms: int
    active_until_ms: int
    queued: bool
    unread: bool
    running: bool
    recovery: bool


class ActiveDialogueUpdate(TypedDict):
    snapshot: bool
    revision: int
    rows: list[ActiveDialogueRow]
    removed: list[str]


def create_schema(db: sqlite3.Connection) -> None:
    db.execute("""CREATE TABLE active_dialogues (
        key TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
        sequence INTEGER NOT NULL, viewed_until_ms INTEGER NOT NULL, active_until_ms INTEGER NOT NULL,
        queued INTEGER NOT NULL, unread INTEGER NOT NULL, running INTEGER NOT NULL, recovery INTEGER NOT NULL
    )""")
    db.execute(f"CREATE INDEX active_dialogues_expiry ON active_dialogues(({_EXPIRY}))")
    db.execute("INSERT INTO storage_meta VALUES ('dialogue_revision', '0')")


def _row(r: sqlite3.Row) -> ActiveDialogueRow:
    return ActiveDialogueRow(key=r['key'], sequence=r['sequence'], viewed_until_ms=r['viewed_until_ms'],
                             active_until_ms=r['active_until_ms'], queued=bool(r['queued']), unread=bool(r['unread']),
                             running=bool(r['running']), recovery=bool(r['recovery']))


def _live(row: ActiveDialogueRow, now: int) -> bool:
    return (row['queued'] or row['unread'] or row['running'] or row['recovery']
            or max(row['viewed_until_ms'], row['active_until_ms']) > now)


class ActiveDialogues:
    """Operations participate in the caller's session transaction, never an independent write."""

    def __init__(self, types: SessionTypes, changed: Callable[[ActiveDialogueUpdate], None]) -> None:
        self.types = types
        self.changed = changed

    @staticmethod
    def _advance(db: sqlite3.Connection) -> int:
        return int(db.execute("UPDATE storage_meta SET value=value+1 WHERE key='dialogue_revision' RETURNING value").fetchone()[0])

    def snapshot(self, db: sqlite3.Connection) -> ActiveDialogueUpdate:
        revision = int(db.execute("SELECT value FROM storage_meta WHERE key='dialogue_revision'").fetchone()[0])
        return ActiveDialogueUpdate(snapshot=True, revision=revision, rows=[_row(r) for r in db.execute(_LIVE, (now_ms(),))], removed=[])

    def remove(self, db: sqlite3.Connection, key: str) -> None:
        if db.execute("DELETE FROM active_dialogues WHERE key=?", (key,)).rowcount:
            self.changed(ActiveDialogueUpdate(snapshot=False, revision=self._advance(db), rows=[], removed=[key]))

    def update(self, db: sqlite3.Connection, key: str, *, viewed: bool = False, activity_ms: int = 0,
               queued: bool | None = None, unread: bool | None = None, running: bool | None = None,
               generation: str | None = None) -> bool:
        if not valid_dialogue_key(key):
            return False
        # Never load messages, checkpoints, attachments, or the sidebar catalog for navigation.
        header = db.execute(f"""SELECT generation, coalesce(json_extract(metadata,'$.{SESSION_TYPE_KEY}'),
            CASE WHEN json_type(metadata,'$.{SESSION_TYPE_KEY}') IS NULL THEN 'conversation' END) AS kind,
            json_extract(metadata,'$.{WEBUI_PRESET_DRAFT_KEY}') AS draft,
            json_extract(metadata,'$.webui_recovery.status') AS recovery_status,
            json_type(metadata,'$.webui_recovery.recovery_id') AS recovery_id_type,
            EXISTS(SELECT 1 FROM session_archives WHERE key=sessions.key) AS archived
            FROM sessions WHERE key=?""", (key,)).fetchone()
        if header is None or (generation is not None and generation != header['generation']):
            return False
        if header['draft'] or header['archived'] or not self.types.public_history({SESSION_TYPE_KEY: header['kind']}):
            self.remove(db, key)
            return False
        now = now_ms()
        stored = db.execute('SELECT * FROM active_dialogues WHERE key=?', (key,)).fetchone()
        previous = _row(stored) if stored else None
        row = previous.copy() if previous else ActiveDialogueRow(key=key, sequence=0, viewed_until_ms=0,
            active_until_ms=0, queued=False, unread=False, running=False, recovery=False)
        if queued is not None:
            row['queued'] = queued
        if unread is not None:
            row['unread'] = unread
        if running is not None:
            row['running'] = running
        row['recovery'] = header['recovery_id_type'] == 'text' and header['recovery_status'] in ('awaiting_user', 'failed')
        if viewed:
            row['viewed_until_ms'] = max(row['viewed_until_ms'], now + VIEW_MS)
        if activity_ms:
            row['active_until_ms'] = max(row['active_until_ms'], min(now, activity_ms) + INTERACTION_MS)
        if not _live(row, now):
            if previous is not None and row != previous:
                self.remove(db, key)
            return True
        if row == previous:
            return True
        revision = self._advance(db)
        if previous is None or not _live(previous, now):
            row['sequence'] = revision
        db.execute('''INSERT INTO active_dialogues VALUES (:key,:sequence,:viewed_until_ms,:active_until_ms,:queued,:unread,:running,:recovery)
            ON CONFLICT(key) DO UPDATE SET sequence=excluded.sequence, viewed_until_ms=excluded.viewed_until_ms,
            active_until_ms=excluded.active_until_ms, queued=excluded.queued, unread=excluded.unread,
            running=excluded.running, recovery=excluded.recovery''', row)
        self.changed(ActiveDialogueUpdate(snapshot=False, revision=revision, rows=[row], removed=[]))
        return True
