"""Incremental cold storage. Only the representation changes, never a logical revision."""

from __future__ import annotations

import json
import sqlite3
import zlib
from collections.abc import Iterator
from dataclasses import dataclass
from enum import IntEnum
from typing import Any, NamedTuple, cast

# Read at most this many rows or bytes per pass. One larger record may run alone;
# larger-than-supported records stay TEXT and the cursor advances past them.
_UNIT_ROWS = 128
_UNIT_BYTES = 1024 * 1024
_MAX_RECORD = 16 * 1024 * 1024
_MIN_RECORD = 128


def inflate(record: bytes) -> str:
    """A v7 BLOB is a single checksummed zlib stream of UTF-8, not SQLite JSONB."""
    stream = zlib.decompressobj()
    raw = stream.decompress(record, _MAX_RECORD + 1)
    if len(raw) > _MAX_RECORD or not stream.eof or stream.unused_data:
        raise ValueError("invalid compressed session record")
    return raw.decode("utf-8")


def decode_object(value: str | bytes) -> dict[str, Any]:
    parsed: object = json.loads(inflate(value) if isinstance(value, bytes) else value)
    if not isinstance(parsed, dict):
        raise ValueError("stored session record must be an object")
    return cast(dict[str, Any], parsed)


# Stable v7 expression index. Start discovery at the (usually much smaller)
# archive list; do not visit unrelated conversations or their recovery tails.
_OWNER = """CAST(CASE WHEN json_type({s}metadata,'$.parent_session_key') IS NULL
                      AND coalesce(json_extract({s}metadata,'$.session_type'),'conversation')='conversation'
                 THEN {s}key
                 WHEN json_extract({s}metadata,'$.session_type')='subagent'
                      AND json_type({s}metadata,'$.parent_session_key')='text'
                      AND json_extract({s}metadata,'$.subagent_task.state')
                          IN ('done','incomplete','error','cancelled','interrupted')
                 THEN json_extract({s}metadata,'$.parent_session_key') END AS TEXT)"""


def migrate_v7(db: sqlite3.Connection) -> None:
    # Keep real JSON for the v5 UNIQUE index and native SQLite integrity_check.
    # No payload rewrite or application-defined function in an index/constraint.
    db.execute(f"CREATE INDEX sessions_archive_owner ON sessions ({_OWNER.format(s='')})")
    db.execute("ALTER TABLE history_entries ADD COLUMN archived_record BLOB")
    db.execute("""CREATE VIEW decoded_history_entries AS
        SELECT session_key, turn_ordinal, position, kind, record AS header,
            CASE WHEN archived_record IS NULL THEN record
                 ELSE archive_decode(archived_record) END AS record FROM history_entries""")
    db.execute("""CREATE TABLE archive_progress (
        session_key TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
        generation TEXT NOT NULL, revision INTEGER NOT NULL, history_revision INTEGER NOT NULL,
        phase INTEGER NOT NULL, ordinal INTEGER NOT NULL, position INTEGER NOT NULL
    )""")


# Same incomplete-tail rule used for recovery. The minimal history header retains
# transcript_incomplete on *every* kind, including legacy imported records.
UNFINISHED_TAIL = """SELECT CASE WHEN
    (SELECT e.kind NOT IN ('input', 'answer', 'completion') FROM history_entries e
     WHERE e.session_key=t.session_key AND e.turn_ordinal=t.ordinal
     AND e.kind NOT IN ('fork_boundary', 'compaction', 'model_request') ORDER BY e.position DESC LIMIT 1)
    THEN 1 ELSE EXISTS (
        SELECT 1 FROM history_entries e WHERE e.session_key=t.session_key AND e.turn_ordinal=t.ordinal
        AND json_type(e.record, '$.content.transcript_incomplete')='true'
    ) END FROM history_turns t WHERE t.session_key=s.key ORDER BY t.ordinal DESC LIMIT 1"""


