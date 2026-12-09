"""Dedicated persistent store for session-to-channel delivery routes.

Stored physically under ``<data_dir>/delivery/routes.sqlite3`` beside
``outbox.sqlite3`` so routing addresses stay separate from core conversation
state in ``sessions.sqlite3``. Supports 1:N routes per ``session_key``.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
from collections.abc import Generator
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast

from nanobot.channels.notification_routes import notification_metadata


@dataclass(frozen=True)
class SessionRoute:
    """One delivery target bound to a logical session."""

    channel: str
    chat_id: str
    metadata: dict[str, Any] = field(default_factory=dict)
    generation: str | None = None
    route_id: str = "default"
    interactive: bool = False


class SessionRouteStore:
    """Persist and resolve 1:N channel delivery routes per ``session_key``.

    When *path* is ``None``, routes live in process memory only (useful for
    ephemeral CLI runs, SDK embeds, and isolated unit tests).
    """

    def __init__(self, path: Path | None = None) -> None:
        self.path = path
        self._initialized = False
        self._loaded = path is None
        self._db: sqlite3.Connection | None = None
        self._memory: dict[str, dict[str, tuple[SessionRoute, bool, float]]] = {}

    def __enter__(self) -> SessionRouteStore:
        self.open_persistent()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def close(self) -> None:
        """Close any persistent SQLite connection held by this store."""
        if self._db is not None:
            self._db.close()
            self._db = None

    def _open_db(self) -> sqlite3.Connection:
        assert self.path is not None
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if not self.path.exists():
            fd = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
            os.close(fd)
        db = sqlite3.connect(self.path, timeout=5.0)
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=NORMAL")
        db.execute("PRAGMA secure_delete=ON")
        db.row_factory = sqlite3.Row
        if not self._initialized:
            with db:
                db.execute(
                    """CREATE TABLE IF NOT EXISTS session_routes (
                        session_key TEXT NOT NULL,
                        route_id TEXT NOT NULL,
                        channel TEXT NOT NULL,
                        chat_id TEXT NOT NULL,
                        metadata TEXT NOT NULL,
                        generation TEXT,
                        interactive INTEGER NOT NULL DEFAULT 0,
                        is_primary INTEGER NOT NULL DEFAULT 1,
                        updated REAL NOT NULL,
                        PRIMARY KEY (session_key, route_id)
                    )"""
                )
                db.execute(
                    """CREATE INDEX IF NOT EXISTS idx_session_routes_key
                    ON session_routes (session_key, is_primary DESC, updated DESC)"""
                )
            self._initialized = True
        return db

    @contextmanager
    def _transaction(self) -> Generator[sqlite3.Connection, None, None]:
        if self._db is not None:
            with self._db:
                yield self._db
            return
        db = self._open_db()
        try:
            with db:
                yield db
        finally:
            db.close()

    def open_persistent(self) -> None:
        """Keep a reusable WAL connection open (for long-lived gateway processes)."""
        if self.path is not None and self._db is None:
            db = self._open_db()
            try:
                self._db = db
                self._ensure_loaded()
            except Exception:
                self._db = None
                db.close()
                raise

    def _ensure_loaded(self) -> None:
        if self._loaded:
            return
        if self.path is None or not self.path.exists():
            self._loaded = True
            return
        with self._transaction() as db:
            rows = db.execute(
                """SELECT session_key, route_id, channel, chat_id, metadata,
                          generation, interactive, is_primary, updated
                FROM session_routes
                ORDER BY session_key, is_primary DESC, updated DESC"""
            ).fetchall()
        for row in rows:
            raw_meta = json.loads(row["metadata"])
            metadata = cast(dict[str, Any], raw_meta) if isinstance(raw_meta, dict) else {}
            route = SessionRoute(
                channel=row["channel"],
                chat_id=row["chat_id"],
                metadata=metadata,
                generation=row["generation"],
                route_id=row["route_id"],
                interactive=bool(row["interactive"]),
            )
            bucket = self._memory.setdefault(row["session_key"], {})
            bucket[route.route_id] = (route, bool(row["is_primary"]), float(row["updated"]))
        self._loaded = True

    @staticmethod
    def sanitize_route(route: SessionRoute) -> SessionRoute:
        """Strip transient sender/turn metadata before persisting a session route."""
        return SessionRoute(
            channel=route.channel,
            chat_id=route.chat_id,
            metadata=notification_metadata(route.channel, route.metadata),
            generation=route.generation,
            route_id=route.route_id,
            interactive=route.interactive,
        )

    def upsert(
        self,
        session_key: str,
        route: SessionRoute,
        *,
        primary: bool = True,
    ) -> SessionRoute:
        """Persist or update one route binding for *session_key*."""
        self._ensure_loaded()
        stored = self.sanitize_route(route)
        bucket = self._memory.get(session_key)
        existing = bucket.get(stored.route_id) if bucket is not None else None
        has_other_primary = bool(
            primary
            and bucket is not None
            and any(
                was_primary and existing_id != stored.route_id
                for existing_id, (_, was_primary, _) in bucket.items()
            )
        )
        # Skip redundant writes when the persisted route binding has not changed.
        if existing is not None and existing[0] == stored and existing[1] == primary and not has_other_primary:
            return stored

        now = time.time()
        if self.path is not None:
            metadata_json = json.dumps(stored.metadata, ensure_ascii=False)
            with self._transaction() as db:
                if primary:
                    db.execute(
                        """UPDATE session_routes SET is_primary = 0
                        WHERE session_key = ? AND route_id != ? AND is_primary = 1""",
                        (session_key, stored.route_id),
                    )
                db.execute(
                    """INSERT INTO session_routes (
                        session_key, route_id, channel, chat_id, metadata,
                        generation, interactive, is_primary, updated
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(session_key, route_id) DO UPDATE SET
                        channel = excluded.channel,
                        chat_id = excluded.chat_id,
                        metadata = excluded.metadata,
                        generation = excluded.generation,
                        interactive = excluded.interactive,
                        is_primary = excluded.is_primary,
                        updated = excluded.updated""",
                    (
                        session_key,
                        stored.route_id,
                        stored.channel,
                        stored.chat_id,
                        metadata_json,
                        stored.generation,
                        int(stored.interactive),
                        int(primary),
                        now,
                    ),
                )

        target_bucket = self._memory.setdefault(session_key, {})
        if primary:
            for existing_id, (existing_route, was_primary, ts) in list(target_bucket.items()):
                if was_primary and existing_id != stored.route_id:
                    target_bucket[existing_id] = (existing_route, False, ts)
        target_bucket[stored.route_id] = (stored, primary, now)
        return stored

    def list_routes(self, session_key: str) -> list[SessionRoute]:
        """Return all persisted routes for *session_key*, primary first."""
        self._ensure_loaded()
        bucket = self._memory.get(session_key)
        if not bucket:
            return []
        ordered = sorted(
            bucket.values(),
            key=lambda item: (item[1], item[2]),
            reverse=True,
        )
        return [
            SessionRoute(
                channel=route.channel,
                chat_id=route.chat_id,
                metadata=deepcopy(route.metadata),
                generation=route.generation,
                route_id=route.route_id,
                interactive=route.interactive,
            )
            for route, _, _ in ordered
        ]

    def primary_route(self, session_key: str) -> SessionRoute | None:
        """Return the primary persisted route for *session_key*, if any."""
        routes = self.list_routes(session_key)
        return routes[0] if routes else None

    def remove_route(self, session_key: str, route_id: str) -> None:
        """Remove a single route binding from *session_key*."""
        self._ensure_loaded()
        bucket = self._memory.get(session_key)
        if bucket is None or route_id not in bucket:
            return
        if self.path is not None and self.path.exists():
            with self._transaction() as db:
                db.execute(
                    "DELETE FROM session_routes WHERE session_key = ? AND route_id = ?",
                    (session_key, route_id),
                )
        bucket.pop(route_id, None)
        if not bucket:
            self._memory.pop(session_key, None)

    def clear_session(self, session_key: str) -> None:
        """Forget every persisted route for *session_key*."""
        self._ensure_loaded()
        if session_key not in self._memory:
            return
        if self.path is not None and self.path.exists():
            with self._transaction() as db:
                db.execute(
                    "DELETE FROM session_routes WHERE session_key = ?",
                    (session_key,),
                )
        self._memory.pop(session_key, None)
