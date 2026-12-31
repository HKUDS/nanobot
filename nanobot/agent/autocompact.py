from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Collection
from datetime import datetime
from time import monotonic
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

_INITIAL_RETRY_SECONDS = 5 * 60
_MAX_RETRY_SECONDS = 60 * 60


def _retry_target(session: Session, runtime: LLMRuntime) -> tuple[object, ...]:
    return session.updated_at, runtime.model, runtime.model_preset, runtime.snapshot_signature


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
        self._retries: dict[str, tuple[tuple[object, ...], int, float]] = {}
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
            return False
        return idle_seconds >= ttl * 60

    async def check_expired(
        self,
        schedule_background: Callable[[Coroutine[Any, Any, None]], None],
        resolve_runtime: Callable[[Session], Awaitable[LLMRuntime]],
        active_session_keys: Collection[str] = (),
    ) -> None:
        if not self.enabled:
            return
        now = datetime.now()
        active_keys = set(active_session_keys)
        stale = set(self._retries)
        for key, updated_at in await self.sessions.state.list_session_activity():
            stale.discard(key)
            if (
                not key
                or is_dream_session(key)
                or key in self._archiving
            ):
                continue
            if key in active_keys or not self._is_expired(updated_at, now):
                continue
            if not await self.sessions.state.has_unarchived_messages(key):
                self._retries.pop(key, None)
                continue
            session = await self.sessions.state.get_header(key)
            types = getattr(self.sessions, "types", None)
            if types is not None and not types.public_history(session.metadata):
                continue
            try:
                runtime = await resolve_runtime(session)
            except (KeyError, ValueError):
                continue
            target, _, retry_at = self._retries.get(key, (None, 0, 0.0))
            if target == _retry_target(session, runtime) and monotonic() < retry_at:
                continue
            self._archiving.add(key)
            schedule_background(self._archive(key, runtime=runtime))
        for key in stale:
            self._retries.pop(key, None)

    async def _archive(self, key: str, *, runtime: LLMRuntime) -> None:
        target = None
        try:
            async with self._session_lock(key):
                session = await self.sessions.state.get_header(key)
                if (
                    not self._is_expired(session.updated_at)
                    or session.metadata.get(PENDING_USER_TURN_KEY)
                    or RUNTIME_CHECKPOINT_KEY in session.metadata
                    or not await self.sessions.state.has_unarchived_messages(key)
                ):
                    return
                target = _retry_target(session, runtime)
                summary = await self.consolidator.compact_idle_session(
                    key,
                    runtime=runtime,
                    events=self._bind_events(key) if self._bind_events else NO_EVENTS,
                    reason="idle",
                )
                if summary is not None:
                    self._retries.pop(key, None)
                    return
        except Exception:
            logger.exception("Auto-compact: failed for {}", key)
        finally:
            self._archiving.discard(key)

        if target is not None:
            previous, delay, _ = self._retries.get(key, (None, 0, 0.0))
            delay = min(delay * 2, _MAX_RETRY_SECONDS) if previous == target else _INITIAL_RETRY_SECONDS
            self._retries[key] = target, delay, monotonic() + delay

    async def prepare_session(
        self,
        session: Session,
        key: str,
    ) -> SessionSummary | None:
        if is_dream_session(key):
            return None
        return session_summary_from_metadata(
            session.metadata,
            fallback_last_active=session.updated_at,
        )
