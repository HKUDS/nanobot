import asyncio
import threading
import time
from contextlib import aclosing
from dataclasses import replace
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.context import ContextBuilder
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.context import current_request_context
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.command import CommandContext
from nanobot.command.results import message_text
from nanobot.config.schema import AgentDefaults, Config
from nanobot.events import NO_EVENTS, ContextCompactionEvent
from nanobot.providers.base import LLMResponse
from nanobot.runtime_context import public_history_message
from nanobot.sdk.clients import RuntimeClient
from nanobot.session.keys import HEARTBEAT_SESSION_KEY
from nanobot.session.recovery import PENDING_USER_TURN_KEY, RUNTIME_CHECKPOINT_KEY


def _make_loop(
    tmp_path: Path,
    session_ttl_minutes: int = 15,
) -> AgentLoop:
    tmp_path.mkdir(parents=True, exist_ok=True)
    bus = MessageBus()
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.estimate_prompt_tokens.return_value = (10_000, "test")
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="ok", tool_calls=[]))
    provider.generation.max_tokens = 4096
    loop = make_agent_loop(
        bus=bus,
        provider=provider,
        workspace=tmp_path,
        model="test-model",
        context_window_tokens=128_000,
        session_ttl_minutes=session_ttl_minutes,
    )
    loop.tools.get_definitions = MagicMock(return_value=[])
    return loop


def _add_turns(session, turns: int, *, prefix: str = "msg") -> None:
    for i in range(turns):
        session.add_message("user", f"{prefix} user {i}")
        session.add_message("assistant", f"{prefix} assistant {i}")


def _add_tool_turn(session, prefix: str, idx: int) -> None:
    call_id = f"{prefix}_{idx}"
    session.messages.append({
        "role": "assistant",
        "content": "",
        "tool_calls": [{
            "id": call_id,
            "type": "function",
            "function": {"name": "exec", "arguments": "{}"},
        }],
        "timestamp": datetime.now().isoformat(),
    })
    session.messages.append({
        "role": "tool",
        "tool_call_id": call_id,
        "name": "exec",
        "content": "ok",
        "timestamp": datetime.now().isoformat(),
    })


def _make_fake_compact(
    loop: AgentLoop,
    *,
    summary: str = "Summary.",
    track_archived: list | None = None,
):
    state = {"count": 0}

    async def _fake_compact(
        key: str,
        *,
        runtime,
        trigger: str = "policy",
        events=NO_EVENTS,
        reason=None,
    ) -> str:
        state["count"] += 1
        session = await loop.sessions.state.get(key)
        tail = list(session.messages[session.last_archived:])
        if not tail:
            return ""
        archive_end = session.last_archived + len(tail)
        if track_archived is not None:
            track_archived.extend(tail)
        await loop.sessions.state.commit_summary(session, summary, archive_end=archive_end)
        return summary

    _fake_compact.state = state  # type: ignore[attr-defined]
    return _fake_compact


async def _drain_background_tasks(loop: AgentLoop) -> None:
    tasks = list(loop._background_tasks)
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
    await asyncio.sleep(0)


class TestSessionTTLConfig:
    def test_ttl_and_scan_interval_config_defaults_and_aliases(self):
        defaults = AgentDefaults()
        assert defaults.session_ttl_minutes == 15
        assert defaults.idle_compact_check_interval_seconds == 60
        assert AgentDefaults(session_ttl_minutes=0).session_ttl_minutes == 0

        assert AgentDefaults.model_validate({"idleCompactAfterMinutes": 30}).session_ttl_minutes == 30
        assert AgentDefaults.model_validate({"sessionTtlMinutes": 30}).session_ttl_minutes == 30

        dumped = AgentDefaults(session_ttl_minutes=30).model_dump(mode="json", by_alias=True)
        assert dumped["idleCompactAfterMinutes"] == 30
        assert "sessionTtlMinutes" not in dumped

        interval = AgentDefaults.model_validate({"idleCompactCheckIntervalSeconds": 10})
        assert interval.idle_compact_check_interval_seconds == 10
        assert interval.model_dump(mode="json", by_alias=True)["idleCompactCheckIntervalSeconds"] == 10


