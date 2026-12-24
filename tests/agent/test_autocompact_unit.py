import asyncio
from collections import defaultdict
from datetime import datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from nanobot.agent.autocompact import AutoCompact
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults
from nanobot.events import NO_EVENTS, ContextCompactionEvent, EventSink
from nanobot.nanobot import Nanobot
from nanobot.providers.base import LLMProvider, LLMResponse
from nanobot.session.manager import Session, SessionManager


def _mock_sessions():
    sessions = MagicMock(spec=SessionManager)
    sessions.state.get = AsyncMock(side_effect=lambda key: sessions.get_or_create(key))
    sessions.state.get_header = AsyncMock(side_effect=lambda key: sessions.get_or_create(key))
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
    for i in range(turns):
        session.add_message("user", f"{prefix} user {i}")
        session.add_message("assistant", f"{prefix} assistant {i}")


class TestIsExpired:

    def test_disabled_missing_and_unparseable_timestamps_return_false(self):
        old = datetime.now() - timedelta(days=365)
        assert _make_autocompact(ttl=0)._is_expired(old) is False

        ac = _make_autocompact(ttl=15)
        for ts in (None, "", "not-a-timestamp"):
            assert ac._is_expired(ts) is False, f"timestamp={ts!r}"

    def test_boundary_iso_and_timezone_aware_timestamps(self):
        ac = _make_autocompact(ttl=15)
        now = datetime(2026, 1, 1, 12, 0, 0)

        assert ac._is_expired(now - timedelta(minutes=15), now=now) is True
        assert ac._is_expired(now - timedelta(minutes=14, seconds=59), now=now) is False

        assert ac._is_expired((now - timedelta(minutes=20)).isoformat(), now=now) is True

        recent = (now - timedelta(minutes=10)).astimezone().isoformat()
        expired = (now - timedelta(minutes=20)).astimezone().isoformat()
        assert ac._is_expired(recent, now=now) is False
        assert ac._is_expired(expired, now=now) is True


class TestCheckExpired:

    async def test_skips_disabled_empty_ineligible_and_archived_sessions(self):
        old_dt = datetime.now() - timedelta(minutes=20)
        old_ts = old_dt.isoformat()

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

        ac_empty = _make_autocompact(ttl=15, sessions=_mock_sessions())
        sched_empty = MagicMock()
        await ac_empty.check_expired(sched_empty, _resolve_runtime)
        sched_empty.assert_not_called()

        sm_busy = _mock_sessions()
        sm_busy.state.list_session_activity.return_value = [("cli:busy", old_ts)]
        ac_busy = _make_autocompact(ttl=15, sessions=sm_busy)
        sched_busy = MagicMock()
        await ac_busy.check_expired(sched_busy, _resolve_runtime, active_session_keys={"cli:busy"})
        sched_busy.assert_not_called()

        sm_dup = _mock_sessions()
        sm_dup.state.list_session_activity.return_value = [("cli:dup", old_ts)]
        ac_dup = _make_autocompact(ttl=15, sessions=sm_dup)
        ac_dup._archiving.add("cli:dup")
        sched_dup = MagicMock()
        await ac_dup.check_expired(sched_dup, _resolve_runtime)
        sched_dup.assert_not_called()

        sm_dream = _mock_sessions()
        sm_dream.state.list_session_activity.return_value = [("dream:20260602-155256", old_ts)]
        ac_dream = _make_autocompact(ttl=15, sessions=sm_dream)
        sched_dream = MagicMock()
        await ac_dream.check_expired(sched_dream, _resolve_runtime)
        sched_dream.assert_not_called()
        assert "dream:20260602-155256" not in ac_dream._archiving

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

    async def test_queued_archive_rechecks_eligibility(self):
        ac = _make_autocompact()
        session = _make_session(updated_at=datetime.now() - timedelta(minutes=20))
        ac.sessions.get_or_create.return_value = session
        ac.sessions.state.list_session_activity.return_value = [(session.key, session.updated_at)]
        scheduled = []
        await ac.check_expired(scheduled.append, _resolve_runtime)

        async with ac._session_lock(session.key):
            archive = asyncio.create_task(scheduled[0])
            await asyncio.sleep(0)
            ac.sessions.state.has_unarchived_messages.return_value = False
        await archive
        ac.consolidator.compact_idle_session.assert_not_awaited()
        assert session.key not in ac._archiving

    async def test_runtime_resolution_error_isolation_and_propagation(self):
        old_dt = datetime.now() - timedelta(minutes=20)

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
    async def test_archive_events_bound_to_session(self):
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

    @pytest.mark.asyncio
    async def test_archive_cleans_up_on_exception(self):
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

    @pytest.mark.parametrize("result", ["Idle summary.", ""])
    async def test_archive_does_not_override_a_replaced_session(self, result):
        ac = _make_autocompact()
        previous = _make_session(
            updated_at=datetime.now() - timedelta(minutes=20),
            metadata={"_last_summary": {"text": "Idle summary."}},
        )
        ac.sessions.get_or_create.return_value = previous
        ac.consolidator.compact_idle_session.return_value = result
        await ac._archive(previous.key, runtime=_runtime())
        ac.consolidator.compact_idle_session.assert_awaited_once()

        replacement = _make_session(key=previous.key)
        prepared, summary = await ac.prepare_session(replacement, replacement.key)
        assert prepared is replacement
        assert summary is None

    async def test_summary_metadata_parsing_and_fallbacks(self):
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

        sm = _mock_sessions()
        ac_dream = _make_autocompact(ttl=15, sessions=sm)
        key = "dream:20260602-155256"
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