class _Phase(IntEnum):
    PROVIDER = 0
    MESSAGE = 1
    HISTORY = 2
    DONE = 3


class _Cursor(NamedTuple):
    phase: _Phase
    ordinal: int
    position: int


class _Snapshot(NamedTuple):
    generation: str
    revision: int
    history_revision: int
    cursor: _Cursor


# NULL/unknown child states fail closed. The parent owns archive membership;
# terminal children need not acquire their own sidebar archive flags.
_OWNER_JOIN = f"a.key=({_OWNER.format(s='s.')})"
_SCAN = f"FROM session_archives a CROSS JOIN sessions s ON {_OWNER_JOIN}"
_LOOKUP = f"FROM sessions s JOIN session_archives a ON {_OWNER_JOIN}"
_ELIGIBLE = """
    LEFT JOIN history_heads h ON h.session_key=s.key
    LEFT JOIN archive_progress p ON p.session_key=s.key AND p.generation=s.generation
        AND p.revision=s.revision AND p.history_revision=coalesce(h.revision,-1)
    WHERE a.archived_at<=:cutoff AND coalesce(p.phase,0)<3
      AND json_type(s.metadata,'$.pending_user_turn') IS NOT 'true'
      AND coalesce(json_extract(s.metadata,'$.webui_recovery.status'),'') NOT IN ('resuming','awaiting_user','failed')
      AND NOT EXISTS (SELECT 1 FROM checkpoints WHERE session_key=s.key)
      AND NOT EXISTS (SELECT 1 FROM pending_inputs WHERE session_key=s.key)
"""


# The same session/history revisions already passed the tail check when we
# saved this cursor. In particular, never rescan a finished archive at idle.
_CHECK_TAIL = f"AND CASE WHEN p.phase IS NULL THEN NOT coalesce(({UNFINISHED_TAIL}),0) ELSE 1 END"


def candidates(db: sqlite3.Connection, cutoff: str) -> list[str]:
    rows = db.execute(f"SELECT s.key {_SCAN} {_ELIGIBLE} {_CHECK_TAIL} ORDER BY s.key", {"cutoff": cutoff})
    return [row[0] for row in rows]


def _snapshot(db: sqlite3.Connection, key: str, cutoff: str, *, check_tail: bool) -> _Snapshot | None:
    # The tail may require scanning the last turn. Only do this in the read
    # transaction; generation and both revisions guard that observation at commit.
    tail = _CHECK_TAIL if check_tail else ""
    row = db.execute(f"""SELECT s.generation, s.revision, coalesce(h.revision,-1),
        coalesce(p.phase,0), coalesce(p.ordinal,-1), coalesce(p.position,-1)
        {_LOOKUP} {_ELIGIBLE} AND s.key=:key {tail}""", {"key": key, "cutoff": cutoff}).fetchone()
    return _Snapshot(row[0], row[1], row[2], _Cursor(_Phase(row[3]), row[4], row[5])) if row else None


# Index seeks on the existing primary keys, never OFFSET or a scan of an
# increasingly large already-compressed prefix. Only fetch bodies that fit.
_TABLE = ("sessions", "messages", "history_entries")
_COLUMN = ("provider_state", "record", "record")
_SELECT = (
    "SELECT rowid,-1,0,typeof(provider_state)='text' FROM sessions WHERE key=:key AND :position<0",
    """SELECT rowid,-1,position,typeof(record)='text' FROM messages
       WHERE session_key=:key AND position>:position ORDER BY position LIMIT :limit""",
    """SELECT rowid,turn_ordinal,position,archived_record IS NULL FROM history_entries
       WHERE session_key=:key AND (turn_ordinal,position)>(:ordinal,:position)
       ORDER BY turn_ordinal,position LIMIT :limit""",
)
_UPDATE = (
    "UPDATE sessions SET provider_state=? WHERE key=?",
    "UPDATE messages SET record=? WHERE session_key=? AND position=?",
    "UPDATE history_entries SET archived_record=?, record=? WHERE session_key=? AND turn_ordinal=? AND position=?",
)