class TestIdleScanThrottling:
    async def test_idle_scan_throttling_live_ttl_and_foreground_concurrency(self, tmp_path, monkeypatch):
        loop_live = _make_loop(tmp_path / "live_ttl", session_ttl_minutes=0)
        try:
            saved = Config()
            paths = frozenset({"agents.defaults.session_ttl_minutes"})
            activity = AsyncMock(return_value=[])
            loop_live.sessions.state.list_session_activity = activity
            for ttl, expected_scans in [(0, 0), (5, 1), (0, 1), (1, 2)]:
                saved.agents.defaults.session_ttl_minutes = ttl
                assert loop_live.settings_store.apply_config(saved, paths) == paths
                await loop_live._check_expired_sessions_if_due()
                assert activity.await_count == expected_scans
        finally:
            await loop_live.aclose()

        with monkeypatch.context() as mp:
            ticks = iter((1_000.0, 1_000.0, 1_009.999, 1_010.0))
            mp.setattr("nanobot.agent.loop.time", SimpleNamespace(time=time.time, monotonic=lambda: next(ticks)))
            ws = tmp_path / "throttle"
            ws.mkdir()
            config = Config.model_validate({
                "agents": {"defaults": {"workspace": str(ws), "idleCompactCheckIntervalSeconds": 10}}
            })
            provider = MagicMock(aclose=AsyncMock())
            provider.get_default_model.return_value = "test-model"
            loop_t = AgentLoop.from_config(
                config, context_builder=ContextBuilder(config.workspace_path),
                tool_registry=ToolRegistry(), provider=provider,
            )
            try:
                loop_t.auto_compact.check_expired = AsyncMock()
                await loop_t._check_expired_sessions_if_due()
                loop_t.auto_compact.check_expired.assert_called_once()
                await loop_t._check_expired_sessions_if_due()
                loop_t.auto_compact.check_expired.assert_called_once()
                await loop_t._check_expired_sessions_if_due()
                assert loop_t.auto_compact.check_expired.call_count == 2
            finally:
                await loop_t.aclose()

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.agent.loop.time", SimpleNamespace(time=time.time, monotonic=lambda: 1_000.0))
            loop_z = _make_loop(tmp_path / "zero_interval")
            try:
                loop_z.auto_compact.check_expired = AsyncMock()
                await loop_z._check_expired_sessions_if_due()
                await loop_z._check_expired_sessions_if_due()
                assert loop_z.auto_compact.check_expired.call_count == 2
            finally:
                await loop_z.aclose()

        loop_fg = _make_loop(tmp_path / "fg_concurrency")
        state = loop_fg.sessions.state
        store = loop_fg.sessions._store
        session = await state.get("websocket:active")
        entered, release = threading.Event(), threading.Event()
        list_activity = store.list_session_activity

        def paused_scan():
            with store.transaction(write=False):
                rows = list_activity()
                entered.set()
                assert release.wait(10)
                return rows

        async def foreground():
            version = await state.project_history(session.key, lambda history: history.session_version)
            assert version == (session.generation, session.revision)
            await state.get("cli:other")
            assert {row["key"] for row in await state.list_sessions()} == {session.key, "cli:other"}

        try:
            with monkeypatch.context() as mp:
                mp.setattr(store, "list_session_activity", paused_scan)
                async with asyncio.TaskGroup() as tasks:
                    tasks.create_task(loop_fg.auto_compact.check_expired(
                        loop_fg.schedule_background, loop_fg.runtime_for_session,
                    ))
                    try:
                        assert await asyncio.to_thread(entered.wait, 3)
                        work = tasks.create_task(foreground())
                        done, _ = await asyncio.wait([work], timeout=3)
                        assert work in done, "foreground operations waited for the background scan"
                    finally:
                        release.set()
        finally:
            await loop_fg.aclose()


async def test_idle_compaction_events_and_heartbeat(tmp_path, monkeypatch):
    loop_hb = _make_loop(tmp_path / "heartbeat")
    try:
        session = loop_hb.sessions.get_or_create(HEARTBEAT_SESSION_KEY)
        _add_turns(session, 2)
        session.metadata["_compaction_route"] = {"channel": "telegram", "chat_id": "chat"}
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop_hb.sessions.save(session)
        loop_hb.consolidator.archive_session = AsyncMock(return_value="Heartbeat summary.")

        await loop_hb.auto_compact.check_expired(loop_hb.schedule_background, loop_hb.runtime_for_session)
        await _drain_background_tasks(loop_hb)

        loop_hb.consolidator.archive_session.assert_awaited_once()
        loop_hb.sessions.state.forget_transient(HEARTBEAT_SESSION_KEY)
        assert loop_hb.sessions.get_or_create(HEARTBEAT_SESSION_KEY).metadata["_last_summary"]["text"] == "Heartbeat summary."
        assert loop_hb.bus.outbound.empty()
    finally:
        await loop_hb.aclose()

    loop = _make_loop(tmp_path / "event_outcomes")
    try:
        for outcome in ("succeeded", "failed", "cancelled"):
            key = f"websocket:idle-reason-{outcome}"
            session = await loop.sessions.state.get(key)
            _add_turns(session, 1)
            await loop.sessions.state.finish_turn(session)
            clock = MagicMock(wraps=datetime)
            clock.now.return_value = datetime.now() + timedelta(minutes=20)
            with monkeypatch.context() as mp:
                mp.setattr("nanobot.agent.autocompact.datetime", clock)
                if outcome == "succeeded":
                    loop.consolidator.archive_session = AsyncMock(return_value="Idle summary.")
                else:
                    error = asyncio.CancelledError() if outcome == "cancelled" else RuntimeError("summary failed")
                    loop.consolidator.archive_session = AsyncMock(side_effect=error)
                await loop.auto_compact.check_expired(loop.schedule_background, loop.runtime_for_session)
                await _drain_background_tasks(loop)

            events = [loop.bus.outbound.get_nowait().event for _ in range(loop.bus.outbound_size)]
            assert len(events) == 2
            assert all(isinstance(event, ContextCompactionEvent) for event in events)
            assert [event.phase for event in events] == ["started", outcome]
            assert [event.reason for event in events] == ["idle", "idle"]
            assert events[0].compaction_id == events[1].compaction_id
            assert all(event.notify is False for event in events)
            await loop.sessions.state.delete(key)
    finally:
        await loop.aclose()