class _ControlledCompactionProvider(LLMProvider):
    def __init__(self):
        super().__init__(provider_name="test")
        self.turn_started = asyncio.Event()
        self.release_turn = asyncio.Event()
        self.summary_started = asyncio.Event()
        self.release_summary = asyncio.Event()
        self.summary_messages = []
        self.turn_messages = []

    def get_default_model(self):
        return "test-model"

    async def chat(self, messages, **kwargs):
        content = messages[-1]["content"]
        if content.startswith("new question"):
            self.turn_messages = messages
            self.turn_started.set()
            await self.release_turn.wait()
            return LLMResponse(content="new reply")
        if content.startswith("other question"):
            return LLMResponse(content="other reply")
        self.summary_messages = messages
        self.summary_started.set()
        await self.release_summary.wait()
        return LLMResponse(content="Shared transcript summary.")


@pytest.fixture
async def compaction_bot(loop_factory):
    provider = _ControlledCompactionProvider()
    bot = Nanobot(loop_factory(provider=provider, session_ttl_minutes=1))
    try:
        yield bot, provider
    finally:
        provider.release_turn.set()
        provider.release_summary.set()
        await bot.aclose()


async def _seed_compaction_history(bot, key):
    await bot.sessions.ingest(key, [
        {"role": "user", "content": "old question"},
        {"role": "assistant", "content": "old reply"},
    ])


async def _schedule_idle_archive(bot):
    scheduled = []
    with patch("nanobot.agent.autocompact.datetime") as clock:
        clock.now.return_value = datetime.now() + timedelta(minutes=30)
        clock.fromisoformat.side_effect = datetime.fromisoformat
        await bot._loop.auto_compact.check_expired(scheduled.append, bot._loop.runtime_for_session)
    assert len(scheduled) == 1
    return scheduled[0]


async def _assert_reply_and_summary(bot, key):
    snapshot = await bot.sessions.export(key)
    assert snapshot is not None
    assert ("assistant", "new reply") in [
        (message["role"], message["content"]) for message in snapshot.messages
    ]
    assert snapshot.metadata["_last_summary"]["text"] == "Shared transcript summary."


