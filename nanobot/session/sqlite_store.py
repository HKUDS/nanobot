from __future__ import annotations

import json
import os
import sqlite3
import threading
from collections.abc import Callable, Generator, Iterator, Sequence
from concurrent.futures import CancelledError
from contextlib import closing, contextmanager, suppress
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from typing import Any, TypeVar, cast
from uuid import uuid4

from nanobot.providers.base import ProviderConversationState
from nanobot.session import sqlite_archive, sqlite_catalog
from nanobot.session.display_history import HistoryFact, HistoryKind, HistoryReader
from nanobot.session.history_graph import history_record_size
from nanobot.session.history_visibility import is_hidden_history_message
from nanobot.session.manager import (
    Session,
    SessionHistoryPayload,
    SessionInfo,
    SessionMetadataPayload,
    SessionPayload,
    message_preview_text,
    metadata_title,
)
from nanobot.session.model_selection import SESSION_MODEL_KEYS, SessionModelPreset
from nanobot.session.sqlite_archive import decode_object as _object
from nanobot.session.summary import is_summary_checkpoint
from nanobot.session.types import PARENT_SESSION_KEY, SESSION_TYPE_KEY

_CHECKPOINT = "runtime_checkpoint"
_INPUTS = ("pending_user_followups",)
_T = TypeVar("_T")

# The expression below defines the v6 partial index and must stay stable for upgrades.
_SUBAGENT_ORIGIN = "origin_turn_id"
_SUBAGENT_PARENT = f"json_extract(metadata, '$.{PARENT_SESSION_KEY}')"
_SUBAGENT_ORIGIN_FILTER = (
    f"json_extract(metadata, '$.{SESSION_TYPE_KEY}')='subagent' "
    f"AND json_type(metadata, '$.{PARENT_SESSION_KEY}')='text' "
    f"AND json_type(metadata, '$.subagent_task.{_SUBAGENT_ORIGIN}')='text'"
)

# Field names above are fixed by the schema; all caller-supplied values are bound.
_CHILD_HEADERS = "SELECT key, created_at, updated_at, metadata FROM sessions INDEXED BY sessions_child_listing"
_HAS_PARENT = f"json_type(metadata, '$.{PARENT_SESSION_KEY}')='text'"
_CHILD_OF = f"{_SUBAGENT_PARENT}=? AND {_HAS_PARENT}"
_SCHEDULED_HISTORY_LIMIT = 20
SCHEDULED_HISTORY_LIMIT = _SCHEDULED_HISTORY_LIMIT
_TASK_CREATED = "json_extract(metadata, '$.subagent_task.created_at')"
_TERMINAL_SCHEDULED = f"""CASE WHEN json_extract(metadata, '$.{SESSION_TYPE_KEY}')='subagent'
    AND json_type(metadata, '$.subagent_task.scheduled')='true'
    AND json_extract(metadata, '$.subagent_task.state') IN ('done','incomplete','error','cancelled','interrupted')
    THEN 1 ELSE 0 END"""
_ACTIVE_SUBAGENT_FILTER = "json_extract(metadata, '$.subagent_task.state') IN ('queued', 'running')"
_RECOVERY_JOURNALED_FILTER = (
    "json_type(metadata, '$.pending_user_turn')='true' "
    "OR (json_extract(metadata, '$.webui_recovery.status') IN ('resuming', 'awaiting_user', 'failed') "
    "AND json_type(metadata, '$.webui_recovery.recovery_id')='text')"
)
_INCOMPLETE_HISTORY_FILTER = "json_type(record, '$.content.transcript_incomplete')='true'"