async def test_turn_resuming_during_archive_commits_reply(tmp_path, monkeypatch):
    for compaction in ("idle", "compact_session", "compact_idle_session"):
        case_dir = tmp_path / f"resume_{compaction}"
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.home._home_path", case_dir / "home")
            mp.setattr("nanobot.config.loader._current_config_path", case_dir / "config.json")
            loop = _make_loop(case_dir / "workspace")
            session = loop.sessions.get_or_create("cli:idle")
            _add_turns(session, 1, prefix="old")
            session.updated_at = datetime.now() - timedelta(minutes=20)
            loop.sessions.save(session)
            entered, release = asyncio.Event(), asyncio.Event()
            archive_committed = asyncio.Event()

            async def archive(_session, _e=entered, _r=release, **_kwargs):
                _e.set()
                await _r.wait()
                return "Old session summary."

            loop.consolidator.archive_session = archive

            async def respond(_k=session.key, _ac=archive_committed, **_kwargs):
                request = current_request_context()
                if request is not None and request.session_key == _k:
                    await _ac.wait()
                return LLMResponse(content="new reply")

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.side_effect = respond
            turn = None
            compact_task = None
            try:
                if compaction == "idle":
                    await loop.auto_compact.check_expired(loop.schedule_background, loop.runtime_for_session)
                else:
                    compact_task = asyncio.create_task(getattr(RuntimeClient(loop), compaction)(session.key))
                await asyncio.wait_for(entered.wait(), 5)
                turn = asyncio.create_task(loop.process_direct("new input", session_key=session.key))

                other = await asyncio.wait_for(
                    loop.process_direct("other input", session_key="cli:other"), 5,
                )
                assert other is not None and other.content == "new reply"

                release.set()
                if compact_task is not None:
                    await compact_task
                else:
                    await _drain_background_tasks(loop)
                archive_committed.set()
                response = await asyncio.wait_for(turn, 5)
                assert response is not None and response.content == "new reply"
                saved = await loop.sessions.state.get(session.key)
                assert saved.generation == session.generation
                assert saved.metadata["_last_summary"]["text"] == "Old session summary."
                assert saved.messages[-1]["content"] == "new reply"
                assert saved.messages[-2]["content"].startswith("new input")
                assert "pending_user_turn" not in saved.metadata
                assert "runtime_checkpoint" not in saved.metadata
            finally:
                release.set()
                archive_committed.set()
                if turn is not None:
                    await asyncio.gather(turn, return_exceptions=True)
                if compact_task is not None:
                    await compact_task
                await loop.aclose()


async def test_idle_compaction_rechecks_settled_activity(tmp_path, monkeypatch):
    for ordering in ("scan_during_turn", "archive_queued_before_turn"):
        case_dir = tmp_path / f"recheck_{ordering}"
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.home._home_path", case_dir / "home")
            mp.setattr("nanobot.config.loader._current_config_path", case_dir / "config.json")
            now = [datetime.now()]

            class Clock(datetime):
                @classmethod
                def now(cls, tz=None):
                    return now[0] if tz is None else now[0].replace(tzinfo=tz)

            for module in ("nanobot.agent.autocompact", "nanobot.agent.loop", "nanobot.session.manager"):
                mp.setattr(f"{module}.datetime", Clock)
            loop = _make_loop(case_dir / "workspace")
            key = HEARTBEAT_SESSION_KEY
            session = loop.sessions.get_or_create(key)
            _add_turns(session, 2)
            session.updated_at = now[0] - timedelta(minutes=20)
            loop.sessions.save(session)
            entered, release, settled = asyncio.Event(), asyncio.Event(), asyncio.Event()
            archived = []
            other_responses = []

            async def respond(_k=key, _e=entered, _r=release, **_kwargs):
                request = current_request_context()
                if request is not None and request.session_key == _k:
                    _e.set()
                    await _r.wait()
                return LLMResponse(content="completed reply", tool_calls=[])

            async def archive(captured, _k=key, _a=archived, **_kwargs):
                if captured.key == _k:
                    _a.append([message.get("content") for message in captured.messages])
                return "Idle summary."

            async def finish_turn(
                _e=entered, _r=release, _s=settled, _n=now, _ord=ordering,
                _l=loop, _o=other_responses, _a=archived,
            ):
                try:
                    await asyncio.wait_for(_e.wait(), 5)
                    _n[0] += timedelta(minutes=20)
                    async with asyncio.timeout(5):
                        if _ord == "scan_during_turn":
                            _l._next_idle_compact_check_at = 0
                            await _l._check_expired_sessions_if_due()
                        _o.append(await _l.process_direct("other input", session_key="cli:other"))
                        assert _a == []
                finally:
                    _r.set()
                await asyncio.wait_for(_s.wait(), 5)

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.side_effect = respond
            loop.consolidator.archive_session = archive
            try:
                if ordering == "archive_queued_before_turn":
                    loop._next_idle_compact_check_at = 0
                    await loop._check_expired_sessions_if_due()
                    assert key in loop.auto_compact._archiving
                async with asyncio.TaskGroup() as tasks:
                    tasks.create_task(finish_turn())
                    response = await loop.process_direct("new input", session_key=key)
                    settled.set()
                await asyncio.wait_for(_drain_background_tasks(loop), 5)
                assert len(archived) == 0
                saved = await loop.sessions.state.get(key)
                assert response is not None and response.content == "completed reply"
                assert saved.messages[-1]["content"] == "completed reply"
                assert saved.updated_at == now[0]
                assert "_last_summary" not in saved.metadata
                assert key not in loop.auto_compact._archiving
                assert other_responses[0].content == "completed reply"

                now[0] += timedelta(minutes=20)
                loop._next_idle_compact_check_at = 0
                await loop._check_expired_sessions_if_due()
                await asyncio.wait_for(_drain_background_tasks(loop), 5)
                assert len(archived) == 1 and "completed reply" in archived[0]
                saved = await loop.sessions.state.get(key)
                assert saved.metadata["_last_summary"]["text"] == "Idle summary."
                assert key not in loop.auto_compact._archiving
            finally:
                release.set()
                await asyncio.wait_for(loop.aclose(), 10)


