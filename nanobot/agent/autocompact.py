from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Collection
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any, Callable, Coroutine

from loguru import logger

from nanobot.events import NO_EVENTS, EventSink
from nanobot.session.keys import is_dream_session
from nanobot.session.manager import Session, SessionManager
from nanobot.session.recovery import PENDING_USER_TURN_KEY, RUNTIME_CHECKPOINT_KEY
from nanobot.session.summary import (
    SessionSummary,
    session_summary_from_metadata,
)

if TYPE_CHECKING:
    from nanobot.agent.memory import Consolidator
    from nanobot.config.live_settings import SettingsStore
    from nanobot.utils.llm_runtime import LLMRuntime

SessionEventFactory = Callable[[str], EventSink]


@dataclass(frozen=True, slots=True)
class _CachedSummary:
    generation: str
    last_archived: int
    summary: SessionSummary


class AutoCompact:
    def __init__(
        self,
        sessions: SessionManager,
        consolidator: Consolidator,
        settings_store: SettingsStore,
        bind_events: SessionEventFactory | None = None,
        *,
        session_lock: Callable[[str], asyncio.Lock],
    ):
        self.sessions = sessions
        self.consolidator = consolidator
        self._settings_store = settings_store
        self._archiving: set[str] = set()
        self._summaries: dict[str, _CachedSummary] = {}
        self._bind_events = bind_events
        self._session_lock = session_lock

    @property
    def enabled(self) -> bool:
        return self._settings_store.current.session_ttl_minutes > 0

    def _is_expired(self, ts: datetime | str | None,
                    now: datetime | None = None) -> bool:
        ttl = self._settings_store.current.session_ttl_minutes
        if ttl <= 0 or not ts:
            return False
        try:
            if isinstance(ts, str):
                ts = datetime.fromisoformat(ts)
            current = now or datetime.now()
            if getattr(ts, "tzinfo", None) is not None or current.tzinfo is not None:
                idle_seconds = current.timestamp() - ts.timestamp()
            else:
                idle_seconds = (current - ts).total_seconds()
        except (OSError, OverflowError, TypeError, ValueError):
            # An unusable persisted timestamp must not stop the idle scan.
            return False
        return idle_seconds >= ttl * 60

    async def check_expired(
        self,
        schedule_background: Callable[[Coroutine[Any, Any, None]], None],
        resolve_runtime: Callable[[Session], Awaitable[LLMRuntime]],
        active_session_keys: Collection[str] = (),
    ) -> None:
        """Schedule idle archival without blocking the event loop."""
        if not self.enabled:
            return
        now = datetime.now()
        active_keys = set(active_session_keys)
        for key, updated_at in await self.sessions.state.list_session_activity():
            if (
                not key
                or is_dream_session(key)
                or key.startswith("subagent:")
                or key in self._archiving
            ):
                continue
            if key in active_keys or not self._is_expired(updated_at, now):
                continue
            if not await self.sessions.state.has_unarchived_messages(key):
                continue
            session = await self.sessions.state.read_header(key)
            if session is None or not session.policy.persist:
                continue
            try:
                runtime = await resolve_runtime(session)
            except (KeyError, ValueError):
                continue
            self._archiving.add(key)
            schedule_background(self._archive(key, runtime=runtime))

    async def _archive(self, key: str, *, runtime: LLMRuntime) -> None:
        if is_dream_session(key):
            self._archiving.discard(key)
            return
        try:
            async with self._session_lock(key):
                # A turn may have refreshed activity while this archive waited.
                session = await self.sessions.state.read_header(key)
                if (
                    session is None
                    or not session.policy.persist
                    or not self._is_expired(session.updated_at)
                    or session.metadata.get(PENDING_USER_TURN_KEY)
                    or RUNTIME_CHECKPOINT_KEY in session.metadata
                ):
                    return
                # Idle compaction and turns share one transcript boundary.
                summary = await self.consolidator.compact_idle_session(
                    key,
                    runtime=runtime,
                    events=self._bind_events(key) if self._bind_events else NO_EVENTS,
                    reason="idle",
                )
                if summary:
                    session = await self.sessions.state.read_header(key)
                    if session is None or not session.policy.persist:
                        return
                    stored = session_summary_from_metadata(
                        session.metadata,
                        fallback_last_active=session.updated_at,
                    )
                    if stored is not None:
                        self._summaries[key] = _CachedSummary(
                            generation=session.generation,
                            last_archived=session.last_archived,
                            summary=stored,
                        )
        except Exception:
            logger.exception("Auto-compact: failed for {}", key)
        finally:
            self._archiving.discard(key)

    def discard_summary(self, key: str) -> None:
        """A replaced history must reload its retained summary from the owner."""
        self._summaries.pop(key, None)

    async def prepare_session(
        self,
        session: Session,
        key: str,
    ) -> tuple[Session, SessionSummary | None]:
        """Resolve a summary while preserving the turn's owner-issued draft."""
        if is_dream_session(key):
            self._archiving.discard(key)
            self._summaries.pop(key, None)
            return session, None
        entry = self._summaries.pop(key, None)
        if (
            entry is not None
            and entry.generation == session.generation
            and entry.last_archived == session.last_archived
        ):
            return session, entry.summary
        # Persisted metadata may outlive schema changes; a malformed summary must
        # not abort turn preparation.
        return session, session_summary_from_metadata(
            session.metadata,
            fallback_last_active=session.updated_at,
        )