@pytest.mark.parametrize("trigger", ["compact_session", "compact_idle_session", "scheduled_idle"])
async def test_compaction_waits_for_active_sdk_turn_and_preserves_reply(
    compaction_bot, loop_factory, trigger,
):
    bot, provider = compaction_bot
    key = "sdk:shared"
    await _seed_compaction_history(bot, key)
    idle_archive = await _schedule_idle_archive(bot) if trigger == "scheduled_idle" else None
    compact_attempted = asyncio.Event()

    async def compact():
        compact_attempted.set()
        if idle_archive is not None:
            return await idle_archive
        if trigger == "compact_session":
            return await bot.runtime.compact_session(key)
        return await bot.runtime.compact_idle_session(key, max_suffix=4)

    turn = asyncio.create_task(bot.run("new question", session_key=key))
    tasks = [turn]
    try:
        await asyncio.wait_for(provider.turn_started.wait(), timeout=5)
        compaction = asyncio.create_task(compact())
        tasks.append(compaction)
        await asyncio.wait_for(compact_attempted.wait(), timeout=5)

        other = await asyncio.wait_for(bot.run("other question", session_key="sdk:other"), timeout=5)
        assert other.content == "other reply"
        summary_started_during_turn = provider.summary_started.is_set()

        provider.release_turn.set()
        result = await asyncio.wait_for(turn, timeout=5)
        assert result.content == "new reply"
        if trigger == "scheduled_idle":
            provider.release_summary.set()
            await asyncio.wait_for(compaction, timeout=5)
            snapshot = await bot.sessions.export(key)
            assert snapshot is not None
            assert ("assistant", "new reply") in [
                (message["role"], message["content"]) for message in snapshot.messages
            ]
            assert "_last_summary" not in snapshot.metadata
            assert provider.summary_messages == []
            assert provider.summary_started.is_set() is False
            assert key not in bot._loop.auto_compact._archiving

            scheduled = []
            with patch("nanobot.agent.autocompact.datetime") as clock:
                clock.now.return_value = datetime.now() + timedelta(minutes=30)
                clock.fromisoformat.side_effect = datetime.fromisoformat
                await bot._loop.auto_compact.check_expired(
                    scheduled.append, bot._loop.runtime_for_session,
                    active_session_keys={"sdk:other"},
                )
                assert len(scheduled) == 1
                compaction = asyncio.create_task(scheduled[0])
                tasks.append(compaction)
                await asyncio.wait_for(provider.summary_started.wait(), timeout=5)
        await asyncio.wait_for(provider.summary_started.wait(), timeout=5)
        provider.release_summary.set()
        compacted = await asyncio.wait_for(compaction, timeout=5)

        await _assert_reply_and_summary(bot, key)
        assert summary_started_during_turn is False
        assert {"role": "assistant", "content": "new reply"} in provider.summary_messages
        if trigger == "compact_session":
            assert compacted.metadata["_last_summary"]["text"] == "Shared transcript summary."
            assert any(message["content"] == "new reply" for message in compacted.messages)
        elif trigger == "compact_idle_session":
            assert compacted == "Shared transcript summary."

        await bot.aclose()
        async with Nanobot(loop_factory(provider=_ControlledCompactionProvider())) as restarted:
            await _assert_reply_and_summary(restarted, key)
    finally:
        provider.release_turn.set()
        provider.release_summary.set()
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=5)
        if idle_archive is not None:
            idle_archive.close()


async def test_sdk_turn_waits_for_running_idle_archive_and_uses_its_summary(compaction_bot):
    bot, provider = compaction_bot
    key = "sdk:shared"
    await _seed_compaction_history(bot, key)
    turn_attempted = asyncio.Event()

    async def run():
        turn_attempted.set()
        return await bot.run("new question", session_key=key)

    tasks = []
    try:
        with patch("nanobot.agent.autocompact.datetime") as clock:
            clock.now.return_value = datetime.now() + timedelta(minutes=30)
            clock.fromisoformat.side_effect = datetime.fromisoformat
            archive = asyncio.create_task(await _schedule_idle_archive(bot))
            tasks.append(archive)
            await asyncio.wait_for(provider.summary_started.wait(), timeout=5)
        turn = asyncio.create_task(run())
        tasks.append(turn)
        await asyncio.wait_for(turn_attempted.wait(), timeout=5)
        other = await asyncio.wait_for(bot.run("other question", session_key="sdk:other"), timeout=5)
        assert other.content == "other reply"
        assert provider.turn_started.is_set() is False

        provider.release_summary.set()
        await asyncio.wait_for(archive, timeout=5)
        await asyncio.wait_for(provider.turn_started.wait(), timeout=5)
        assert "Shared transcript summary." in provider.turn_messages[0]["content"]
        provider.release_turn.set()
        result = await asyncio.wait_for(turn, timeout=5)
        assert result.content == "new reply"
        await _assert_reply_and_summary(bot, key)
    finally:
        provider.release_turn.set()
        provider.release_summary.set()
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=5)