class TestAutoCompact:
    @pytest.mark.asyncio
    async def test_archive_tail_tool_turns_summary_metadata_and_boundaries(self, tmp_path):
        loop1 = _make_loop(tmp_path / "only_expired", session_ttl_minutes=10)
        try:
            s1 = loop1.sessions.get_or_create("cli:expired")
            s1.add_message("user", "old")
            s1.updated_at = datetime.now() - timedelta(minutes=12)
            loop1.sessions.save(s1)
            s2 = loop1.sessions.get_or_create("cli:active")
            s2.add_message("user", "recent")
            loop1.sessions.save(s2)
            loop1.consolidator.compact_idle_session = _make_fake_compact(loop1)
            await loop1.auto_compact.check_expired(loop1.schedule_background, loop1.runtime_for_session)
            await _drain_background_tasks(loop1)
            active_after = loop1.sessions.get_or_create("cli:active")
            assert loop1.sessions.get_or_create("cli:expired").last_archived == 1
            assert active_after.last_archived == 0 and len(active_after.messages) == 1
            assert active_after.messages[0]["content"] == "recent"
        finally:
            await loop1.aclose()

        loop2 = _make_loop(tmp_path / "archive_cases", session_ttl_minutes=15)
        try:
            last_active = datetime.now() - timedelta(minutes=20)

            s_full = loop2.sessions.get_or_create("cli:full_tail")
            _add_turns(s_full, 6, prefix="hello")
            s_full.updated_at = last_active
            loop2.sessions.save(s_full)

            s_tool = loop2.sessions.get_or_create("cli:tool_turn")
            _add_turns(s_tool, 2, prefix="old")
            s_tool.add_message("user", "record this")
            for i in range(8):
                _add_tool_turn(s_tool, "recent", i)
            s_tool.add_message("assistant", "done")
            s_tool.updated_at = last_active
            loop2.sessions.save(s_tool)

            s_part = loop2.sessions.get_or_create("cli:partial")
            _add_turns(s_part, 14)
            s_part.last_archived = 18
            s_part.updated_at = last_active
            loop2.sessions.save(s_part)

            orig_compact = loop2.consolidator.compact_idle_session
            archived_messages = []
            loop2.consolidator.compact_idle_session = _make_fake_compact(
                loop2, summary="User said hello.", track_archived=archived_messages,
            )
            await loop2.auto_compact._archive("cli:full_tail", runtime=loop2.llm_runtime())
            assert len(archived_messages) == 12
            loop2.sessions.state.forget_transient("cli:full_tail")
            after = loop2.sessions.get_or_create("cli:full_tail")
            meta = after.metadata.get("_last_summary")
            assert meta is not None and meta["text"] == "User said hello."
            assert meta["last_active"] == last_active.isoformat()
            assert len(after.messages) == 13 and after.messages[0]["content"] == "hello user 0"
            assert after.get_history(max_messages=12) == []

            loop2.consolidator.compact_idle_session = orig_compact
            await loop2.auto_compact._archive("cli:tool_turn", runtime=loop2.llm_runtime())
            after_tool = loop2.sessions.get_or_create("cli:tool_turn")
            assert after_tool.messages[0]["content"] == "old user 0"
            assert after_tool.get_history(max_messages=len(after_tool.messages)) == []

            loop2.consolidator.compact_idle_session = _make_fake_compact(loop2)
            await loop2.auto_compact._archive("cli:empty", runtime=loop2.llm_runtime())
            empty = loop2.sessions.get_or_create("cli:empty")
            assert not empty.messages and "_last_summary" not in empty.metadata

            archived_part = []
            loop2.consolidator.compact_idle_session = _make_fake_compact(loop2, track_archived=archived_part)
            await loop2.auto_compact._archive("cli:partial", runtime=loop2.llm_runtime())
            assert len(archived_part) == 10
        finally:
            await loop2.aclose()


class TestAutoCompactIdleDetection:
    @pytest.mark.asyncio
    async def test_idle_detection_commands_and_system_messages(self, tmp_path):
        loop_dis = _make_loop(tmp_path / "ttl_disabled", session_ttl_minutes=0)
        try:
            s = loop_dis.sessions.get_or_create("cli:test")
            s.add_message("user", "old message")
            s.updated_at = datetime.now() - timedelta(minutes=30)
            loop_dis.sessions.save(s)
            await loop_dis._process_message(InboundMessage(channel="cli", sender_id="user", chat_id="test", content="new msg"))
            assert any(m["content"] == "old message" for m in loop_dis.sessions.get_or_create("cli:test").messages)
        finally:
            await loop_dis.aclose()

        loop_shared = _make_loop(tmp_path / "idle_shared", session_ttl_minutes=15)
        try:
            old_ts = datetime.now() - timedelta(minutes=20)
            s_act = loop_shared.sessions.get_or_create("cli:active")
            s_act.add_message("user", "recent message")
            loop_shared.sessions.save(s_act)

            for key in ("cli:idle_user", "cli:idle_sys"):
                s = loop_shared.sessions.get_or_create(key)
                _add_turns(s, 6, prefix="old")
                s.updated_at = old_ts
                loop_shared.sessions.save(s)

            s_stop = loop_shared.sessions.get_or_create("cli:stop")
            s_stop.add_message("user", "old message")
            s_stop.updated_at = old_ts
            loop_shared.sessions.save(s_stop)

            s_new = loop_shared.sessions.get_or_create("cli:new")
            _add_turns(s_new, 4, prefix="msg")
            s_new.updated_at = old_ts
            loop_shared.sessions.save(s_new)

            await loop_shared._process_message(InboundMessage(channel="cli", sender_id="user", chat_id="active", content="new msg"))
            assert any(m["content"] == "recent message" for m in loop_shared.sessions.get_or_create("cli:active").messages)

            for is_system, chat_id in ((False, "idle_user"), (True, "idle_sys")):
                key = f"cli:{chat_id}"
                archived = []
                loop_shared.consolidator.compact_idle_session = _make_fake_compact(loop_shared, track_archived=archived)
                await loop_shared.auto_compact._archive(key, runtime=loop_shared.llm_runtime())
                msg = (
                    InboundMessage(channel="system", sender_id="system", chat_id=key, content="system result")
                    if is_system
                    else InboundMessage(channel="cli", sender_id="user", chat_id=chat_id, content="new msg")
                )
                await loop_shared._process_message(msg)
                after = loop_shared.sessions.get_or_create(key)
                assert len(archived) == 12
                assert any(m["content"] == "old user 0" for m in after.messages)
                assert not any(m["content"] == "old user 0" for m in after.get_history(max_messages=len(after.messages)))
                if not is_system:
                    assert any(public_history_message(m)["content"] == "new msg" for m in after.messages)

            stop_msg = InboundMessage(channel="cli", sender_id="user", chat_id="stop", content="/stop")
            stop_res = await loop_shared.commands.dispatch_priority(
                CommandContext(msg=stop_msg, session=s_stop, key="cli:stop", raw="/stop", loop=loop_shared)
            )
            assert stop_res is not None and message_text(stop_res) == "Stopped."
            assert any(m["content"] == "old message" for m in loop_shared.sessions.get_or_create("cli:stop").messages)

            loop_shared.consolidator.compact_idle_session = _make_fake_compact(loop_shared)
            new_res = await loop_shared._process_message(
                InboundMessage(channel="cli", sender_id="user", chat_id="new", content="/new")
            )
            assert new_res is not None and new_res.event.parts[0]["key"] == "new.done"
            assert len(loop_shared.sessions.get_or_create("cli:new").messages) == 0

            help_res = await loop_shared._process_message(
                InboundMessage(channel="cli", sender_id="user", chat_id="help", content="/help")
            )
            assert help_res is not None
            s_help = loop_shared.sessions.get_or_create("cli:help")
            assert len(s_help.messages) == 2
            assert s_help.messages[0]["role"] == "user" and s_help.messages[0]["content"] == "/help"
            assert s_help.messages[0].get("_command") is True
            assert s_help.messages[1]["role"] == "assistant" and s_help.messages[1].get("_command") is True
            assert PENDING_USER_TURN_KEY not in s_help.metadata

            s_hist = loop_shared.sessions.get_or_create("cli:hist")
            s_hist.add_message("user", "real question")
            s_hist.add_message("assistant", "real answer")
            s_hist.add_message("user", "/help", _command=True)
            s_hist.add_message("assistant", "help text", _command=True)
            history = s_hist.get_history()
            assert len(history) == 2
            assert all(m["content"] not in {"/help", "help text"} for m in history)
        finally:
            await loop_shared.aclose()


