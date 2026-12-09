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
        self._memory: dict[str, dict[str, tuple[SessionRoute, bool, float]]] = {}

    @contextmanager
    def _connect(self) -> Generator[sqlite3.Connection, None, None]:
        assert self.path is not None
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(fd)
        db = sqlite3.connect(self.path)
        db.execute("PRAGMA secure_delete=ON")
        db.row_factory = sqlite3.Row
        try:
            with db:
                if not self._initialized:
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
                yield db
            self._initialized = True
        finally:
            db.close()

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
        stored = self.sanitize_route(route)
        now = time.time()
        if self.path is None:
            bucket = self._memory.setdefault(session_key, {})
            if primary:
                for existing_id, (existing_route, was_primary, ts) in list(bucket.items()):
                    if was_primary and existing_id != stored.route_id:
                        bucket[existing_id] = (existing_route, False, ts)
            bucket[stored.route_id] = (stored, primary, now)
            return stored

        metadata_json = json.dumps(stored.metadata, ensure_ascii=False)
        with self._connect() as db:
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
        return stored

    def list_routes(self, session_key: str) -> list[SessionRoute]:
        """Return all persisted routes for *session_key*, primary first."""
        if self.path is None:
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

        if not self.path.exists():
            return []
        with self._connect() as db:
            rows = db.execute(
                """SELECT route_id, channel, chat_id, metadata, generation, interactive
                FROM session_routes
                WHERE session_key = ?
                ORDER BY is_primary DESC, updated DESC""",
                (session_key,),
            ).fetchall()
        routes: list[SessionRoute] = []
        for row in rows:
            raw_meta = json.loads(row["metadata"])
            metadata = cast(dict[str, Any], raw_meta) if isinstance(raw_meta, dict) else {}
            routes.append(
                SessionRoute(
                    channel=row["channel"],
                    chat_id=row["chat_id"],
                    metadata=metadata,
                    generation=row["generation"],
                    route_id=row["route_id"],
                    interactive=bool(row["interactive"]),
                )
            )
        return routes

    def primary_route(self, session_key: str) -> SessionRoute | None:
        """Return the primary persisted route for *session_key*, if any."""
        routes = self.list_routes(session_key)
        return routes[0] if routes else None

    def remove_route(self, session_key: str, route_id: str) -> None:
        """Remove a single route binding from *session_key*."""
        if self.path is None:
            bucket = self._memory.get(session_key)
            if bucket is not None:
                bucket.pop(route_id, None)
                if not bucket:
                    self._memory.pop(session_key, None)
            return
        if not self.path.exists():
            return
        with self._connect() as db:
            db.execute(
                "DELETE FROM session_routes WHERE session_key = ? AND route_id = ?",
                (session_key, route_id),
            )

    def clear_session(self, session_key: str) -> None:
        """Forget every persisted route for *session_key*."""
        if self.path is None:
            self._memory.pop(session_key, None)
            return
        if not self.path.exists():
            return
        with self._connect() as db:
            db.execute(
                "DELETE FROM session_routes WHERE session_key = ?",
                (session_key,),
            )