def _encode(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def _create_schema_v1(db: sqlite3.Connection) -> None:
    for statement in (
        "CREATE TABLE IF NOT EXISTS storage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        """CREATE TABLE IF NOT EXISTS sessions (
            key TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            metadata TEXT NOT NULL, provider_state TEXT, last_archived INTEGER NOT NULL,
            revision INTEGER NOT NULL, generation TEXT NOT NULL,
            title TEXT NOT NULL, preview TEXT NOT NULL, visible_updated_at TEXT
        )""",
        """CREATE TABLE IF NOT EXISTS messages (
            session_key TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
            position INTEGER NOT NULL, record TEXT NOT NULL,
            PRIMARY KEY (session_key, position)
        )""",
        """CREATE TABLE IF NOT EXISTS checkpoints (
            session_key TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
            record TEXT NOT NULL
        )""",
        """CREATE TABLE IF NOT EXISTS pending_inputs (
            session_key TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
            kind TEXT NOT NULL, position INTEGER NOT NULL, record TEXT NOT NULL,
            PRIMARY KEY (session_key, kind, position)
        )""",
        "CREATE INDEX IF NOT EXISTS sessions_updated ON sessions(updated_at DESC)",
    ):
        db.execute(statement)


def _create_schema_v2(db: sqlite3.Connection) -> None:
    for statement in (
        """CREATE TABLE history_heads (
            session_key TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
            revision INTEGER NOT NULL DEFAULT 0,
            updated_at_ms INTEGER NOT NULL DEFAULT 0,
            preview TEXT NOT NULL DEFAULT '', user_preview TEXT NOT NULL DEFAULT ''
        )""",
        """CREATE TABLE history_turns (
            session_key TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
            ordinal INTEGER NOT NULL, record_count INTEGER NOT NULL,
            byte_count INTEGER NOT NULL, user_count INTEGER NOT NULL,
            completed INTEGER NOT NULL,
            PRIMARY KEY (session_key, ordinal)
        )""",
        """CREATE TABLE history_entries (
            session_key TEXT NOT NULL, turn_ordinal INTEGER NOT NULL,
            position INTEGER NOT NULL, kind TEXT NOT NULL, record TEXT NOT NULL,
            PRIMARY KEY (session_key, turn_ordinal, position),
            FOREIGN KEY (session_key, turn_ordinal)
                REFERENCES history_turns(session_key, ordinal) ON DELETE CASCADE
        )""",
    ):
        db.execute(statement)


def _create_schema_v3(db: sqlite3.Connection) -> None:
    # Empty chats can be archived before their first persisted message.
    db.execute("""CREATE TABLE session_archives (
        key TEXT PRIMARY KEY, archived_at TEXT NOT NULL
    )""")


def _create_schema_v4(db: sqlite3.Connection) -> None:
    db.execute("""CREATE TABLE session_archives_v4 (
        key TEXT PRIMARY KEY REFERENCES sessions(key)
            ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
        archived_at TEXT NOT NULL
    )""")
    db.execute("""INSERT INTO session_archives_v4 (key, archived_at)
        SELECT archives.key, archives.archived_at FROM session_archives AS archives
        JOIN sessions ON sessions.key = archives.key""")
    db.execute("DROP TABLE session_archives")
    db.execute("ALTER TABLE session_archives_v4 RENAME TO session_archives")


def _create_schema_v5(db: sqlite3.Connection) -> None:
    db.execute("""CREATE UNIQUE INDEX history_input_identity ON history_entries (
        session_key, json_extract(record, '$.content.input_id')
    ) WHERE kind='input'""")


def _create_schema_v6(db: sqlite3.Connection) -> None:
    db.execute(f"""CREATE INDEX sessions_subagent_{_SUBAGENT_ORIGIN} ON sessions (
        {_SUBAGENT_PARENT}, json_extract(metadata, '$.subagent_task.{_SUBAGENT_ORIGIN}')
    ) WHERE {_SUBAGENT_ORIGIN_FILTER}""")


# Entries upgrade version N to N+1. Preserve released entries and append upgrades.
_SCHEMA_MIGRATIONS: tuple[Callable[[sqlite3.Connection], None], ...] = (
    _create_schema_v1, _create_schema_v2, _create_schema_v3, _create_schema_v4, _create_schema_v5,
    _create_schema_v6, sqlite_archive.migrate_v7,
)


def _schema_version(db: sqlite3.Connection) -> int:
    version = int(db.execute("PRAGMA user_version").fetchone()[0])
    if not 0 <= version <= len(_SCHEMA_MIGRATIONS):
        raise RuntimeError(f"unsupported session database schema: {version}")
    return version


class SessionConflictError(RuntimeError):
    """A command refers to a replaced session or obsolete history."""


class SqliteSessionStore:
    """Synchronous repository; runtime callers use the session state's worker.

    Nested repository operations share a transaction. Runtime worker threads
    retain their own connections until their state owner drains and closes;
    administrative calls close each connection after their transaction.
    """

    def __init__(self, sessions_dir: Path) -> None:
        self.path = sessions_dir / "sessions.sqlite3"
        self._local = threading.local()

    def run_write(self, operation: Callable[[], _T]) -> _T:
        """Run one repository command inside a write transaction."""
        with self.transaction():
            return operation()

    def run_read(
        self, operation: Callable[[], _T], *, cancelled: threading.Event | None = None,
    ) -> _T:
        """Run one repository command against a consistent read snapshot."""
        with self.transaction(write=False) as db:
            if cancelled is None:
                return operation()
            if cancelled.is_set():
                raise CancelledError()
            # Interrupt long SQLite work as well as the Python-level row scans.
            db.set_progress_handler(cancelled.is_set, 1000)
            try:
                return operation()
            except sqlite3.OperationalError:
                if cancelled.is_set():
                    raise CancelledError() from None
                raise
            finally:
                db.set_progress_handler(None, 0)

    def run_read_batch(self, operation: Callable[[], _T]) -> _T:
        """Reuse one connection across independent short read transactions."""
        if getattr(self._local, "connection", None) is not None or getattr(self._local, "read_batch", None) is not None:
            return operation()
        connection: sqlite3.Connection | None = getattr(self._local, "worker_connection", None)
        owned = connection is None
        if connection is None:
            connection = self._open_connection()
        self._local.read_batch = connection
        try:
            return operation()
        finally:
            self._local.read_batch = None
            if owned:
                connection.close()

    def _open_connection(self, *, worker: bool = False, timeout: float = 5) -> sqlite3.Connection:
        if self.path.is_symlink():
            raise RuntimeError("session database must not be a symlink")
        connection = sqlite3.connect(
            self.path, timeout=timeout, isolation_level=None, check_same_thread=not worker,
        )
        connection.row_factory = sqlite3.Row
        try:
            connection.create_function("archive_decode", 1, sqlite_archive.inflate, deterministic=True)
            connection.execute("PRAGMA foreign_keys = ON")
            connection.execute("PRAGMA synchronous = FULL")
            connection.execute("PRAGMA cache_size = -64000")
            connection.execute("PRAGMA temp_store = MEMORY")
            connection.execute("PRAGMA mmap_size = 268435456")
        except BaseException:
            connection.close()
            raise
        return connection

    def worker_connection(self) -> sqlite3.Connection:
        """Retain this worker's connection; its owner closes it after the worker exits."""
        connection: sqlite3.Connection | None = getattr(self._local, "worker_connection", None)
        if connection is None:
            connection = self._open_connection(worker=True)
            self._local.worker_connection = connection
        return connection

    @contextmanager
    def transaction(self, *, write: bool = True) -> Generator[sqlite3.Connection, None, None]:
        current: sqlite3.Connection | None = getattr(self._local, "connection", None)
        if current is not None:
            yield current
            return
        if self.path.is_symlink():
            raise RuntimeError("session database must not be a symlink")
        connection: sqlite3.Connection | None = getattr(self._local, "read_batch", None)
        if connection is None:
            connection = getattr(self._local, "worker_connection", None)
        owned = connection is None
        if connection is None:
            connection = self._open_connection()
        self._local.connection = connection
        try:
            connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield connection
            connection.commit()
        except BaseException:
            connection.rollback()
            raise
        finally:
            self._local.connection = None
            if owned:
                connection.close()

    def initialize(self) -> None:
        """Initialize or upgrade the SQLite schema."""
        # WAL is persistent and must be enabled outside a transaction.
        if self.path.is_symlink():
            raise RuntimeError("session database must not be a symlink")
        connection = sqlite3.connect(self.path, timeout=30, isolation_level=None)
        try:
            # Reject newer databases before changing their persistent settings.
            _schema_version(connection)
            try:
                connection.execute("SELECT json_extract('{}', '$'), json_type('{}')")
            except sqlite3.OperationalError as exc:
                raise RuntimeError(
                    "session storage requires SQLite JSON support; use a Python build "
                    "linked to SQLite with JSON enabled"
                ) from exc
            connection.execute("PRAGMA journal_mode = WAL")
        finally:
            connection.close()
        with suppress(OSError):
            os.chmod(self.path, 0o600)
        with self.transaction() as db:
            # Recheck under the write lock in case another startup upgraded first.
            version = _schema_version(db)
            for target, migrate in enumerate(_SCHEMA_MIGRATIONS[version:], start=version + 1):
                migrate(db)
                db.execute(f"PRAGMA user_version = {target}")
            # Idempotent read-performance indexes; safe on all v7 databases without bumping user_version.
            sqlite_catalog.ensure_indexes(db)
            db.execute("""CREATE INDEX IF NOT EXISTS history_message_bodies ON history_entries
                       (session_key,turn_ordinal,position) WHERE kind IN ('input','answer','answer_segment')""")
            # Separate seeks for uncapped children and the newest scheduled history per parent.
            db.execute(f"""CREATE INDEX IF NOT EXISTS sessions_child_listing ON sessions (
                {_SUBAGENT_PARENT}, {_TERMINAL_SCHEDULED}, {_TASK_CREATED}
            ) WHERE {_HAS_PARENT}""")
            db.execute("DROP INDEX IF EXISTS sessions_parent_session_key")
            db.execute(
                """CREATE INDEX IF NOT EXISTS history_entries_session_kind ON history_entries (
                    session_key, kind, turn_ordinal, position
                )"""
            )
            db.execute(f"""CREATE INDEX IF NOT EXISTS sessions_active_subagents ON sessions (
                updated_at DESC
            ) WHERE {_ACTIVE_SUBAGENT_FILTER}""")
            db.execute(f"""CREATE INDEX IF NOT EXISTS sessions_recovery_journaled ON sessions (
                key
            ) WHERE {_RECOVERY_JOURNALED_FILTER}""")
            db.execute("""CREATE INDEX IF NOT EXISTS history_turns_uncompleted ON history_turns (
                session_key
            ) WHERE completed = 0""")
            db.execute(f"""CREATE INDEX IF NOT EXISTS history_entries_incomplete ON history_entries (
                session_key
            ) WHERE {_INCOMPLETE_HISTORY_FILTER}""")

    def _metadata(self, db: sqlite3.Connection, key: str, raw: str) -> dict[str, Any]:
        metadata = _object(raw)
        row = db.execute("SELECT record FROM checkpoints WHERE session_key=?", (key,)).fetchone()
        if row is not None:
            metadata[_CHECKPOINT] = _object(row[0])
        for kind in _INPUTS:
            values = [
                _object(row[0]) for row in db.execute(
                    "SELECT record FROM pending_inputs WHERE session_key=? AND kind=? ORDER BY position",
                    (key, kind),
                )
            ]
            if values:
                metadata[kind] = values
        return metadata

    def load(self, key: str, *, history: bool = True) -> Session | None:
        with self.transaction(write=False) as db:
            row = db.execute("SELECT * FROM sessions WHERE key=?", (key,)).fetchone()
            if row is None:
                return None
            last_archived = int(row["last_archived"])
            session = Session(
                key=key,
                created_at=datetime.fromisoformat(row["created_at"]),
                updated_at=datetime.fromisoformat(row["updated_at"]),
                metadata=self._metadata(db, key, row["metadata"]),
                last_consolidated=last_archived,
                provider_state=ProviderConversationState.from_private_record(
                    _object(row["provider_state"])
                ) if row["provider_state"] is not None else None,
                revision=row["revision"], generation=row["generation"], persisted=True,
            )
            # Headers have no messages against which to validate the archive boundary.
            session.last_archived = last_archived
            return self.load_message_window(session, 0) if history else session

    def load_message_window(self, header: Session, offset: int) -> Session:
        """Attach messages from the same read transaction as the header."""
        key = header.key
        with self.transaction(write=False) as db:
            if offset > 0 and db.execute(
                """SELECT EXISTS(SELECT 1 FROM messages WHERE session_key=? AND position=0)
                      AND EXISTS(SELECT 1 FROM messages WHERE session_key=? AND position=?)""",
                (key, key, offset - 1),
            ).fetchone()[0]:
                messages: list[dict[str, Any]] = []
                for position, record in db.execute(
                    "SELECT position, record FROM messages WHERE session_key=? AND position>=? ORDER BY position",
                    (key, offset),
                ):
                    if position != offset + len(messages):
                        break
                    messages.append(_object(record))
                else:
                    if header.last_archived <= offset + len(messages):
                        return replace(header, messages=messages, _message_offset=offset)
            # A missing anchor or inconsistent suffix must not hide valid history.
            return replace(header, messages=[_object(row[0]) for row in db.execute(
                "SELECT record FROM messages WHERE session_key=? ORDER BY position", (key,),
            )])

    def has_unarchived_messages(self, key: str) -> bool:
        """Check the indexed suffix without rescanning an idle checkpoint's retained tail."""
        with self.transaction(write=False) as db:
            header = db.execute(
                """SELECT s.last_archived, json_extract(s.metadata, '$._last_summary.captured_end'), m.position + 1
                   FROM sessions s JOIN messages m ON m.session_key=s.key
                   WHERE s.key=? ORDER BY m.position DESC LIMIT 1""", (key,),
            ).fetchone()
            if header is None:
                return False
            start, captured_end, total = header
            # A partial checkpoint contains the marker and at least one retained row.
            if isinstance(captured_end, int) and start + 1 < captured_end <= total:
                start = captured_end
            for row in db.execute(
                "SELECT record FROM messages WHERE session_key=? AND position>=? ORDER BY position",
                (key, start),
            ):
                message = _object(row[0])
                if not message.get("_command") and not is_summary_checkpoint(message):
                    return True
            return False

    @staticmethod
    def _write_checkpoint(db: sqlite3.Connection, key: str, checkpoint: object) -> None:
        if checkpoint is None:
            db.execute("DELETE FROM checkpoints WHERE session_key=?", (key,))
        else:
            db.execute(
                "INSERT INTO checkpoints (session_key, record) VALUES (?, ?) ON CONFLICT(session_key) DO UPDATE SET record=excluded.record",
                (key, _encode(checkpoint)),
            )

    @classmethod
    def _write_metadata(cls, db: sqlite3.Connection, key: str, values: dict[str, Any], *, bump_revision: bool = True) -> None:
        metadata = dict(values)
        cls._write_checkpoint(db, key, metadata.pop(_CHECKPOINT, None))
        for kind in _INPUTS:
            inputs = metadata.pop(kind, [])
            if not isinstance(inputs, list):
                raise ValueError(f"{kind} must be a list")
            db.execute("DELETE FROM pending_inputs WHERE session_key=? AND kind=?", (key, kind))
            db.executemany("INSERT INTO pending_inputs (session_key, kind, position, record) VALUES (?, ?, ?, ?)", [
                (key, kind, position, _encode(record))
                for position, record in enumerate(cast(list[object], inputs))
            ])
        db.execute("UPDATE sessions SET metadata=?, title=?, revision=revision+? WHERE key=?", (
            _encode(metadata), metadata_title(metadata), int(bump_revision), key,
        ))

    @staticmethod
    def _message_list_summary(
        session: Session,
        *,
        existing_preview: str = "",
        existing_visible: str | None = None,
        encoded_suffix: Sequence[str] = (),
        suffix_start: int = 0,
    ) -> tuple[str, str | None]:
        offset = session.message_offset
        preview = existing_preview if offset > 0 else ""
        if not preview and offset < 200:
            fallback = ""
            scanned_chars = 0
            for index, message in enumerate(session.messages[: 200 - offset]):
                encoded_index = index - suffix_start
                encoded = (
                    encoded_suffix[encoded_index]
                    if 0 <= encoded_index < len(encoded_suffix)
                    else _encode(message)
                )
                scanned_chars += len(encoded) + 1
                if scanned_chars > 1_000_000:
                    break
                if is_hidden_history_message(message):
                    continue
                text = message_preview_text(message)
                if message.get("role") == "user" and text:
                    preview = text
                    break
                if message.get("role") == "assistant" and not fallback:
                    fallback = text
            preview = preview or fallback
        last_visible = next((m["timestamp"] for m in reversed(session.messages)
                             if m.get("timestamp") and not is_hidden_history_message(m)
                             and m.get("role") in {"user", "assistant"}), None)
        if last_visible is None and offset > 0:
            last_visible = existing_visible
        return preview, last_visible

    def save(self, session: Session, *, message_start: int = 0) -> None:
        """Commit history, optionally skipping a prefix verified at this revision."""
        offset = session.message_offset
        total = session.total_message_count
        if offset and message_start < offset:
            raise ValueError("partial session cannot overwrite omitted prefix")
        if not offset <= message_start <= total:
            raise ValueError("invalid message suffix boundary")
        suffix_start = message_start - offset
        records = [_encode(message) for message in session.messages[suffix_start:]]
        provider = _encode(session.provider_state.to_private_record()) if session.provider_state else None
        with self.transaction() as db:
            row = db.execute(
                "SELECT revision, generation, preview, visible_updated_at FROM sessions WHERE key=?",
                (session.key,),
            ).fetchone()
            if row is None:
                if session.persisted:
                    raise SessionConflictError("session was deleted")
                if message_start or offset:
                    raise ValueError("a new session must include its full history")
                db.execute("""INSERT INTO sessions (
                    key, created_at, updated_at, metadata, provider_state, last_archived,
                    revision, generation, title, preview, visible_updated_at
                ) VALUES (?, ?, ?, '{}', NULL, 0, 0, ?, '', '', NULL)""", (
                    session.key, session.created_at.isoformat(), session.updated_at.isoformat(), session.generation,
                ))
            elif row["revision"] != session.revision or row["generation"] != session.generation:
                raise SessionConflictError("session history changed")
            preview, last_visible = self._message_list_summary(
                session, existing_preview=row["preview"] if row and offset else "",
                existing_visible=row["visible_updated_at"] if row and offset else None,
                encoded_suffix=records, suffix_start=suffix_start,
            )
            db.execute("UPDATE sessions SET updated_at=?, provider_state=?, last_archived=?, revision=revision+1, preview=?, visible_updated_at=? WHERE key=?", (
                session.updated_at.isoformat(), provider, session.last_archived,
                preview, last_visible, session.key,
            ))
            # Unchanged message rows do not generate writes. Appends only write the suffix.
            db.executemany("""INSERT INTO messages (session_key, position, record) VALUES (?, ?, ?)
                ON CONFLICT(session_key, position) DO UPDATE SET record=excluded.record
                WHERE CASE WHEN typeof(messages.record)='blob' THEN archive_decode(messages.record)
                           ELSE messages.record END != excluded.record""", [
                    (session.key, position, record)
                    for position, record in enumerate(records, message_start)
                ])
            db.execute("DELETE FROM messages WHERE session_key=? AND position>=?", (session.key, total))
            self._write_metadata(db, session.key, session.metadata, bump_revision=False)
        session.revision += 1
        session.persisted = True

    def save_runtime_checkpoint(self, session: Session) -> None:
        with self.transaction() as db:
            # Only the recovery record and provider state belong to this step.
            updated = db.execute(
                "UPDATE sessions SET provider_state=?, revision=revision+1 WHERE key=? AND generation=?",
                (_encode(session.provider_state.to_private_record()) if session.provider_state else None,
                 session.key, session.generation),
            )
            if not updated.rowcount:
                raise SessionConflictError("checkpoint belongs to a replaced session")
            self._write_checkpoint(db, session.key, session.metadata.get(_CHECKPOINT))
            session.revision += 1

    def update_metadata(self, key: str, updates: dict[str, Any]) -> bool:
        with self.transaction() as db:
            payload = self.read_metadata(key)
            if payload is None:
                return False
            self._write_metadata(db, key, {**payload["metadata"], **updates})
            return True

    def rename_model_preset(self, old_name: str, new_name: str) -> list[str]:
        changed: list[str] = []
        with self.transaction():
            for row in self.list_metadata():
                metadata = row["metadata"]
                try:
                    selection = SessionModelPreset.from_metadata(metadata)
                except ValueError:
                    continue
                if selection.base_preset != old_name:
                    continue
                for key in SESSION_MODEL_KEYS:
                    metadata.pop(key, None)
                metadata.update(SessionModelPreset(new_name, selection.overrides).metadata_update())
                self.replace_metadata(row["key"], metadata)
                changed.append(row["key"])
        return changed

    def replace_metadata(
        self, key: str, metadata: dict[str, Any], *, updated_at: datetime | None = None,
    ) -> None:
        with self.transaction() as db:
            self._write_metadata(db, key, metadata)
            if updated_at is not None:
                db.execute("UPDATE sessions SET updated_at=? WHERE key=?", (updated_at.isoformat(), key))

    def read_origin_summary(self, key: str) -> tuple[dict[str, Any], str] | None:
        """Read (metadata, preview) for a session from canonical messages without loading the full transcript."""
        with self.transaction(write=False) as db:
            row = db.execute(
                "SELECT metadata FROM sessions WHERE key = ?",
                (key,),
            ).fetchone()
            if row is None:
                return None
            metadata = _object(row["metadata"])
            preview = ""
            fallback_preview = ""
            cursor = db.execute(
                """SELECT record FROM messages
                   WHERE session_key = ?
                     AND (typeof(record) = 'blob' OR json_extract(record, '$.role') IN ('user', 'assistant'))
                   ORDER BY position""",
                (key,),
            )
            try:
                for (raw_record,) in cursor:
                    message = _object(raw_record)
                    if is_hidden_history_message(message):
                        continue
                    text = message_preview_text(message)
                    if not text:
                        continue
                    role = message.get("role")
                    if role == "user":
                        preview = text
                        break
                    if not fallback_preview and role == "assistant":
                        fallback_preview = text
            finally:
                cursor.close()
            return metadata, (preview or fallback_preview)

    def read_version(self, key: str) -> tuple[str, int] | None:
        """Read the committed lifecycle and revision without decoding history or metadata."""
        with self.transaction(write=False) as db:
            row = db.execute("SELECT generation, revision FROM sessions WHERE key=?", (key,)).fetchone()
            return (str(row[0]), int(row[1])) if row is not None else None

    def read_metadata(self, key: str) -> SessionMetadataPayload | None:
        with self.transaction(write=False) as db:
            row = db.execute("SELECT created_at, updated_at, metadata FROM sessions WHERE key=?", (key,)).fetchone()
            if row is None:
                return None
            return {"key": key, "created_at": row[0], "updated_at": row[1],
                    "metadata": self._metadata(db, key, row[2])}

    def recovery_candidates(self, key_prefix: str) -> list[tuple[str, bool]]:
        """Return (key, unfinished display tail) in the same order as list_sessions.

        The turn and entry primary keys locate the last ordinal and its last
        decisive fact. Fork/telemetry facts do not settle activity. As in the
        transcript reader, an incomplete marker *anywhere in that ordinal*
        takes precedence, including on imported records. The append cursor's
        `completed` flag alone cannot answer either question.
        """
        pattern = f"{key_prefix}*"
        with self.transaction(write=False) as db:
            rows = db.execute(f"""
                WITH candidates(key) AS (
                    SELECT key FROM sessions
                    WHERE key GLOB ? AND ({_RECOVERY_JOURNALED_FILTER})
                    UNION
                    SELECT session_key FROM checkpoints WHERE session_key GLOB ?
                    UNION
                    SELECT session_key FROM pending_inputs
                    WHERE session_key GLOB ? AND kind='pending_user_followups'
                    UNION
                    SELECT session_key FROM history_turns
                    WHERE session_key GLOB ? AND completed=0
                    UNION
                    SELECT session_key FROM history_entries
                    WHERE session_key GLOB ? AND {_INCOMPLETE_HISTORY_FILTER}
                ),
                scan AS (
                    SELECT s.key, s.updated_at, s.rowid AS tie,
                           json_type(s.metadata, '$.pending_user_turn')='true'
                           OR (json_extract(s.metadata, '$.webui_recovery.status')
                                   IN ('resuming', 'awaiting_user', 'failed')
                               AND json_type(s.metadata, '$.webui_recovery.recovery_id')='text')
                           OR EXISTS (SELECT 1 FROM checkpoints WHERE session_key=s.key)
                           OR EXISTS (SELECT 1 FROM pending_inputs WHERE session_key=s.key
                                      AND kind='pending_user_followups') AS journaled,
                           ({sqlite_archive.UNFINISHED_TAIL}) AS unfinished
                    FROM candidates c JOIN sessions s ON s.key = c.key
                )
                SELECT key, unfinished FROM scan WHERE journaled OR unfinished ORDER BY updated_at DESC, tie
            """, (pattern, pattern, pattern, pattern, pattern))
            return [(key, bool(unfinished)) for key, unfinished in rows]

    def read_history_header(self, key: str) -> SessionHistoryPayload | None:
        """Read search identity and metadata without runtime checkpoints or inputs."""
        with self.transaction(write=False) as db:
            row = db.execute(
                "SELECT created_at, updated_at, metadata, generation FROM sessions WHERE key=?", (key,),
            ).fetchone()
            if row is None:
                return None
            return {"key": key, "created_at": datetime.fromisoformat(row[0]).isoformat(),
                    "updated_at": datetime.fromisoformat(row[1]).isoformat(),
                    "metadata": _object(row[2]), "generation": row[3]}

    def project_session_messages(
        self,
        key: str,
        project: Callable[[SessionHistoryPayload, Iterator[tuple[int, dict[str, Any]]]], _T],
    ) -> _T | None:
        """Project the header and canonical messages without materializing history."""
        with self.transaction(write=False) as db:
            header = self.read_history_header(key)
            if header is None:
                return None
            reader = HistoryReader(db, key, self.path)
            rows = reader.canonical_messages()
            try:
                return project(header, ((index, message) for index, _, message in rows))
            finally:
                rows.close()

    def list_handle_metadata(self) -> list[dict[str, Any]]:
        """Read just the allocation headers, irrespective of archive membership."""
        with self.transaction(write=False) as db:
            return sqlite_catalog.list_handle_metadata(db)

    def list_webui_key_types(self, key_prefix: str) -> list[tuple[str, dict[str, Any]]]:
        """Read persisted keys under *key_prefix* and effective kinds, including archived sessions."""
        with self.transaction(write=False) as db:
            return sqlite_catalog.list_webui_key_types(db, key_prefix)

    def project_session_handle_names(
        self, project: Callable[[Iterator[tuple[str, object]]], _T],
    ) -> _T:
        """Stream stored names for handle ambiguity checks in the caller's snapshot."""
        with self.transaction(write=False) as db:
            rows = db.execute("SELECT key, json_extract(metadata, '$.session_handle') FROM sessions")
            try:
                return project((str(row[0]), cast(object, row[1])) for row in rows)
            finally:
                rows.close()

    def read(self, key: str) -> SessionPayload | None:
        session = self.load(key)
        if session is None:
            return None
        return {"key": key, "created_at": session.created_at.isoformat(),
                "updated_at": session.updated_at.isoformat(),
                "metadata": session.metadata, "messages": session.messages}

    def project_history(self, key: str, project: Callable[[HistoryReader], _T]) -> _T:
        """Project durable display facts and canonical messages from one snapshot."""
        with self.transaction(write=False) as db:
            return project(HistoryReader(db, key, self.path))

    def append_history(
        self, key: str, facts: list[HistoryFact], *, expected_generation: str | None,
        skip_invalid: bool = False,
    ) -> list[str]:
        encoded: list[tuple[HistoryKind, int, str, str]] = []
        errors: list[str] = []
        for fact in facts:
            try:
                # Freeze all transaction inputs from a single content snapshot; never
                # revisit caller-owned mutable content after serialization has completed.
                if fact.kind in {HistoryKind.INPUT, HistoryKind.ANSWER, HistoryKind.ANSWER_SEGMENT}:
                    frozen_content = dict(fact.content)
                    record = replace(fact, content=frozen_content).encode()
                    raw_text: object = frozen_content.get("text", "")
                    text_content: object = (
                        raw_text
                        if type(raw_text) is str
                        else cast(dict[str, Any], json.loads(record))["content"].get("text", "")
                    )
                    preview = message_preview_text({"content": text_content}) if text_content else ""
                else:
                    record = fact.encode()
                    preview = ""
                encoded.append((fact.kind, fact.created_at_ms, record, preview))
            except (ValueError, TypeError) as exc:
                if not skip_invalid:
                    raise
                errors.append(str(exc))
        if not encoded and errors:
            return errors
        with self.transaction() as db:
            row = db.execute("SELECT generation FROM sessions WHERE key=?", (key,)).fetchone()
            if row is None or (expected_generation is not None and row[0] != expected_generation):
                raise SessionConflictError("history belongs to a deleted or replaced session")
            db.execute("INSERT OR IGNORE INTO history_heads (session_key) VALUES (?)", (key,))
            tail = db.execute(
                "SELECT ordinal, record_count, completed FROM history_turns WHERE session_key=? ORDER BY ordinal DESC LIMIT 1",
                (key,),
            ).fetchone()
            ordinal, position = (int(tail[0]), int(tail[1])) if tail is not None else (0, 0)
            completed = tail is not None and bool(tail[2])
            appended = False
            for kind, created_at_ms, record, preview in encoded:
                if kind is HistoryKind.INPUT and db.execute(
                    """SELECT 1 FROM history_entries WHERE session_key=? AND kind='input'
                       AND json_extract(record, '$.content.input_id')=json_extract(?, '$.content.input_id')""",
                    (key, record),
                ).fetchone() is not None:
                    continue
                appended = True
                if completed:
                    ordinal, position = ordinal + 1, 0
                if position == 0:
                    db.execute(
                        "INSERT INTO history_turns VALUES (?, ?, 0, 0, 0, 0)", (key, ordinal),
                    )
                db.execute("INSERT INTO history_entries (session_key, turn_ordinal, position, kind, record) VALUES (?, ?, ?, ?, ?)", (
                    key, ordinal, position, kind.value, record,
                ))
                completed = kind is HistoryKind.COMPLETION
                db.execute(
                    """UPDATE history_turns SET record_count=record_count+1, byte_count=byte_count+?,
                       user_count=user_count+?, completed=? WHERE session_key=? AND ordinal=?""",
                    (history_record_size(record), int(kind is HistoryKind.INPUT),
                     int(completed), key, ordinal),
                )
                position += 1
                if preview:
                    field = "user_preview" if kind is HistoryKind.INPUT else "preview"
                    db.execute(f"UPDATE history_heads SET {field}=? WHERE session_key=? AND {field}=''", (preview, key))
                db.execute("UPDATE history_heads SET updated_at_ms=max(updated_at_ms, ?) WHERE session_key=?",
                           (created_at_ms, key))
            if appended:
                db.execute("UPDATE history_heads SET revision=revision+1 WHERE session_key=?", (key,))
        return errors

    def _truncate_display_history(self, key: str, ordinal: int, position: int) -> None:
        """Drop a display suffix and rebuild its paging/sidebar summaries before appending."""
        with self.transaction() as db:
            db.execute(
                """DELETE FROM history_entries WHERE session_key=?
                   AND (turn_ordinal>? OR (turn_ordinal=? AND position>=?))""",
                (key, ordinal, ordinal, position),
            )
            db.execute("DELETE FROM history_turns WHERE session_key=? AND ordinal>?", (key, ordinal))
            counts = db.execute(
                """SELECT count(*), coalesce(sum(coalesce(json_extract(record, '$.uncompressed_bytes'),
                                                        length(CAST(record AS BLOB)))), 0),
                          coalesce(sum(kind=?), 0)
                   FROM decoded_history_entries WHERE session_key=? AND turn_ordinal=?""",
                (HistoryKind.INPUT, key, ordinal),
            ).fetchone()
            if counts[0]:
                db.execute(
                    """UPDATE history_turns SET record_count=?, byte_count=?, user_count=?, completed=0
                       WHERE session_key=? AND ordinal=?""", (*counts, key, ordinal),
                )
            else:
                db.execute("DELETE FROM history_turns WHERE session_key=? AND ordinal=?", (key, ordinal))
            preview = user_preview = ""
            for row in db.execute(
                """SELECT kind, json_extract(record, '$.content.text') FROM decoded_history_entries
                   WHERE session_key=? AND kind IN (?, ?, ?) ORDER BY turn_ordinal, position""",
                (key, HistoryKind.INPUT, HistoryKind.ANSWER, HistoryKind.ANSWER_SEGMENT),
            ):
                text = message_preview_text({"content": row[1] or ""})
                if row[0] == HistoryKind.INPUT:
                    user_preview = user_preview or text
                else:
                    preview = preview or text
                if preview and user_preview:
                    break
            updated_at_ms = db.execute(
                "SELECT coalesce(max(json_extract(record, '$.created_at_ms')), 0) FROM decoded_history_entries WHERE session_key=?",
                (key,),
            ).fetchone()[0]
            db.execute(
                "UPDATE history_heads SET preview=?, user_preview=?, updated_at_ms=? WHERE session_key=?",
                (preview, user_preview, updated_at_ms, key),
            )

    def replace_input_suffix(self, session: Session, ordinal: int, position: int, new_input: HistoryFact) -> None:
        """Delete only the model/display suffix and persist the journal with its displayed input."""
        if session.message_offset:
            raise ValueError("replace_input_suffix requires full session history")
        key = session.key
        generation = uuid4().hex
        provider = _encode(session.provider_state.to_private_record()) if session.provider_state else None
        preview, last_visible = self._message_list_summary(session)
        with self.transaction() as db:
            changed = db.execute(
                """UPDATE sessions SET generation=?, revision=revision+1, updated_at=?, provider_state=?,
                          last_archived=?, preview=?, visible_updated_at=? WHERE key=? AND generation=? AND revision=?""",
                (generation, session.updated_at.isoformat(), provider, session.last_archived, preview, last_visible,
                 key, session.generation, session.revision),
            ).rowcount
            if changed != 1:
                raise SessionConflictError("session history changed")
            db.execute("DELETE FROM messages WHERE session_key=? AND position>=?", (key, len(session.messages)))
            self._write_metadata(db, key, session.metadata, bump_revision=False)
            self._truncate_display_history(key, ordinal, position)
            self.append_history(key, [new_input], expected_generation=generation)
        session.generation = generation
        session.revision += 1

    def copy_history_prefix(self, source_key: str, target: Session, before_input: int) -> bool:
        """Copy a display prefix alongside its canonical fork, in the caller's transaction."""
        def select(reader: HistoryReader) -> list[HistoryFact] | None:
            revision = reader.revision
            if revision is None or revision[1] < 0:
                return None
            copied: list[HistoryFact] = []
            inputs = 0
            for fact in reader.all_facts():
                if fact.kind is HistoryKind.FORK_BOUNDARY:
                    continue
                if fact.kind is HistoryKind.INPUT:
                    if inputs == before_input:
                        return copied
                    inputs += 1
                copied.append(fact)
            return copied if inputs == before_input else None

        facts = self.project_history(source_key, select)
        if facts is None:
            return False
        facts.append(HistoryFact(HistoryKind.FORK_BOUNDARY, created_at_ms=int(target.created_at.timestamp() * 1000)))
        self.append_history(target.key, facts, expected_generation=target.generation)
        return True

    def archive_candidates(self, cutoff: str) -> list[str]:
        """Enumerate unfinished maintenance after the local ISO archive cutoff."""
        with self.transaction(write=False) as db:
            return sqlite_archive.candidates(db, cutoff)

    def compress_archived(self, key: str, cutoff: str) -> bool:
        """Advance one cold-storage unit; skip locks, undone archives and changed snapshots."""
        if getattr(self._local, "connection", None) is not None:
            raise RuntimeError("archive maintenance requires an independent transaction")
        try:
            with closing(self._open_connection(timeout=0)) as db:
                return sqlite_archive.compress(db, key, cutoff)
        except sqlite3.OperationalError as exc:
            if exc.sqlite_errorcode & 0xFF in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                return False
            raise

    def archives_imported(self) -> bool:
        with self.transaction(write=False) as db:
            return db.execute("SELECT 1 FROM storage_meta WHERE key='session_archives_imported'").fetchone() is not None

    def archived_keys(self) -> list[str]:
        with self.transaction(write=False) as db:
            encoded = db.execute("SELECT json_group_array(key) FROM (SELECT key FROM session_archives ORDER BY key)").fetchone()[0]
            return cast(list[str], json.loads(encoded))

    def import_archives(self, keys: list[str]) -> list[str]:
        with self.transaction() as db:
            if db.execute("INSERT OR IGNORE INTO storage_meta (key, value) VALUES ('session_archives_imported', '1')").rowcount:
                self.set_archived(keys, True)
            return self.archived_keys()

    def set_archived(self, keys: list[str], archived: bool) -> None:
        with self.transaction() as db:
            if archived:
                db.execute("""
                    INSERT INTO session_archives (key, archived_at)
                    SELECT key, ? FROM sessions WHERE key IN (SELECT value FROM json_each(?))
                    ON CONFLICT(key) DO NOTHING
                """, (datetime.now().isoformat(), _encode(keys)))
            else:
                db.execute("DELETE FROM session_archives WHERE key IN (SELECT value FROM json_each(?))", (_encode(keys),))

    def delete(self, key: str, *, preserve_archive: bool = False) -> bool:
        with self.transaction() as db:
            archived = False
            if not preserve_archive:
                archived = db.execute("DELETE FROM session_archives WHERE key=?", (key,)).rowcount > 0
            deleted = db.execute("DELETE FROM sessions WHERE key=?", (key,)).rowcount > 0
            return archived or deleted

    def list_session_activity(self) -> list[tuple[str, str]]:
        with self.transaction(write=False) as db:
            return [(key, updated_at) for key, updated_at in db.execute(
                "SELECT key, updated_at FROM sessions ORDER BY updated_at DESC",
            )]

    def list_sessions(self) -> list[SessionInfo]:
        with self.transaction(write=False) as db:
            return [SessionInfo(key=row[0], created_at=row[1], updated_at=row[2],
                                title=row[3], preview=row[4], path=str(self.path))
                    for row in db.execute("SELECT key, created_at, updated_at, title, preview FROM sessions ORDER BY updated_at DESC")]

    def child_session_keys(self, parent_key: str) -> list[str]:
        """Find all persisted child kinds without decoding unrelated metadata."""
        with self.transaction(write=False) as db:
            return [row[0] for row in db.execute(
                f"SELECT key FROM sessions WHERE {_CHILD_OF} ORDER BY updated_at DESC",
                (parent_key,),
            )]

    def active_subagent_headers(self) -> list[tuple[str, dict[str, Any]]]:
        """Read all sessions (background or promoted) whose subagent_task is still queued or running."""
        with self.transaction(write=False) as db:
            return [(key, _object(metadata)) for key, metadata in db.execute(
                f"""SELECT key, metadata FROM sessions
                   WHERE {_ACTIVE_SUBAGENT_FILTER}
                   ORDER BY updated_at DESC, rowid""",
            )]

    def prunable_scheduled_subagent_keys(
        self, parent_key: str, *, keep: int = _SCHEDULED_HISTORY_LIMIT,
    ) -> list[str]:
        """Return oldest unpromoted terminal scheduled subagent keys exceeding *keep*."""
        with self.transaction(write=False) as db:
            return [row[0] for row in db.execute(
                f"""SELECT key FROM sessions INDEXED BY sessions_child_listing
                    WHERE {_CHILD_OF} AND {_TERMINAL_SCHEDULED}=1
                    ORDER BY {_TASK_CREATED} DESC, rowid DESC
                    LIMIT -1 OFFSET ?""",
                (parent_key, max(0, keep)),
            )]

    def prune_scheduled_subagents(
        self,
        parent_key: str,
        *,
        keep: int = _SCHEDULED_HISTORY_LIMIT,
        candidate_keys: Sequence[str] | None = None,
    ) -> list[str]:
        """Delete oldest unpromoted terminal scheduled subagents for *parent_key* beyond *keep*.

        When *candidate_keys* is provided, only keys that are both still prunable beyond
        *keep* and present in *candidate_keys* are deleted so callers holding per-key
        barriers never delete a key outside their locked scope.
        """
        allowed = set(candidate_keys) if candidate_keys is not None else None
        if allowed is not None and not allowed:
            return []
        with self.transaction() as db:
            prunable = [row[0] for row in db.execute(
                f"""SELECT key FROM sessions INDEXED BY sessions_child_listing
                    WHERE {_CHILD_OF} AND {_TERMINAL_SCHEDULED}=1
                    ORDER BY {_TASK_CREATED} DESC, rowid DESC
                    LIMIT -1 OFFSET ?""",
                (parent_key, max(0, keep)),
            )]
            removed = [key for key in prunable if allowed is None or key in allowed]
            for key in removed:
                self.delete(key)
            return removed

    def _read_headers(self, query: str, params: tuple[str, ...]) -> list[SessionMetadataPayload]:
        with self.transaction(write=False) as db:
            return [{"key": key, "created_at": created, "updated_at": updated, "metadata": _object(metadata)}
                    for key, created, updated, metadata in db.execute(query, params)]

    def list_child_session_metadata(self, parent_key: str) -> list[SessionMetadataPayload]:
        """Bound only private, finished scheduled tasks; cleanup uses all child_session_keys."""
        return self._read_headers(f"""
            WITH recent AS (
                {_CHILD_HEADERS} WHERE {_CHILD_OF} AND {_TERMINAL_SCHEDULED}=1
                ORDER BY {_TASK_CREATED} DESC, rowid DESC LIMIT {_SCHEDULED_HISTORY_LIMIT}
            )
            {_CHILD_HEADERS} WHERE {_CHILD_OF} AND {_TERMINAL_SCHEDULED}=0
            UNION ALL SELECT * FROM recent
            ORDER BY updated_at DESC
        """, (parent_key, parent_key))

    def list_metadata(self, *, archived: bool | None = None, keys: Sequence[str] | None = None) -> list[dict[str, Any]]:
        with self.transaction(write=False) as db:
            return sqlite_catalog.list_metadata(db, str(self.path), archived=archived, keys=keys)

    def list_webui_metadata(
        self,
        *,
        key_patterns: Sequence[str],
        archived: bool | None = None,
        keys: Sequence[str] | None = None,
    ) -> list[dict[str, Any]]:
        """Read sidebar rows with only the persisted metadata fields used by the WebUI."""
        with self.transaction(write=False) as db:
            return sqlite_catalog.list_metadata(
                db, str(self.path), archived=archived, keys=keys, key_patterns=key_patterns,
            )