class TestAutoCompactEdgeCases:
    @pytest.mark.asyncio
    async def test_nothing_summary_archive_failure_and_runtime_checkpoint(self, tmp_path):
        loop = _make_loop(tmp_path / "edge_cases", session_ttl_minutes=15)
        try:
            old_ts = datetime.now() - timedelta(minutes=20)
            s1 = loop.sessions.get_or_create("cli:nothing")
            _add_turns(s1, 6, prefix="thanks")
            s1.updated_at = old_ts
            loop.sessions.save(s1)

            s2 = loop.sessions.get_or_create("cli:failure")
            _add_turns(s2, 6, prefix="important")
            s2.updated_at = old_ts
            loop.sessions.save(s2)

            s3 = loop.sessions.get_or_create("cli:checkpoint")
            s3.metadata[RUNTIME_CHECKPOINT_KEY] = {
                "assistant_message": {"role": "assistant", "content": "interrupted response"},
                "completed_tool_results": [],
                "pending_tool_calls": [],
            }
            s3.add_message("user", "previous message")
            s3.updated_at = old_ts
            loop.sessions.save(s3)

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="(nothing)", tool_calls=[]))
            await loop.auto_compact._archive("cli:nothing", runtime=loop.llm_runtime())
            after1 = loop.sessions.get_or_create("cli:nothing")
            assert len(after1.messages) == 13 and after1.get_history(max_messages=12) == []
            assert after1.metadata["_last_summary"]["text"] == "(nothing)"

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=Exception("API down"))
            await loop.auto_compact._archive("cli:failure", runtime=loop.llm_runtime())
            after2 = loop.sessions.get_or_create("cli:failure")
            assert after2.messages == s2.messages and len(after2.get_history()) == 12
            assert after2.last_archived == 0 and "_last_summary" not in after2.metadata

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="ok", tool_calls=[]))
            archived = []
            loop.consolidator.compact_idle_session = _make_fake_compact(loop, track_archived=archived)
            await loop.auto_compact._archive("cli:checkpoint", runtime=loop.llm_runtime())
            await loop._process_message(InboundMessage(channel="cli", sender_id="user", chat_id="checkpoint", content="continue"))
            after3 = loop.sessions.get_or_create("cli:checkpoint")
            assert not archived
            assert any(m["content"] == "previous message" for m in after3.messages)
            assert any(m["content"] == "interrupted response" for m in after3.messages)
        finally:
            await loop.aclose()


class TestAutoCompactIntegration:
    @pytest.mark.asyncio
    async def test_full_lifecycle_and_multi_paragraph_runtime_context(self, tmp_path):
        loop = _make_loop(tmp_path / "integration", session_ttl_minutes=15)
        try:
            old_ts = datetime.now() - timedelta(minutes=20)
            s = loop.sessions.get_or_create("cli:lifecycle")
            overview = (
                "IDLE_OVERVIEW_MARKER: User is learning English past tense. "
                "Example: 'I walked to the store yesterday.'"
            )
            s.add_message("user", "I'm learning English, teach me past tense")
            s.add_message("assistant", "Past tense is used for actions completed in the past...")
            s.add_message("user", "Give me an example")
            s.add_message("assistant", '"I walked to the store yesterday."')
            s.add_message("user", "Give me another example")
            s.add_message("assistant", '"She visited Paris last year."')
            s.add_message("user", "Quiz me")
            s.add_message("assistant", "What is the past tense of go?")
            s.add_message("user", "I think it is went")
            s.add_message("assistant", "Correct.")
            s.updated_at = old_ts
            loop.sessions.save(s)

            s_mp = loop.sessions.get_or_create("cli:multiparagraph")
            s_mp.add_message("user", "old message")
            s_mp.updated_at = old_ts
            loop.sessions.save(s_mp)

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content=overview, tool_calls=[]))
            await loop.auto_compact._archive("cli:lifecycle", runtime=loop.llm_runtime())

            response = await loop._process_message(InboundMessage(
                channel="cli", sender_id="user", chat_id="lifecycle",
                content="Let's continue, teach me present perfect",
            ))
            after = loop.sessions.get_or_create("cli:lifecycle")
            resumed_sys = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list[-1].kwargs["messages"][0]["content"]
            assert any("past tense is used" in str(m.get("content", "")).lower() for m in after.messages)
            assert not any("past tense is used" in str(m.get("content", "")).lower()
                           for m in after.get_history(max_messages=len(after.messages)))
            assert resumed_sys.count(overview) == 1
            assert not any("[/Runtime Context]" in str(public_history_message(m).get("content", ""))
                           for m in after.messages)
            assert response is not None

            loop.consolidator.compact_idle_session = _make_fake_compact(loop)
            await loop.auto_compact._archive("cli:multiparagraph", runtime=loop.llm_runtime())
            await loop._process_message(InboundMessage(
                channel="cli", sender_id="user", chat_id="multiparagraph",
                content="Paragraph one\n\nParagraph two\n\nParagraph three",
            ))
            after_mp = loop.sessions.get_or_create("cli:multiparagraph")
            assert any(m.get("content") == "old message" for m in after_mp.messages)
            for persisted in after_mp.messages:
                content = str(public_history_message(persisted).get("content", ""))
                assert "[Runtime Context" not in content and "[/Runtime Context]" not in content
        finally:
            await loop.aclose()


