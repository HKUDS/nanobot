import asyncio
from collections import defaultdict
from datetime import datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.agent.autocompact import AutoCompact, _CachedSummary
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults
from nanobot.events import NO_EVENTS, ContextCompactionEvent, EventSink
from nanobot.session.manager import Session, SessionManager


def _mock_sessions():
    sessions = MagicMock(spec=SessionManager)
    sessions.state.get = AsyncMock(side_effect=lambda key: sessions.get_or_create(key))
    sessions.state.get_header = AsyncMock(side_effect=lambda key: sessions.get_or_create(key))
    sessions.state.read_header = AsyncMock(side_effect=lambda key: sessions.get_or_create(key))
    sessions.state.list_session_activity = AsyncMock(return_value=[])
    sessions.state.has_unarchived_messages = AsyncMock(return_value=True)
    return sessions


def _runtime(_session: Session | None = None):
    return MagicMock(name="runtime")


async def _resolve_runtime(session: Session):
    return _runtime(session)


def _make_session(
    key: str = "cli:test",
    messages: list | None = None,
    last_archived: int = 0,
    updated_at: datetime | None = None,
    metadata: dict | None = None,
) -> Session:
    """Create a Session with sensible defaults for testing."""
    session = Session(
        key=key,
        messages=messages or [],
        metadata=metadata or {},
    )
    session.last_archived = last_archived
    if updated_at is not None:
        session.updated_at = updated_at
    return session


def _make_autocompact(
    ttl: int = 15,
    sessions: SessionManager | None = None,
) -> AutoCompact:
    """Create an AutoCompact with mock dependencies."""
    if sessions is None:
        sessions = _mock_sessions()
        sessions.get_or_create.return_value = Session(key="cli:test")
    if isinstance(sessions, MagicMock):
        sessions.state.get = AsyncMock(side_effect=lambda key: sessions.get_or_create(key))
    consolidator = MagicMock()
    consolidator.compact_idle_session = AsyncMock(return_value="Summary.")
    return AutoCompact(
        sessions=sessions,
        consolidator=consolidator,
        settings_store=SettingsStore.from_defaults(AgentDefaults(session_ttl_minutes=ttl)),
        session_lock=defaultdict(asyncio.Lock).__getitem__,
    )


def _add_turns(session: Session, turns: int, *, prefix: str = "msg") -> None:
    """Append simple user/assistant turns to a session."""
    for i in range(turns):
        session.add_message("user", f"{prefix} user {i}")
        session.add_message("assistant", f"{prefix} assistant {i}")


class TestIsExpired:

    def test_disabled_missing_and_unparseable_timestamps_return_false(self):
        """TTL=0, None, empty, and malformed persisted timestamps must return False without raising."""
        old = datetime.now() - timedelta(days=365)
        assert _make_autocompact(ttl=0)._is_expired(old) is False

        ac = _make_autocompact(ttl=15)
        for ts in (None, "", "not-a-timestamp"):
            assert ac._is_expired(ts) is False, f"timestamp={ts!r}"

    def test_boundary_iso_and_timezone_aware_timestamps(self):
        ac = _make_autocompact(ttl=15)
        now = datetime(2026, 1, 1, 12, 0, 0)

        # Exact boundary vs 1 second under boundary.
        assert ac._is_expired(now - timedelta(minutes=15), now=now) is True
        assert ac._is_expired(now - timedelta(minutes=14, seconds=59), now=now) is False

        # Naive ISO string.
        assert ac._is_expired((now - timedelta(minutes=20)).isoformat(), now=now) is True

        # Timezone-aware ISO strings compared by instant.
        recent = (now - timedelta(minutes=10)).astimezone().isoformat()
        expired = (now - timedelta(minutes=20)).astimezone().isoformat()
        assert ac._is_expired(recent, now=now) is False
        assert ac._is_expired(expired, now=now) is True


