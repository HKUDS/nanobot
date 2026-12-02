from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Collection, Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any, Callable, Coroutine, Literal, cast

from loguru import logger

from nanobot.agent.memory import ArchiveError
from nanobot.events import NO_EVENTS, EventSink
from nanobot.providers.compaction import provider_compaction_scope
from nanobot.session.keys import is_dream_session
from nanobot.session.manager import Session, SessionManager
from nanobot.session.state import DEFERRED_ARCHIVE_KEY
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
class DeferredArchive:
    end: int
    reason: Literal["idle", "manual"]

    @classmethod
    def from_session(cls, session: Session) -> DeferredArchive | None:
        raw: object = session.metadata.get(DEFERRED_ARCHIVE_KEY)
        if not isinstance(raw, Mapping):
            return None
        data = cast(Mapping[str, object], raw)
        end, reason = data.get("end"), data.get("reason")
        if (
            data.get("generation") != session.generation or data.get("start") != session.last_archived
            or type(end) is not int or end <= session.last_archived or reason not in ("idle", "manual")
        ):
            return None
        return cls(end, reason)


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
        sessions.exclude_generation_metadata(frozenset({DEFERRED_ARCHIVE_KEY}))
        self.consolidator = consolidator
        self._settings_store = settings_store
        self._archiving: set[str] = set()
        self._summaries: dict[str, SessionSummary] = {}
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
            session = await self.sessions.state.get_header(key)
            if DeferredArchive.from_session(session) is not None:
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
                session = await self.sessions.state.get(key)
                if not self._is_expired(session.updated_at) or DeferredArchive.from_session(session):
                    return
                try:
                    summary = await self.consolidator.compact_idle_session(
                        key,
                        runtime=runtime,
                        events=self._bind_events(key) if self._bind_events else NO_EVENTS,
                        reason="idle",
                    )
                except ArchiveError:
                    await self.defer_retry(session, reason="idle")
                    raise
                if summary:
                    session = await self.sessions.state.get(key)
                    stored = session_summary_from_metadata(
                        session.metadata,
                        fallback_last_active=session.updated_at,
                    )
                    if stored is not None:
                        self._summaries[key] = stored
        except Exception:
            logger.exception("Auto-compact: failed for {}", key)
        finally:
            self._archiving.discard(key)

    async def defer_retry(self, session: Session, *, reason: Literal["manual", "idle"] = "manual") -> None:
        """Retry this generation's failed prefix on user input, not on the idle timer."""
        await self.sessions.state.update_metadata(
            session.key,
            {DEFERRED_ARCHIVE_KEY: {
                "generation": session.generation, "start": session.last_archived,
                "end": len(session.messages), "reason": reason,
            }},
            expected_generation=session.generation,
        )

    async def retry(
        self, session: Session, archive: DeferredArchive, *, runtime: LLMRuntime, events: EventSink,
    ) -> Session | None:
        """Archive only the old prefix; return the committed draft including the new input."""
        async with self.consolidator.get_lock(session.key), provider_compaction_scope(events) as phases:
            await phases.start(archive.reason)
            try:
                summary = await self.consolidator.archive_session(session, archive_end=archive.end, runtime=runtime)
            except ArchiveError:
                logger.exception("Deferred compaction failed for {}", session.key)
                return None
            if not summary:
                return None
            updated = await self.sessions.state.commit_summary(session, summary, archive_end=archive.end)
            await phases.finish("succeeded")
            return updated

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
        if entry:
            return session, entry
        # Persisted metadata may outlive schema changes; a malformed summary must
        # not abort turn preparation.
        return session, session_summary_from_metadata(
            session.metadata,
            fallback_last_active=session.updated_at,
        )