class TestProactiveAutoCompact:
    @staticmethod
    async def _run_check_expired(loop, active_session_keys=()):
        await loop.auto_compact.check_expired(
            loop.schedule_background,
            loop.runtime_for_session,
            active_session_keys=active_session_keys,
        )
        await _drain_background_tasks(loop)

    async def test_idle_retry_backoff_caps_and_resets_after_success(self, tmp_path, monkeypatch):
        now = 0
        monkeypatch.setattr("nanobot.agent.autocompact.monotonic", lambda: now)
        async with aclosing(_make_loop(tmp_path)) as loop:
            session = loop.sessions.get_or_create("cli:retry")
            _add_turns(session, 1)
            session.updated_at = datetime.now() - timedelta(minutes=20)
            loop.sessions.save(session)

            async def slow_failure(*args, **kwargs):
                nonlocal now
                now += 360
                raise TimeoutError("provider timed out")

            compact = AsyncMock(side_effect=slow_failure, return_value=None)
            loop.consolidator.compact_idle_session = compact

            await self._run_check_expired(loop)
            compact.side_effect = None
            for attempts, delay in enumerate((300, 600, 1200, 2400, 3600, 3600), start=1):
                now += delay - 1
                await self._run_check_expired(loop)
                assert compact.await_count == attempts
                now += 1
                await self._run_check_expired(loop)
                assert compact.await_count == attempts + 1

            now += 3600
            compact.return_value = "Recovered."
            await self._run_check_expired(loop)
            compact.return_value = None
            await self._run_check_expired(loop)
            assert compact.await_count == 9
            now += 300
            await self._run_check_expired(loop)
            assert compact.await_count == 10

            assert await loop.sessions.state.delete(session.key)
            await self._run_check_expired(loop)
            assert session.key not in loop.auto_compact._retries

    async def test_idle_retry_allows_changed_runtime(self, tmp_path, monkeypatch):
        monkeypatch.setattr("nanobot.agent.autocompact.monotonic", lambda: 0)
        async with aclosing(_make_loop(tmp_path)) as loop:
            session = loop.sessions.get_or_create("cli:broken")
            _add_turns(session, 1)
            session.updated_at = datetime.now() - timedelta(minutes=20)
            loop.sessions.save(session)
            chat = loop.runtime_resolver.runtime.provider.chat_stream_with_retry
            chat.return_value = LLMResponse(content="connection error", finish_reason="error")
            preset = "broken"

            async def resolve(session):
                return replace(await loop.runtime_for_session(session), model_preset=preset)

            async def scan():
                scheduled = []
                await loop.auto_compact.check_expired(scheduled.append, resolve)
                for task in scheduled:
                    await task
                return len(scheduled)

            assert await scan() == 1
            assert await scan() == 0
            assert (await loop.sessions.state.get(session.key)).last_archived == 0
            chat.assert_awaited_once()

            preset = "working"
            chat.return_value = LLMResponse(content="Summary.")
            assert await scan() == 1
            assert (await loop.sessions.state.get(session.key)).last_archived == 2

    async def _archive_idle_prefix(self, loop):
        session = loop.sessions.get_or_create("cli:partial")
        _add_turns(session, 2)
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        def estimate(messages, _tools, _model):
            return 100 + 70_000 * sum(m["role"] == "assistant" for m in messages), "test"

        loop.runtime_resolver.runtime.provider.estimate_prompt_tokens.side_effect = estimate
        loop.runtime_resolver.runtime.provider.chat_stream_with_retry.return_value = LLMResponse(content="Idle summary.")
        await self._run_check_expired(loop)
        saved = await loop.sessions.state.get(session.key)
        assert saved.metadata["_last_summary"]["text"] == "Idle summary."
        assert saved.get_history()[-1]["content"] == "msg assistant 1"
        return session.key

    async def test_idle_prefix_waits_for_new_messages_across_restart(self, tmp_path):
        async with aclosing(_make_loop(tmp_path)) as loop:
            key = await self._archive_idle_prefix(loop)
            await self._run_check_expired(loop)
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_awaited_once()

        async with aclosing(_make_loop(tmp_path)) as loop:
            await self._run_check_expired(loop)
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_not_awaited()

            session = await loop.sessions.state.get(key)
            last_active = session.updated_at
            session.add_message("user", "Another topic.")
            session.updated_at = last_active
            await loop.sessions.state.finish_turn(session)
            await self._run_check_expired(loop)
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_awaited_once()

    async def test_explicit_compact_replaces_idle_summary_on_next_turn(self, tmp_path):
        async with aclosing(_make_loop(tmp_path)) as loop:
            key = await self._archive_idle_prefix(loop)
            chat = loop.runtime_resolver.runtime.provider.chat_stream_with_retry
            chat.return_value = LLMResponse(content="Updated summary.")
            await RuntimeClient(loop).compact_session(key)
            assert any(m["content"] == "msg assistant 1" for m in chat.await_args.kwargs["messages"])

            chat.return_value = LLMResponse(content="ok")
            await loop.process_direct("follow up", session_key=key)
            system = chat.await_args.kwargs["messages"][0]["content"]
            assert "Updated summary." in system
            assert "Idle summary." not in system

    @pytest.mark.asyncio
    async def test_proactive_scan_filtering_dedup_errors_and_active_sessions(self, tmp_path, monkeypatch):
        loop1 = _make_loop(tmp_path / "removed_during_list", session_ttl_minutes=15)
        try:
            removed = loop1.sessions.get_or_create("cli:removed")
            removed.add_message("user", "remove me")
            loop1.sessions.save(removed)
            healthy = loop1.sessions.get_or_create("cli:healthy")
            healthy.add_message("user", "keep me")
            loop1.sessions.save(healthy)
            orig_list = loop1.sessions.state.list_session_activity

            async def delete_after_listing():
                rows = await orig_list()
                await loop1.sessions.state.delete(removed.key)
                return rows

            async def idle_once():
                loop1._running = False
                raise asyncio.TimeoutError

            with monkeypatch.context() as mp:
                mp.setattr(loop1.sessions.state, "list_session_activity", delete_after_listing)
                mp.setattr(loop1.bus, "consume_inbound", idle_once)
                await loop1.run()
                await _drain_background_tasks(loop1)
            assert [row["key"] for row in loop1.sessions.list_sessions()] == ["cli:healthy"]
        finally:
            await loop1.aclose()

        loop2 = _make_loop(tmp_path / "no_check_ttl0", session_ttl_minutes=0)
        try:
            s = loop2.sessions.get_or_create("cli:test")
            s.add_message("user", "old message")
            s.updated_at = datetime.now() - timedelta(minutes=30)
            loop2.sessions.save(s)
            await self._run_check_expired(loop2)
            after = loop2.sessions.get_or_create("cli:test")
            assert after.last_archived == 0 and len(after.messages) == 1
        finally:
            await loop2.aclose()

        loop3 = _make_loop(tmp_path / "proactive_filters", session_ttl_minutes=15)
        try:
            s_exp = loop3.sessions.get_or_create("cli:test")
            _add_turns(s_exp, 5, prefix="old")
            s_exp.updated_at = datetime.now() - timedelta(minutes=20)
            loop3.sessions.save(s_exp)
            s_dream = loop3.sessions.get_or_create("dream:20260602-155256")
            _add_turns(s_dream, 6, prefix="dream")
            s_dream.updated_at = datetime.now() - timedelta(minutes=20)
            loop3.sessions.save(s_dream)
            s_empty = loop3.sessions.get_or_create("cli:empty")
            s_empty.updated_at = datetime.now() - timedelta(minutes=20)
            loop3.sessions.save(s_empty)

            archived = []
            fake = _make_fake_compact(loop3, summary="User chatted about old things.", track_archived=archived)
            loop3.consolidator.compact_idle_session = fake
            await self._run_check_expired(loop3)
            await self._run_check_expired(loop3)

            assert fake.state["count"] == 1
            after_exp = loop3.sessions.get_or_create("cli:test")
            assert len(after_exp.messages) == 11 and after_exp.get_history(max_messages=10) == []
            assert len(archived) == 10
            assert after_exp.metadata["_last_summary"]["text"] == "User chatted about old things."
            dream = loop3.sessions.get_or_create(s_dream.key)
            assert len(dream.messages) == 12 and "_last_summary" not in dream.metadata
            assert dream.key not in loop3.auto_compact._archiving
            assert "_last_summary" not in loop3.sessions.get_or_create(s_empty.key).metadata
        finally:
            await loop3.aclose()

        loop4 = _make_loop(tmp_path / "dedup_and_err", session_ttl_minutes=15)
        try:
            s = loop4.sessions.get_or_create("cli:test")
            _add_turns(s, 6, prefix="old")
            s.updated_at = datetime.now() - timedelta(minutes=20)
            loop4.sessions.save(s)
            archive_count = 0
            started, block = asyncio.Event(), asyncio.Event()

            async def _slow_compact(key, *, runtime, **_kwargs):
                nonlocal archive_count
                archive_count += 1
                started.set()
                await block.wait()
                return "Summary."

            loop4.consolidator.compact_idle_session = _slow_compact
            await loop4.auto_compact.check_expired(loop4.schedule_background, loop4.runtime_for_session)
            await started.wait()
            assert archive_count == 1
            await loop4.auto_compact.check_expired(loop4.schedule_background, loop4.runtime_for_session)
            assert archive_count == 1
            block.set()
            await _drain_background_tasks(loop4)

            async def _failing_compact(key, *, runtime, **_kwargs):
                raise RuntimeError("LLM down")

            loop4.consolidator.compact_idle_session = _failing_compact
            await self._run_check_expired(loop4)
            assert "cli:test" not in loop4.auto_compact._archiving
        finally:
            await loop4.aclose()

        loop5 = _make_loop(tmp_path / "active_sets", session_ttl_minutes=15)
        try:
            s1 = loop5.sessions.get_or_create("cli:expired_idle")
            _add_turns(s1, 6, prefix="old_a")
            s1.updated_at = datetime.now() - timedelta(minutes=20)
            loop5.sessions.save(s1)
            s2 = loop5.sessions.get_or_create("cli:expired_active")
            _add_turns(s2, 6, prefix="old_b")
            s2.updated_at = datetime.now() - timedelta(minutes=20)
            loop5.sessions.save(s2)
            s3 = loop5.sessions.get_or_create("cli:recent")
            s3.add_message("user", "recent")
            loop5.sessions.save(s3)

            fake5 = _make_fake_compact(loop5)
            loop5.consolidator.compact_idle_session = fake5
            await self._run_check_expired(loop5, active_session_keys={"cli:expired_active"})
            assert fake5.state["count"] == 1
            assert len(loop5.sessions.get_or_create("cli:expired_idle").messages) == 13
            assert loop5.sessions.get_or_create("cli:expired_idle").get_history(max_messages=12) == []
            assert len(loop5.sessions.get_or_create("cli:expired_active").messages) == 12
            assert len(loop5.sessions.get_or_create("cli:recent").messages) == 1

            await self._run_check_expired(loop5)
            assert fake5.state["count"] == 2
        finally:
            await loop5.aclose()

    @pytest.mark.asyncio
    async def test_proactive_reschedule_guards_and_summary_persistence_lifecycle(self, tmp_path, monkeypatch):
        for command_tail in (False, True):
            loop = _make_loop(tmp_path / f"no_resched_{command_tail}", session_ttl_minutes=15)
            try:
                session = loop.sessions.get_or_create("cli:test")
                _add_turns(session, 5, prefix="old")
                session.updated_at = datetime.now() - timedelta(minutes=20)
                loop.sessions.save(session)
                fake = _make_fake_compact(loop)
                loop.consolidator.compact_idle_session = fake

                await self._run_check_expired(loop)
                assert fake.state["count"] == 1
                if command_tail:
                    session = await loop.sessions.state.get(session.key)
                    session.add_message("user", "/status", _command=True)
                    session.add_message("assistant", "Ready.", _command=True)
                    session.updated_at = datetime.now() - timedelta(minutes=20)
                    await loop.sessions.state.finish_turn(session)

                await loop.sessions.state.discard(session.key)
                with monkeypatch.context() as mp:
                    mp.setattr(loop.sessions.state, "get", AsyncMock(side_effect=AssertionError(
                        "an idle scan must not load an already-archived transcript",
                    )))
                    await self._run_check_expired(loop)
                assert fake.state["count"] == 1

                session = await loop.sessions.state.get(session.key)
                session.add_message("user", "Another topic.")
                session.updated_at = datetime.now() - timedelta(minutes=20)
                await loop.sessions.state.finish_turn(session)
                await self._run_check_expired(loop)
                assert fake.state["count"] == 2
            finally:
                await loop.aclose()

        loop_re = _make_loop(tmp_path / "recompact", session_ttl_minutes=15)
        try:
            s = loop_re.sessions.get_or_create("cli:test")
            _add_turns(s, 5, prefix="first")
            s.updated_at = datetime.now() - timedelta(minutes=20)
            loop_re.sessions.save(s)
            fake_re = _make_fake_compact(loop_re)
            loop_re.consolidator.compact_idle_session = fake_re
            await loop_re.auto_compact._archive("cli:test", runtime=loop_re.llm_runtime())
            assert fake_re.state["count"] == 1
            await loop_re._process_message(InboundMessage(channel="cli", sender_id="user", chat_id="test", content="second topic"))
            with monkeypatch.context() as mp:
                mp.setattr("nanobot.agent.autocompact.datetime", SimpleNamespace(
                    now=lambda: datetime.now() + timedelta(minutes=20),
                    fromisoformat=datetime.fromisoformat,
                ))
                await loop_re.auto_compact._archive("cli:test", runtime=loop_re.llm_runtime())
            assert fake_re.state["count"] == 2
        finally:
            await loop_re.aclose()

        async with aclosing(_make_loop(tmp_path / "summary_persist")) as loop_sp:
            s = loop_sp.sessions.get_or_create("cli:test")
            _add_turns(s, 6, prefix="hello")
            s.updated_at = datetime.now() - timedelta(minutes=20)
            loop_sp.sessions.save(s)
            loop_sp.consolidator.compact_idle_session = _make_fake_compact(loop_sp, summary="First summary.")
            await loop_sp.auto_compact._archive("cli:test", runtime=loop_sp.llm_runtime())

        async with aclosing(_make_loop(tmp_path / "summary_persist")) as loop_sp:
            reloaded = await loop_sp.sessions.state.get("cli:test")
            assert len(reloaded.messages) == 13 and reloaded.get_history(max_messages=12) == []
            recovered1 = await loop_sp.auto_compact.prepare_session(reloaded, reloaded.key)
            recovered2 = await loop_sp.auto_compact.prepare_session(reloaded, reloaded.key)
            assert recovered1 is not None and recovered1["text"] == "First summary."
            assert recovered2 == recovered1
            assert "_last_summary" in reloaded.metadata

            s_more = await loop_sp.sessions.state.get("cli:test")
            _add_turns(s_more, 4, prefix="world")
            await loop_sp.sessions.state.finish_turn(s_more)
            loop_sp.consolidator.compact_idle_session = _make_fake_compact(loop_sp, summary="Second summary.")
            with monkeypatch.context() as mp:
                mp.setattr("nanobot.agent.autocompact.datetime", SimpleNamespace(
                    now=lambda: datetime.now() + timedelta(minutes=20),
                    fromisoformat=datetime.fromisoformat,
                ))
                await loop_sp.auto_compact._archive("cli:test", runtime=loop_sp.llm_runtime())
            summary2 = await loop_sp.auto_compact.prepare_session(loop_sp.sessions.get_or_create("cli:test"), "cli:test")
            assert summary2 is not None and summary2["text"] == "Second summary."

            await loop_sp.sessions.state.reset("cli:test")
            assert "_last_summary" not in loop_sp.sessions.get_or_create("cli:test").metadata