class TestCheckExpired:

    async def test_skips_disabled_empty_ineligible_and_archived_sessions(self):
        old_dt = datetime.now() - timedelta(minutes=20)
        old_ts = old_dt.isoformat()

        # TTL=0 disables idle compaction completely.
        sessions_zero = _mock_sessions()
        sessions_zero.state.list_session_activity.return_value = [
            ("cli:idle", datetime.now() - timedelta(days=365)),
        ]
        sessions_zero.get_or_create.return_value = _make_session(
            key="cli:idle", messages=[{"role": "user", "content": "pending"}],
        )
        ac_zero = _make_autocompact(ttl=0, sessions=sessions_zero)
        schedule_zero = MagicMock(side_effect=lambda pending: pending.close())
        await ac_zero.check_expired(schedule_zero, _resolve_runtime)
        assert schedule_zero.call_count == 0

        # Empty activity list.
        ac_empty = _make_autocompact(ttl=15, sessions=_mock_sessions())
        sched_empty = MagicMock()
        await ac_empty.check_expired(sched_empty, _resolve_runtime)
        sched_empty.assert_not_called()

        # Active session key is skipped.
        sm_busy = _mock_sessions()
        sm_busy.state.list_session_activity.return_value = [("cli:busy", old_ts)]
        ac_busy = _make_autocompact(ttl=15, sessions=sm_busy)
        sched_busy = MagicMock()
        await ac_busy.check_expired(sched_busy, _resolve_runtime, active_session_keys={"cli:busy"})
        sched_busy.assert_not_called()

        # Session already in _archiving is skipped.
        sm_dup = _mock_sessions()
        sm_dup.state.list_session_activity.return_value = [("cli:dup", old_ts)]
        ac_dup = _make_autocompact(ttl=15, sessions=sm_dup)
        ac_dup._archiving.add("cli:dup")
        sched_dup = MagicMock()
        await ac_dup.check_expired(sched_dup, _resolve_runtime)
        sched_dup.assert_not_called()

        # Dream sessions are skipped.
        sm_dream = _mock_sessions()
        sm_dream.state.list_session_activity.return_value = [("dream:20260602-155256", old_ts)]
        ac_dream = _make_autocompact(ttl=15, sessions=sm_dream)
        sched_dream = MagicMock()
        await ac_dream.check_expired(sched_dream, _resolve_runtime)
        sched_dream.assert_not_called()
        assert "dream:20260602-155256" not in ac_dream._archiving

        # Fully archived session is skipped without loading full session state.
        sm_done = _mock_sessions()
        last_active = datetime(2026, 1, 1, 10, 0, 0)
        done_session = _make_session("cli:done", updated_at=last_active)
        _add_turns(done_session, 2)
        done_session.last_archived = len(done_session.messages)
        sm_done.state.list_session_activity.return_value = [("cli:done", last_active.isoformat())]
        sm_done.get_or_create.return_value = done_session
        sm_done.state.has_unarchived_messages.return_value = False
        ac_done = _make_autocompact(ttl=15, sessions=sm_done)
        sched_done = MagicMock()
        await ac_done.check_expired(sched_done, _resolve_runtime)
        sched_done.assert_not_called()
        sm_done.state.get.assert_not_awaited()

    async def test_schedules_expired_unarchived_and_skips_corrupt_timestamps(self):
        # Standard expired session schedules background compaction.
        old_dt = datetime.now() - timedelta(minutes=20)
        sm_old = _mock_sessions()
        old_session = _make_session("cli:old", updated_at=old_dt)
        _add_turns(old_session, 5)
        sm_old.state.list_session_activity.return_value = [("cli:old", old_dt.isoformat())]
        sm_old.get_or_create.return_value = old_session
        ac_old = _make_autocompact(ttl=15, sessions=sm_old)
        scheduled_old = []
        await ac_old.check_expired(lambda coro: (scheduled_old.append(coro), coro.close()), _resolve_runtime)
        assert len(scheduled_old) == 1
        assert "cli:old" in ac_old._archiving

        # Short unarchived session still schedules.
        sm_short = _mock_sessions()
        last_active = datetime(2026, 1, 1, 10, 0, 0)
        short_session = _make_session("cli:short", updated_at=last_active)
        _add_turns(short_session, 2)
        sm_short.state.list_session_activity.return_value = [("cli:short", last_active.isoformat())]
        sm_short.get_or_create.return_value = short_session
        ac_short = _make_autocompact(ttl=15, sessions=sm_short)
        scheduled_short = []
        await ac_short.check_expired(lambda coro: (scheduled_short.append(coro), coro.close()), _resolve_runtime)
        assert len(scheduled_short) == 1
        assert ac_short._archiving == {"cli:short"}

        # Malformed updated_at is skipped without hiding later sessions.
        sm_corrupt = _mock_sessions()
        sm_corrupt.state.list_session_activity.return_value = [
            ("cli:corrupt", "not-a-timestamp"),
            ("cli:old", old_dt.isoformat()),
        ]
        sm_corrupt.get_or_create.return_value = old_session
        ac_corrupt = _make_autocompact(ttl=15, sessions=sm_corrupt)
        scheduled_corrupt = []
        await ac_corrupt.check_expired(lambda coro: (scheduled_corrupt.append(coro), coro.close()), _resolve_runtime)
        assert len(scheduled_corrupt) == 1
        assert ac_corrupt._archiving == {"cli:old"}

    @pytest.mark.asyncio
    async def test_runtime_is_captured_before_background_starts(self):
        ac = _make_autocompact(ttl=15)
        old_dt = datetime.now() - timedelta(minutes=20)
        session = _make_session("cli:old", updated_at=old_dt)
        _add_turns(session, 5)
        session.updated_at = old_dt
        ac.sessions.state.list_session_activity.return_value = [("cli:old", old_dt.isoformat())]
        ac.sessions.get_or_create.return_value = session
        admitted = _runtime()
        replacement = _runtime()
        resolve_runtime = AsyncMock(return_value=admitted)
        scheduled = []

        await ac.check_expired(scheduled.append, resolve_runtime)
        resolve_runtime.return_value = replacement
        await scheduled[0]

        resolve_runtime.assert_called_once_with(session)
        ac.consolidator.compact_idle_session.assert_awaited_once_with(
            "cli:old",
            runtime=admitted,
            events=NO_EVENTS,
            reason="idle",
        )

    async def test_runtime_resolution_error_isolation_and_propagation(self):
        old_dt = datetime.now() - timedelta(minutes=20)

        # Invalid preset errors (KeyError, ValueError) are isolated to the failing session.
        for resolution_error in (KeyError, ValueError):
            ac = _make_autocompact(ttl=15)
            sessions = {
                key: _make_session(key, updated_at=old_dt)
                for key in ("cli:removed", "cli:healthy")
            }
            for session in sessions.values():
                _add_turns(session, 5)
            ac.sessions.state.list_session_activity.return_value = [
                (key, old_dt.isoformat()) for key in sessions
            ]
            ac.sessions.get_or_create.side_effect = sessions.__getitem__
            healthy_runtime = _runtime()

            async def resolve_runtime(session: Session, err=resolution_error, rt=healthy_runtime):
                if session.key == "cli:removed":
                    raise err("model preset cannot be resolved")
                return rt

            scheduled = []
            await ac.check_expired(lambda coro: (scheduled.append(coro), coro.close()), resolve_runtime)
            assert len(scheduled) == 1, resolution_error
            assert ac._archiving == {"cli:healthy"}, resolution_error

        # Unexpected resolver errors propagate.
        ac_fail = _make_autocompact(ttl=15)
        session = _make_session("cli:old", updated_at=old_dt)
        _add_turns(session, 5)
        ac_fail.sessions.state.list_session_activity.return_value = [(session.key, old_dt.isoformat())]
        ac_fail.sessions.get_or_create.return_value = session

        async def fail(_session: Session):
            raise RuntimeError("unexpected resolver failure")

        with pytest.raises(RuntimeError, match="unexpected resolver failure"):
            await ac_fail.check_expired(MagicMock(), fail)