def _history_header(raw: bytes) -> str:
    value = cast(dict[str, Any], json.loads(raw))
    content = value['content']
    # Retain the indexed identity, recovery marker, and logical paging budget.
    # All content projections read the original bytes through decoded_history_entries.
    return json.dumps({
        'content': {k: content[k] for k in ('input_id', 'transcript_incomplete') if k in content},
        'uncompressed_bytes': max(len(raw), value.get('uncompressed_bytes', 0)),
    }, ensure_ascii=False, separators=(',', ':'))


@dataclass
class _Unit:
    cursor: _Cursor
    updates: list[tuple[str, tuple[object, ...]]]


def _rows(db: sqlite3.Connection, key: str, start: _Cursor) -> Iterator[tuple[_Cursor, int, bool]]:
    remaining = _UNIT_ROWS
    for index in range(start.phase, _Phase.DONE):
        phase = _Phase(index)
        ordinal, position = start[1:] if phase == start.phase else (-1, -1)
        for rowid, ordinal, position, plain in db.execute(_SELECT[phase], {
            'key': key, 'ordinal': ordinal, 'position': position, 'limit': remaining + 1,
        }):
            yield _Cursor(phase, ordinal, position), rowid, bool(plain)
            remaining -= 1


def _prepare(db: sqlite3.Connection, key: str, start: _Cursor) -> _Unit:
    unit = _Unit(start, [])
    used = 0
    encoding: str = db.execute('PRAGMA encoding').fetchone()[0]
    for count, (cursor, rowid, plain) in enumerate(_rows(db, key, start)):
        if count == _UNIT_ROWS:
            break
        phase = cursor.phase
        if plain:
            # Incremental BLOB I/O also works on TEXT. Inspect its size without
            # asking SQLite or Python to materialize an unbounded legacy row.
            with db.blobopen(_TABLE[phase], _COLUMN[phase], rowid, readonly=True) as blob:
                size = len(blob)
                if _MIN_RECORD <= size <= _MAX_RECORD:
                    if used and used + size > _UNIT_BYTES:
                        break
                    used += size
                    raw = blob.read()
                    if encoding != 'UTF-8':
                        raw = raw.decode(encoding).encode('utf-8')
                    if len(raw) <= _MAX_RECORD:
                        packed = zlib.compress(raw, level=3)
                        args: tuple[object, ...]
                        if phase == _Phase.HISTORY:
                            header = _history_header(raw)
                            cost = len(packed) + len(header.encode('utf-8'))
                            args = (packed, header, key, cursor.ordinal, cursor.position)
                        else:
                            cost = len(packed)
                            args = (packed, key) if phase == _Phase.PROVIDER else (packed, key, cursor.position)
                        if cost + 16 < size:
                            unit.updates.append((_UPDATE[phase], args))
        unit.cursor = cursor
    else:
        unit.cursor = _Cursor(_Phase.DONE, -1, -1)
    return unit


def compress(db: sqlite3.Connection, key: str, cutoff: str) -> bool:
    """Own two short transactions on an idle, no-wait connection in WAL mode."""
    db.execute('BEGIN')
    snapshot = _snapshot(db, key, cutoff, check_tail=True)
    if snapshot is None:
        db.rollback()
        return False
    unit = _prepare(db, key, snapshot.cursor)
    db.commit()

    db.execute('BEGIN IMMEDIATE')
    if _snapshot(db, key, cutoff, check_tail=False) != snapshot:
        db.rollback()
        return False
    for sql, args in unit.updates:
        db.execute(sql, args)
    db.execute("""INSERT INTO archive_progress VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(session_key) DO UPDATE SET generation=excluded.generation,
        revision=excluded.revision, history_revision=excluded.history_revision,
        phase=excluded.phase, ordinal=excluded.ordinal, position=excluded.position""",
        (key, *snapshot[:3], *unit.cursor))
    db.commit()
    return True