class TestArchiveDelegates:

    @pytest.mark.asyncio
    async def test_archive_events_and_summary_population(self):
        # Forwards timeout compaction events bound to session key.
        sessions_ev = _mock_sessions()
        sessions_ev.get_or_create.return_value = _make_session(
            updated_at=datetime.now() - timedelta(minutes=20),
        )
        consolidator = MagicMock()
        observed: list[tuple[str, ContextCompactionEvent]] = []

        def bind(key: str):
            async def publish(event: ContextCompactionEvent) -> None:
                observed.append((key, event))
            return EventSink(publish)

        async def compact(key: str, **kwargs):
            event = ContextCompactionEvent(compaction_id="compact-1", phase="started")
            await kwargs["events"].emit(event)
            return "Summary."

        consolidator.compact_idle_session = AsyncMock(side_effect=compact)
        ac_ev = AutoCompact(
            sessions=sessions_ev,
            consolidator=consolidator,
            settings_store=SettingsStore.from_defaults(AgentDefaults(session_ttl_minutes=15)),
            bind_events=bind,
            session_lock=defaultdict(asyncio.Lock).__getitem__,
        )
        await ac_ev._archive("cli:test", runtime=_runtime())
        assert len(observed) == 1
        assert observed[0][0] == "cli:test"
        assert observed[0][1].phase == "started"

        # Non-empty compaction populates _summaries from metadata.
        sm_ok = _mock_sessions()
        sm_ok.get_or_create.return_value = _make_session(
            updated_at=datetime.now() - timedelta(minutes=20),
            metadata={"_last_summary": {"text": "Hello.", "last_active": "2026-05-13T10:00:00"}},
        )
        ac_ok = _make_autocompact(sessions=sm_ok)
        ac_ok.consolidator.compact_idle_session = AsyncMock(return_value="Hello.")
        await ac_ok._archive("cli:test", runtime=_runtime())
        entry = ac_ok._summaries.get("cli:test")
        assert entry is not None
        assert entry.summary["text"] == "Hello."

        # Empty compaction return does not populate _summaries even if prior metadata exists.
        sm_empty = _mock_sessions()
        sm_empty.get_or_create.return_value = _make_session(
            updated_at=datetime.now() - timedelta(minutes=20),
            metadata={"_last_summary": {"text": "Previous checkpoint.", "last_active": "2026-05-13T10:00:00"}},
        )
        ac_empty = _make_autocompact(sessions=sm_empty)
        ac_empty.consolidator.compact_idle_session = AsyncMock(return_value="")
        await ac_empty._archive("cli:test", runtime=_runtime())
        ac_empty.consolidator.compact_idle_session.assert_awaited_once()
        assert "cli:test" not in ac_empty._summaries

    @pytest.mark.asyncio
    async def test_archive_ignores_dream_and_cleans_up_on_exception(self):
        # Dream sessions are ignored and cleared from _archiving.
        ac_dream = _make_autocompact()
        ac_dream.consolidator.compact_idle_session = AsyncMock(return_value="Summary.")
        ac_dream._archiving.add("dream:20260602-155256")
        await ac_dream._archive("dream:20260602-155256", runtime=_runtime())
        ac_dream.consolidator.compact_idle_session.assert_not_awaited()
        assert "dream:20260602-155256" not in ac_dream._archiving

        # Exception during compaction still removes session key from _archiving.
        sm_err = _mock_sessions()
        sm_err.get_or_create.return_value = _make_session(
            updated_at=datetime.now() - timedelta(minutes=20),
        )
        ac_err = _make_autocompact(sessions=sm_err)
        ac_err.consolidator.compact_idle_session = AsyncMock(side_effect=RuntimeError("fail"))
        ac_err._archiving.add("cli:test")
        await ac_err._archive("cli:test", runtime=_runtime())
        ac_err.consolidator.compact_idle_session.assert_awaited_once()
        assert "cli:test" not in ac_err._archiving


class TestPrepareSession:

    async def test_hot_path_summary_priority_and_one_shot_consumption(self):
        # Hot path returns exact summary and consumes it one-shot.
        ac = _make_autocompact()
        session = _make_session()
        last_active = datetime(2026, 5, 13, 14, 0, 0)
        ac._summaries["cli:test"] = _CachedSummary(
            generation=session.generation,
            last_archived=session.last_archived,
            summary={
                "text": "Hot summary.",
                "last_active": last_active.isoformat(),
            },
        )
        result_session, summary1 = await ac.prepare_session(session, "cli:test")
        assert result_session is session
        assert summary1 == {
            "text": "Hot summary.",
            "last_active": last_active.isoformat(),
        }
        _, summary2 = await ac.prepare_session(session, "cli:test")
        assert summary2 is None

        # Hot path takes priority over persisted _last_summary metadata.
        ac_prio = _make_autocompact()
        session_prio = _make_session(metadata={
            "_last_summary": {
                "text": "Cold summary.",
                "last_active": datetime(2026, 1, 1).isoformat(),
            },
        })
        ac_prio._summaries["cli:test"] = _CachedSummary(
            generation=session_prio.generation,
            last_archived=session_prio.last_archived,
            summary={
                "text": "Hot summary.",
                "last_active": last_active.isoformat(),
            },
        )
        _, summary = await ac_prio.prepare_session(session_prio, "cli:test")
        assert summary is not None
        assert summary["text"] == "Hot summary."

    async def test_cold_path_metadata_parsing_and_fallbacks(self):
        # Valid cold-path metadata.
        ac = _make_autocompact()
        last_active = datetime(2026, 5, 13, 14, 0, 0)
        session = _make_session(metadata={
            "_last_summary": {
                "text": "Cold summary.",
                "last_active": last_active.isoformat(),
            },
        })
        result_session, summary = await ac.prepare_session(session, "cli:test")
        assert result_session is session
        assert summary is not None
        assert summary["text"] == "Cold summary."

        # Malformed or missing last_active degrades gracefully to session.updated_at.
        fallback = datetime(2026, 1, 2, 3, 4, 5)
        for label, payload in [
            ("malformed_last_active", {"text": "Cold summary.", "last_active": "not-a-date"}),
            ("missing_last_active", {"text": "Cold summary."}),
        ]:
            ac_fb = _make_autocompact(ttl=0)
            s_fb = _make_session(metadata={"_last_summary": payload}, updated_at=fallback)
            res_s, res_sum = await ac_fb.prepare_session(s_fb, "cli:test")
            assert res_s is s_fb, label
            assert res_sum == {"text": "Cold summary.", "last_active": fallback.isoformat()}, label

        # Missing text, non-dict _last_summary, or absent metadata all return None.
        for label, metadata in [
            ("missing_text", {"_last_summary": {"last_active": datetime(2026, 1, 1).isoformat()}}),
            ("non_dict", {"_last_summary": "not a dict"}),
            ("empty", {}),
        ]:
            ac_none = _make_autocompact()
            s_none = _make_session(metadata=metadata)
            res_s, res_sum = await ac_none.prepare_session(s_none, "cli:test")
            assert res_s is s_none, label
            assert res_sum is None, label

    async def test_idle_metadata_preservation_and_dream_session_bypass(self):
        # Idle session preserves turn metadata whether or not it is currently archiving.
        for archiving in (False, True):
            ac = _make_autocompact(ttl=15)
            session = _make_session(
                updated_at=datetime.now() - timedelta(minutes=20),
                metadata={"title": "Project notes"},
            )
            if archiving:
                ac._archiving.add(session.key)
            prepared, _ = await ac.prepare_session(session, session.key)
            assert prepared.metadata["title"] == "Project notes", f"archiving={archiving}"

        # Dream session skips reload and clears archiving/summary state.
        sm = _mock_sessions()
        ac_dream = _make_autocompact(ttl=15, sessions=sm)
        key = "dream:20260602-155256"
        ac_dream._archiving.add(key)
        ac_dream._summaries[key] = _CachedSummary(
            generation="dream-gen",
            last_archived=0,
            summary={
                "text": "Hot summary.",
                "last_active": "2026-06-02T15:52:56",
            },
        )
        dream_session = _make_session(
            key=key,
            updated_at=datetime.now() - timedelta(minutes=20),
            metadata={
                "_last_summary": {
                    "text": "Cold summary.",
                    "last_active": "2026-06-02T15:52:56",
                },
            },
        )
        result_session, summary = await ac_dream.prepare_session(dream_session, key)
        sm.get_or_create.assert_not_called()
        assert result_session is dream_session
        assert summary is None
        assert key not in ac_dream._archiving
        assert key not in ac_dream._summaries
