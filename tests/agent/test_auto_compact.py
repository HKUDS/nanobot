import asyncio
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.context import ContextBuilder
from nanobot.agent.loop import AgentLoop
from nanobot.agent.memory import ArchiveError
from nanobot.agent.subagent_status import SubagentStatus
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


def _make_loop(
    tmp_path: Path,
    session_ttl_minutes: int = 15,
) -> AgentLoop:
    """Create a minimal AgentLoop for testing."""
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
    """Append simple user/assistant turns to a session."""
    for i in range(turns):
        session.add_message("user", f"{prefix} user {i}")
        session.add_message("assistant", f"{prefix} assistant {i}")


def _add_tool_turn(session, prefix: str, idx: int) -> None:
    call_id = f"{prefix}_{idx}"
    session.messages.append(
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": call_id,
                    "type": "function",
                    "function": {"name": "exec", "arguments": "{}"},
                }
            ],
            "timestamp": datetime.now().isoformat(),
        }
    )
    session.messages.append(
        {
            "role": "tool",
            "tool_call_id": call_id,
            "name": "exec",
            "content": "ok",
            "timestamp": datetime.now().isoformat(),
        }
    )


def _make_fake_compact(
    loop: AgentLoop,
    *,
    summary: str = "Summary.",
    on_archive=None,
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
        archive_msgs = tail

        s = summary
        if on_archive:
            result = on_archive(archive_msgs)
            s = result if isinstance(result, str) else summary
        if track_archived is not None:
            track_archived.extend(archive_msgs)

        await loop.sessions.state.commit_summary(session, s, archive_end=archive_end)
        return s

    _fake_compact.state = state  # type: ignore[attr-defined]
    return _fake_compact


async def _drain_background_tasks(loop: AgentLoop) -> None:
    tasks = list(loop._background_tasks)
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
    await asyncio.sleep(0)


async def test_live_ttl_gates_idle_scans_without_restarting_the_loop(tmp_path):
    loop = _make_loop(tmp_path, session_ttl_minutes=0)
    saved = Config()
    paths = frozenset({"agents.defaults.session_ttl_minutes"})
    activity = AsyncMock(return_value=[])
    loop.sessions.state.list_session_activity = activity
    for ttl, expected_scans in [(0, 0), (5, 1), (0, 1), (1, 2)]:
        saved.agents.defaults.session_ttl_minutes = ttl
        assert loop.settings_store.apply_config(saved, paths) == paths
        await loop._check_expired_sessions_if_due()
        assert activity.await_count == expected_scans


async def test_heartbeat_idle_compaction_persists_summary_without_channel_notices(tmp_path):
    loop = _make_loop(tmp_path)
    session = loop.sessions.get_or_create(HEARTBEAT_SESSION_KEY)
    _add_turns(session, 2)
    session.metadata["_compaction_route"] = {"channel": "telegram", "chat_id": "chat"}
    session.updated_at = datetime.now() - timedelta(minutes=20)
    loop.sessions.save(session)
    loop.consolidator.archive_session = AsyncMock(return_value="Heartbeat summary.")

    await loop.auto_compact.check_expired(loop.schedule_background, loop.runtime_for_session)
    await _drain_background_tasks(loop)

    loop.consolidator.archive_session.assert_awaited_once()
    loop.sessions.invalidate(HEARTBEAT_SESSION_KEY)
    refreshed = loop.sessions.get_or_create(HEARTBEAT_SESSION_KEY)
    assert refreshed.metadata["_last_summary"]["text"] == "Heartbeat summary."
    assert loop.bus.outbound.empty()


@pytest.mark.parametrize("outcome", ["succeeded", "failed", "cancelled"])
async def test_idle_compaction_emits_its_real_trigger_for_each_phase(tmp_path, monkeypatch, outcome):
    loop = _make_loop(tmp_path)
    try:
        key = "websocket:idle-reason"
        session = await loop.sessions.state.get(key)
        _add_turns(session, 1)
        await loop.sessions.state.finish_turn(session)
        clock = MagicMock(wraps=datetime)
        clock.now.return_value = datetime.now() + timedelta(minutes=20)
        monkeypatch.setattr("nanobot.agent.autocompact.datetime", clock)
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
    finally:
        await loop.aclose()


async def test_failed_idle_prefix_waits_for_durable_user_input_even_after_restart(tmp_path):
    loop = _make_loop(tmp_path)
    key = "cli:retry"
    session = loop.sessions.get_or_create(key)
    _add_turns(session, 1, prefix="already archived")
    session.commit_summary_checkpoint("Earlier summary.")
    prior_summary = session.metadata["_last_summary"]
    _add_turns(session, 1, prefix="unarchived")
    archive_end = len(session.messages)
    session.updated_at = datetime.now() - timedelta(minutes=20)
    loop.sessions.save(session)

    async def scan():
        await loop.auto_compact.check_expired(loop.schedule_background, loop.runtime_for_session)
        await _drain_background_tasks(loop)

    try:
        loop.consolidator.archive_session = AsyncMock(side_effect=ArchiveError("unavailable"))
        await scan()
        await scan()
        loop.consolidator.archive_session.assert_awaited_once()
        await loop.aclose()
        loop = _make_loop(tmp_path)
        attempts = []

        async def archive(source, *, archive_end, runtime):
            saved = await loop.sessions.state.get(key)
            attempts.append(([m["content"] for m in source.messages[source.last_archived:archive_end]],
                             public_history_message(saved.messages[-1])["content"]))
            if len(attempts) == 1:
                raise ArchiveError("still unavailable")
            return "Combined summary."

        loop.consolidator.archive_session = archive
        await scan()
        assert not attempts
        failure = await loop.process_direct("first input", session_key=key)
        assert failure is not None and "compact" in failure.content.lower()
        saved = await loop.sessions.state.get(key)
        assert saved.metadata["_last_summary"] == prior_summary
        assert saved.last_archived == session.last_archived
        assert len(attempts) == 1
        assert attempts[0][1] == "first input"
        loop.provider.chat_stream_with_retry.assert_not_awaited()

        reply = await loop.process_direct("second input", session_key=key)
        assert reply is not None and reply.content == "ok"
        assert len(attempts) == 2
        assert attempts[1] == (attempts[0][0], "second input")
        assert attempts[0][0] == [m["content"] for m in session.messages[session.last_archived:archive_end]]
        loop.provider.chat_stream_with_retry.assert_awaited_once()
        prompt = str(loop.provider.chat_stream_with_retry.await_args.kwargs["messages"])
        assert "Combined summary." in prompt and "unarchived user" not in prompt
        assert prompt.count("first input") == prompt.count("second input") == 1
        saved = await loop.sessions.state.get(key)
        contents = [public_history_message(m)["content"] for m in saved.messages]
        assert contents.count("first input") == contents.count("second input") == 1
        assert contents[-2:] == ["second input", "ok"]
        assert saved.last_archived == archive_end
        assert saved.metadata["_last_summary"]["text"] == "Combined summary."
    finally:
        await loop.aclose()


async def test_replaced_generation_does_not_inherit_failed_archive(tmp_path):
    loop = _make_loop(tmp_path)
    key = "cli:replaced"
    state = loop.sessions.state
    try:
        session = loop.sessions.get_or_create(key)
        _add_turns(session, 1)
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        async def replace_then_fail(*_args, **_kwargs):
            await state.reset(key)
            await state.import_messages(key, [
                {"role": "user", "content": "replacement history"},
                {"role": "assistant", "content": "replacement reply"},
            ])
            raise ArchiveError("old generation failed")

        loop.consolidator.archive_session = AsyncMock(side_effect=replace_then_fail)
        await loop.auto_compact.check_expired(loop.schedule_background, loop.runtime_for_session)
        await _drain_background_tasks(loop)
        reply = await loop.process_direct("continue replacement", session_key=key)
        assert reply is not None and reply.content == "ok"
        loop.consolidator.archive_session.assert_awaited_once()
        saved = await state.get(key)
        assert saved.generation != session.generation
        assert saved.messages[0]["content"] == "replacement history"
        assert saved.last_archived == 0
    finally:
        await loop.aclose()


@pytest.mark.parametrize("reopen", [False, True])
async def test_idle_compaction_skips_subagent_sessions(tmp_path, monkeypatch, reopen):
    loop = _make_loop(tmp_path)
    try:
        parent = await loop.sessions.state.get("cli:parent")
        _add_turns(parent, 1)
        await loop.sessions.state.finish_turn(parent)
        assert loop.subagents.sessions is not None
        child_keys = []
        for completed in (False, True):
            status = SubagentStatus(
                task_id=f"idle-{completed}",
                label="Idle task",
                task_description="Inspect the workspace",
                started_at=time.monotonic(),
                owner=parent.key,
                state="done" if completed else "running",
                phase="done" if completed else "running",
                result="Task observation" if completed else None,
                finished_at=time.monotonic() if completed else None,
                completed_at=time.time() if completed else None,
            )
            child = await loop.subagents.sessions.create(status)
            child.add_message("assistant", "Task observation")
            await loop.sessions.state.finish_turn(child)
            child_keys.append(child.key)

        if reopen:
            await loop.aclose()
            loop = _make_loop(tmp_path)

        clock = MagicMock(wraps=datetime)
        clock.now.return_value = datetime.now() + timedelta(minutes=20)
        monkeypatch.setattr("nanobot.agent.autocompact.datetime", clock)
        loop.consolidator.archive_session = AsyncMock(return_value="Conversation summary.")
        await loop._check_expired_sessions_if_due()
        await _drain_background_tasks(loop)

        loop.consolidator.archive_session.assert_awaited_once()
        assert loop.consolidator.archive_session.await_args.args[0].key == parent.key
        compacted_parent = await loop.sessions.state.get(parent.key)
        assert compacted_parent.metadata["_last_summary"]["text"] == "Conversation summary."
        for key in child_keys:
            child = await loop.sessions.state.get(key)
            assert len(child.messages) == 2
            assert child.last_archived == 0
            assert "_last_summary" not in child.metadata
    finally:
        await loop.aclose()


@pytest.mark.parametrize("compaction", ["idle", "compact_session", "compact_idle_session"])
async def test_turn_resuming_during_archive_commits_reply(tmp_path, monkeypatch, compaction):
    monkeypatch.setattr("nanobot.config.home._home_path", tmp_path / "home")
    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")
    loop = _make_loop(tmp_path / "workspace")
    session = loop.sessions.get_or_create("cli:idle")
    _add_turns(session, 1, prefix="old")
    session.updated_at = datetime.now() - timedelta(minutes=20)
    loop.sessions.save(session)
    entered, release = asyncio.Event(), asyncio.Event()
    archive_committed = asyncio.Event()

    async def archive(_session, **_kwargs):
        entered.set()
        await release.wait()
        return "Old session summary."

    loop.consolidator.archive_session = archive

    async def respond(**_kwargs):
        request = current_request_context()
        if request is not None and request.session_key == session.key:
            await archive_committed.wait()
        return LLMResponse(content="new reply")

    loop.provider.chat_stream_with_retry.side_effect = respond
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


class TestSessionTTLConfig:

    def test_default_ttl_is_fifteen_minutes(self):
        defaults = AgentDefaults()
        assert defaults.session_ttl_minutes == 15

    def test_explicit_zero_disables_ttl(self):
        defaults = AgentDefaults(session_ttl_minutes=0)
        assert defaults.session_ttl_minutes == 0

    def test_user_friendly_alias_is_supported(self):
        defaults = AgentDefaults.model_validate({"idleCompactAfterMinutes": 30})
        assert defaults.session_ttl_minutes == 30

    def test_legacy_alias_is_still_supported(self):
        defaults = AgentDefaults.model_validate({"sessionTtlMinutes": 30})
        assert defaults.session_ttl_minutes == 30

    def test_serializes_with_user_friendly_alias(self):
        defaults = AgentDefaults(session_ttl_minutes=30)
        data = defaults.model_dump(mode="json", by_alias=True)
        assert data["idleCompactAfterMinutes"] == 30
        assert "sessionTtlMinutes" not in data

    def test_idle_scan_interval_defaults_to_sixty_seconds(self):
        defaults = AgentDefaults()
        assert defaults.idle_compact_check_interval_seconds == 60

    def test_idle_scan_interval_uses_camel_case_config_key(self):
        defaults = AgentDefaults.model_validate({"idleCompactCheckIntervalSeconds": 10})
        assert defaults.idle_compact_check_interval_seconds == 10
        data = defaults.model_dump(mode="json", by_alias=True)
        assert data["idleCompactCheckIntervalSeconds"] == 10

class TestIdleScanThrottling:

    async def test_configured_idle_scan_interval_throttles_checks(self, tmp_path, monkeypatch):
        ticks = iter((1_000.0, 1_000.0, 1_009.999, 1_010.0))
        monkeypatch.setattr("nanobot.agent.loop.time", SimpleNamespace(time=time.time, monotonic=lambda: next(ticks)))
        config = Config.model_validate({
            "agents": {
                "defaults": {
                    "workspace": str(tmp_path),
                    "idleCompactCheckIntervalSeconds": 10,
                }
            }
        })
        provider = MagicMock()
        provider.get_default_model.return_value = "test-model"
        loop = AgentLoop.from_config(
            config,
            context_builder=ContextBuilder(config.workspace_path),
            tool_registry=ToolRegistry(),
            provider=provider,
        )
        loop.auto_compact.check_expired = AsyncMock()

        await loop._check_expired_sessions_if_due()
        loop.auto_compact.check_expired.assert_called_once()
        await loop._check_expired_sessions_if_due()
        loop.auto_compact.check_expired.assert_called_once()
        await loop._check_expired_sessions_if_due()

        assert loop.auto_compact.check_expired.call_count == 2

    async def test_zero_idle_scan_interval_checks_every_tick(self, tmp_path, monkeypatch):
        monkeypatch.setattr("nanobot.agent.loop.time", SimpleNamespace(time=time.time, monotonic=lambda: 1_000.0))
        loop = _make_loop(tmp_path)
        loop.auto_compact.check_expired = AsyncMock()

        await loop._check_expired_sessions_if_due()
        await loop._check_expired_sessions_if_due()

        assert loop.auto_compact.check_expired.call_count == 2


async def test_idle_scan_leaves_foreground_session_operations_runnable(tmp_path, monkeypatch):
    loop = _make_loop(tmp_path)
    state = loop.sessions.state
    store = loop.sessions._store
    session = await state.get("websocket:active")
    entered, release = threading.Event(), threading.Event()
    list_activity = store.list_session_activity

    def paused_scan():
        with store.transaction(write=False):
            rows = list_activity()
            entered.set()
            assert release.wait(10)
            return rows

    monkeypatch.setattr(store, "list_session_activity", paused_scan)

    async def foreground():
        version = await state.project_history(session.key, lambda history: history.session_version)
        assert version == (session.generation, session.revision)
        await state.get("cli:other")
        assert {row["key"] for row in await state.list_sessions()} == {session.key, "cli:other"}

    try:
        async with asyncio.TaskGroup() as tasks:
            tasks.create_task(loop.auto_compact.check_expired(loop.schedule_background, loop.runtime_for_session))
            try:
                assert await asyncio.to_thread(entered.wait, 3)
                work = tasks.create_task(foreground())
                done, _ = await asyncio.wait([work], timeout=3)
                assert work in done, "foreground operations waited for the background scan"
            finally:
                release.set()
    finally:
        await loop.aclose()


class TestAutoCompact:

    @pytest.mark.asyncio
    async def test_check_expired_only_archives_expired_sessions(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=10)
        s1 = loop.sessions.get_or_create("cli:expired")
        s1.add_message("user", "old")
        s1.updated_at = datetime.now() - timedelta(minutes=12)
        loop.sessions.save(s1)
        s2 = loop.sessions.get_or_create("cli:active")
        s2.add_message("user", "recent")
        loop.sessions.save(s2)

        loop.consolidator.compact_idle_session = _make_fake_compact(loop)
        await loop.auto_compact.check_expired(loop.schedule_background, loop.runtime_for_session)
        await _drain_background_tasks(loop)

        active_after = loop.sessions.get_or_create("cli:active")
        assert loop.sessions.get_or_create("cli:expired").last_archived == 1
        assert active_after.last_archived == 0
        assert len(active_after.messages) == 1
        assert active_after.messages[0]["content"] == "recent"
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_auto_compact_archives_full_tail_without_deleting_history(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6)
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        archived_messages = []
        loop.consolidator.compact_idle_session = _make_fake_compact(
            loop, track_archived=archived_messages,
        )

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        assert len(archived_messages) == 12
        session_after = loop.sessions.get_or_create("cli:test")
        assert len(session_after.messages) == 13
        assert session_after.messages[0]["content"] == "msg user 0"
        visible = session_after.get_history(max_messages=12)
        assert visible == []
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_auto_compact_replaces_entire_tool_turn(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 2, prefix="old")
        session.add_message("user", "record this")
        for i in range(8):
            _add_tool_turn(session, "recent", i)
        session.add_message("assistant", "done")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        session_after = loop.sessions.get_or_create("cli:test")
        assert session_after.messages[0]["content"] == "old user 0"
        visible = session_after.get_history(max_messages=len(session_after.messages))
        assert visible == []
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_auto_compact_stores_summary_in_cache_and_metadata(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="hello")
        last_active = datetime.now() - timedelta(minutes=20)
        session.updated_at = last_active
        loop.sessions.save(session)

        loop.consolidator.compact_idle_session = _make_fake_compact(
            loop, summary="User said hello.",
        )

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        entry = loop.auto_compact._summaries.get("cli:test")
        assert entry is not None
        assert entry["text"] == "User said hello."
        loop.sessions.invalidate("cli:test")
        session_after = loop.sessions.get_or_create("cli:test")
        meta = session_after.metadata.get("_last_summary")
        assert meta is not None
        assert meta["text"] == "User said hello."
        assert meta["last_active"] == last_active.isoformat()
        assert len(session_after.messages) == 13
        assert session_after.get_history(max_messages=12) == []
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_auto_compact_empty_session(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)

        loop.consolidator.compact_idle_session = _make_fake_compact(loop)

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        session_after = loop.sessions.get_or_create("cli:test")
        assert len(session_after.messages) == 0
        assert "cli:test" not in loop.auto_compact._summaries
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_auto_compact_respects_last_archived(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 14)
        session.last_archived = 18
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        archived_messages = []
        loop.consolidator.compact_idle_session = _make_fake_compact(
            loop, track_archived=archived_messages,
        )

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        assert len(archived_messages) == 10
        await loop.aclose()


class TestAutoCompactIdleDetection:

    @pytest.mark.asyncio
    async def test_no_auto_compact_when_ttl_disabled(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=0)
        session = loop.sessions.get_or_create("cli:test")
        session.add_message("user", "old message")
        session.updated_at = datetime.now() - timedelta(minutes=30)
        loop.sessions.save(session)

        msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="new msg")
        await loop._process_message(msg)

        session_after = loop.sessions.get_or_create("cli:test")
        assert any(m["content"] == "old message" for m in session_after.messages)
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_auto_compact_triggers_on_idle(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="old")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        archived_messages = []
        loop.consolidator.compact_idle_session = _make_fake_compact(
            loop, track_archived=archived_messages,
        )

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="new msg")
        await loop._process_message(msg)

        session_after = loop.sessions.get_or_create("cli:test")
        assert len(archived_messages) == 12
        assert any(m["content"] == "old user 0" for m in session_after.messages)
        assert not any(
            m["content"] == "old user 0"
            for m in session_after.get_history(max_messages=len(session_after.messages))
        )
        assert any(public_history_message(m)["content"] == "new msg" for m in session_after.messages)
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_no_auto_compact_when_active(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        session.add_message("user", "recent message")
        loop.sessions.save(session)

        msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="new msg")
        await loop._process_message(msg)

        session_after = loop.sessions.get_or_create("cli:test")
        assert any(m["content"] == "recent message" for m in session_after.messages)
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_auto_compact_does_not_affect_priority_commands(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        session.add_message("user", "old message")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        raw = "/stop"
        msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content=raw)
        ctx = CommandContext(msg=msg, session=session, key="cli:test", raw=raw, loop=loop)
        result = await loop.commands.dispatch_priority(ctx)
        assert result is not None
        assert message_text(result) == "Stopped."

        session_after = loop.sessions.get_or_create("cli:test")
        assert any(m["content"] == "old message" for m in session_after.messages)
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_auto_compact_with_slash_new(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        for i in range(4):
            session.add_message("user", f"msg{i}")
            session.add_message("assistant", f"resp{i}")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        loop.consolidator.compact_idle_session = _make_fake_compact(loop)

        msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="/new")
        response = await loop._process_message(msg)

        assert response is not None
        assert response.event.parts[0]["key"] == "new.done"

        session_after = loop.sessions.get_or_create("cli:test")
        assert len(session_after.messages) == 0
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_shortcut_command_persisted_with_command_flag(self, tmp_path):
        """Shortcut commands (e.g. /help) are persisted so WebUI can show them,
        but tagged with _command so they don't leak into LLM context."""
        loop = _make_loop(tmp_path)
        msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="/help")
        response = await loop._process_message(msg)

        assert response is not None
        session_after = loop.sessions.get_or_create("cli:test")
        assert len(session_after.messages) == 2
        assert session_after.messages[0]["role"] == "user"
        assert session_after.messages[0]["content"] == "/help"
        assert session_after.messages[0].get("_command") is True
        assert session_after.messages[1]["role"] == "assistant"
        assert session_after.messages[1].get("_command") is True
        assert AgentLoop._PENDING_USER_TURN_KEY not in session_after.metadata
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_shortcut_command_excluded_from_get_history(self, tmp_path):
        loop = _make_loop(tmp_path)
        session = loop.sessions.get_or_create("cli:test")
        session.add_message("user", "real question")
        session.add_message("assistant", "real answer")
        session.add_message("user", "/help", _command=True)
        session.add_message("assistant", "help text", _command=True)

        history = session.get_history()
        assert len(history) == 2
        assert all(m["content"] != "/help" for m in history)
        assert all(m["content"] != "help text" for m in history)
        await loop.aclose()


class TestAutoCompactSystemMessages:

    @pytest.mark.asyncio
    async def test_auto_compact_triggers_for_system_messages(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="old")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        loop.consolidator.compact_idle_session = _make_fake_compact(loop)

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        msg = InboundMessage(
            channel="system", sender_id="subagent", chat_id="cli:test",
            content="subagent result",
        )
        await loop._process_message(msg)

        session_after = loop.sessions.get_or_create("cli:test")
        assert any(m["content"] == "old user 0" for m in session_after.messages)
        assert not any(
            m["content"] == "old user 0"
            for m in session_after.get_history(max_messages=len(session_after.messages))
        )
        await loop.aclose()


class TestAutoCompactEdgeCases:

    @pytest.mark.asyncio
    async def test_auto_compact_with_nothing_summary(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="thanks")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        loop.provider.chat_stream_with_retry = AsyncMock(
            return_value=LLMResponse(content="(nothing)", tool_calls=[])
        )

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        session_after = loop.sessions.get_or_create("cli:test")
        assert len(session_after.messages) == 13
        assert session_after.get_history(max_messages=12) == []
        assert loop.auto_compact._summaries["cli:test"]["text"] == "(nothing)"
        assert session_after.metadata["_last_summary"]["text"] == "(nothing)"

        await loop.aclose()

    @pytest.mark.asyncio
    async def test_auto_compact_archive_failure_preserves_raw_history(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="important")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        loop.provider.chat_stream_with_retry = AsyncMock(side_effect=Exception("API down"))

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        session_after = loop.sessions.get_or_create("cli:test")
        assert session_after.messages == session.messages
        assert len(session_after.get_history()) == 12
        assert session_after.last_archived == 0
        assert "_last_summary" not in session_after.metadata

        await loop.aclose()

    @pytest.mark.asyncio
    async def test_auto_compact_preserves_runtime_checkpoint_before_check(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        session.metadata[AgentLoop._RUNTIME_CHECKPOINT_KEY] = {
            "assistant_message": {"role": "assistant", "content": "interrupted response"},
            "completed_tool_results": [],
            "pending_tool_calls": [],
        }
        session.add_message("user", "previous message")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        archived_messages = []
        loop.consolidator.compact_idle_session = _make_fake_compact(
            loop, track_archived=archived_messages,
        )

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="continue")
        await loop._process_message(msg)

        session_after = loop.sessions.get_or_create("cli:test")
        assert [message["content"] for message in archived_messages] == ["previous message"]
        assert any(m["content"] == "previous message" for m in session_after.messages)
        assert any(m["content"] == "interrupted response" for m in session_after.messages)

        await loop.aclose()


class TestAutoCompactIntegration:

    @pytest.mark.asyncio
    async def test_full_lifecycle(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        overview = (
            "IDLE_OVERVIEW_MARKER: User is learning English past tense. "
            "Example: 'I walked to the store yesterday.'"
        )

        session.add_message("user", "I'm learning English, teach me past tense")
        session.add_message("assistant", "Past tense is used for actions completed in the past...")
        session.add_message("user", "Give me an example")
        session.add_message("assistant", '"I walked to the store yesterday."')
        session.add_message("user", "Give me another example")
        session.add_message("assistant", '"She visited Paris last year."')
        session.add_message("user", "Quiz me")
        session.add_message("assistant", "What is the past tense of go?")
        session.add_message("user", "I think it is went")
        session.add_message("assistant", "Correct.")
        loop.sessions.save(session)

        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        loop.provider.chat_stream_with_retry = AsyncMock(
            return_value=LLMResponse(
                content=overview,
                tool_calls=[],
            )
        )
        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        msg = InboundMessage(
            channel="cli", sender_id="user", chat_id="test",
            content="Let's continue, teach me present perfect",
        )
        response = await loop._process_message(msg)

        session_after = loop.sessions.get_or_create("cli:test")
        resumed_system_prompt = loop.provider.chat_stream_with_retry.await_args_list[-1].kwargs[
            "messages"
        ][0]["content"]

        assert any(
            "past tense is used" in str(m.get("content", "")).lower()
            for m in session_after.messages
        )
        assert not any(
            "past tense is used" in str(m.get("content", "")).lower()
            for m in session_after.get_history(max_messages=len(session_after.messages))
        )

        assert not any(
            "[Resumed Session]" in str(m.get("content", "")) for m in session_after.messages
        )
        assert resumed_system_prompt.count(overview) == 1
        assert not any(
            "[/Runtime Context]" in str(public_history_message(m).get("content", ""))
            for m in session_after.messages
        )

        assert "cli:test" not in loop.auto_compact._summaries

        assert response is not None

        await loop.aclose()

    @pytest.mark.asyncio
    async def test_runtime_context_markers_hidden_for_multi_paragraph_turn(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        session.add_message("user", "old message")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        loop.consolidator.compact_idle_session = _make_fake_compact(loop)

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        msg = InboundMessage(
            channel="cli", sender_id="user", chat_id="test",
            content="Paragraph one\n\nParagraph two\n\nParagraph three",
        )
        await loop._process_message(msg)

        session_after = loop.sessions.get_or_create("cli:test")
        assert any(m.get("content") == "old message" for m in session_after.messages)
        for persisted in session_after.messages:
            content = str(public_history_message(persisted).get("content", ""))
            assert "[Runtime Context" not in content
            assert "[/Runtime Context]" not in content
        await loop.aclose()


class TestProactiveAutoCompact:

    @staticmethod
    async def _run_check_expired(loop, active_session_keys=()):
        """Helper: run check_expired via callback and wait for background tasks."""
        await loop.auto_compact.check_expired(
            loop.schedule_background,
            loop.runtime_for_session,
            active_session_keys=active_session_keys,
        )
        await _drain_background_tasks(loop)

    @pytest.mark.asyncio
    async def test_idle_tick_survives_session_removed_during_listing(
        self,
        tmp_path,
        monkeypatch,
    ):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        removed = loop.sessions.get_or_create("cli:removed")
        removed.add_message("user", "remove me")
        loop.sessions.save(removed)
        healthy = loop.sessions.get_or_create("cli:healthy")
        healthy.add_message("user", "keep me")
        loop.sessions.save(healthy)

        original_list = loop.sessions.state.list_session_activity

        async def delete_after_listing():
            rows = await original_list()
            await loop.sessions.state.delete(removed.key)
            return rows

        monkeypatch.setattr(loop.sessions.state, "list_session_activity", delete_after_listing)

        async def idle_once():
            loop._running = False
            raise asyncio.TimeoutError

        monkeypatch.setattr(loop.bus, "consume_inbound", idle_once)

        await loop.run()
        await _drain_background_tasks(loop)

        assert [row["key"] for row in loop.sessions.list_sessions()] == ["cli:healthy"]

    @pytest.mark.asyncio
    async def test_no_check_when_ttl_disabled(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=0)
        session = loop.sessions.get_or_create("cli:test")
        session.add_message("user", "old message")
        session.updated_at = datetime.now() - timedelta(minutes=30)
        loop.sessions.save(session)

        await self._run_check_expired(loop)

        session_after = loop.sessions.get_or_create("cli:test")
        assert session_after.last_archived == 0
        assert len(session_after.messages) == 1
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_proactive_archive_on_idle_tick(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 5, prefix="old")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        archived_messages = []
        loop.consolidator.compact_idle_session = _make_fake_compact(
            loop, summary="User chatted about old things.", track_archived=archived_messages,
        )

        await self._run_check_expired(loop)

        session_after = loop.sessions.get_or_create("cli:test")
        assert len(session_after.messages) == 11
        assert session_after.get_history(max_messages=10) == []
        assert len(archived_messages) == 10
        entry = loop.auto_compact._summaries.get("cli:test")
        assert entry is not None
        assert entry["text"] == "User chatted about old things."
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_proactive_archive_skips_dream_sessions(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("dream:20260602-155256")
        _add_turns(session, 6, prefix="dream")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        _fake_compact = _make_fake_compact(loop)
        loop.consolidator.compact_idle_session = _fake_compact

        await self._run_check_expired(loop)

        session_after = loop.sessions.get_or_create("dream:20260602-155256")
        assert len(session_after.messages) == 12
        assert _fake_compact.state["count"] == 0
        assert "dream:20260602-155256" not in loop.auto_compact._archiving
        assert "dream:20260602-155256" not in loop.auto_compact._summaries
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_no_duplicate_archive(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="old")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        archive_count = 0
        started = asyncio.Event()
        block_forever = asyncio.Event()

        async def _slow_compact(key, *, runtime, **_kwargs):
            nonlocal archive_count
            archive_count += 1
            started.set()
            await block_forever.wait()
            return "Summary."

        loop.consolidator.compact_idle_session = _slow_compact

        await loop.auto_compact.check_expired(loop.schedule_background, loop.runtime_for_session)
        await started.wait()
        assert archive_count == 1

        await loop.auto_compact.check_expired(loop.schedule_background, loop.runtime_for_session)
        assert archive_count == 1

        block_forever.set()
        await _drain_background_tasks(loop)
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_proactive_archive_error_does_not_block(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="old")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        async def _failing_compact(key, *, runtime, **_kwargs):
            raise RuntimeError("LLM down")

        loop.consolidator.compact_idle_session = _failing_compact

        await self._run_check_expired(loop)

        assert "cli:test" not in loop.auto_compact._archiving
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_proactive_archive_skips_empty_sessions(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        loop.consolidator.compact_idle_session = _make_fake_compact(loop)

        await self._run_check_expired(loop)

        assert "cli:test" not in loop.auto_compact._summaries
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_archive_after_active_task_completes(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="old")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        _fake_compact = _make_fake_compact(loop)
        loop.consolidator.compact_idle_session = _fake_compact

        await self._run_check_expired(loop, active_session_keys={"cli:test"})
        assert _fake_compact.state["count"] == 0
        assert len(loop.sessions.get_or_create("cli:test").messages) == 12

        await self._run_check_expired(loop)
        assert _fake_compact.state["count"] == 1
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_partial_active_set_only_archives_inactive_expired(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        s1 = loop.sessions.get_or_create("cli:expired_idle")
        _add_turns(s1, 6, prefix="old_a")
        s1.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(s1)
        s2 = loop.sessions.get_or_create("cli:expired_active")
        _add_turns(s2, 6, prefix="old_b")
        s2.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(s2)
        s3 = loop.sessions.get_or_create("cli:recent")
        s3.add_message("user", "recent")
        loop.sessions.save(s3)

        _fake_compact = _make_fake_compact(loop)
        loop.consolidator.compact_idle_session = _fake_compact

        await self._run_check_expired(loop, active_session_keys={"cli:expired_active"})

        assert _fake_compact.state["count"] == 1
        s1_after = loop.sessions.get_or_create("cli:expired_idle")
        assert len(s1_after.messages) == 13
        assert s1_after.get_history(max_messages=12) == []
        s2_after = loop.sessions.get_or_create("cli:expired_active")
        assert len(s2_after.messages) == 12
        s3_after = loop.sessions.get_or_create("cli:recent")
        assert len(s3_after.messages) == 1
        await loop.aclose()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("command_tail", [False, True])
    async def test_no_reschedule_after_successful_archive(self, tmp_path, monkeypatch, command_tail):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 5, prefix="old")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        _fake_compact = _make_fake_compact(loop)
        loop.consolidator.compact_idle_session = _fake_compact

        try:
            await self._run_check_expired(loop)
            assert _fake_compact.state["count"] == 1

            if command_tail:
                session = await loop.sessions.state.get(session.key)
                session.add_message("user", "/status", _command=True)
                session.add_message("assistant", "Ready.", _command=True)
                session.updated_at = datetime.now() - timedelta(minutes=20)
                await loop.sessions.state.finish_turn(session)

            await loop.sessions.state.discard(session.key)
            with monkeypatch.context() as patch:
                patch.setattr(loop.sessions.state, "get", AsyncMock(side_effect=AssertionError(
                    "an idle scan must not load an already-archived transcript",
                )))
                await self._run_check_expired(loop)
            assert _fake_compact.state["count"] == 1

            session = await loop.sessions.state.get(session.key)
            session.add_message("user", "Another topic.")
            session.updated_at = datetime.now() - timedelta(minutes=20)
            await loop.sessions.state.finish_turn(session)
            await self._run_check_expired(loop)
            assert _fake_compact.state["count"] == 2
        finally:
            await loop.aclose()

    @pytest.mark.asyncio
    async def test_empty_session_does_not_schedule_idle_compact(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        _fake_compact = _make_fake_compact(loop)
        loop.consolidator.compact_idle_session = _fake_compact

        await self._run_check_expired(loop)
        assert _fake_compact.state["count"] == 0
        assert "cli:test" not in loop.auto_compact._summaries

        await self._run_check_expired(loop)
        assert _fake_compact.state["count"] == 0
        assert "cli:test" not in loop.auto_compact._summaries
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_session_can_be_compacted_again_after_new_messages(self, tmp_path, monkeypatch):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 5, prefix="first")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        _fake_compact = _make_fake_compact(loop)
        loop.consolidator.compact_idle_session = _fake_compact

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())
        assert _fake_compact.state["count"] == 1

        msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="second topic")
        await loop._process_message(msg)

        monkeypatch.setattr("nanobot.agent.autocompact.datetime", SimpleNamespace(
            now=lambda: datetime.now() + timedelta(minutes=20),
            fromisoformat=datetime.fromisoformat,
        ))
        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())
        assert _fake_compact.state["count"] == 2
        await loop.aclose()


class TestSummaryPersistence:

    @pytest.mark.asyncio
    async def test_summary_recovered_after_restart(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="hello")
        last_active = datetime.now() - timedelta(minutes=20)
        session.updated_at = last_active
        loop.sessions.save(session)

        loop.consolidator.compact_idle_session = _make_fake_compact(
            loop, summary="User said hello.",
        )

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        loop.auto_compact._summaries.clear()
        loop.sessions.invalidate("cli:test")

        reloaded = loop.sessions.get_or_create("cli:test")
        assert len(reloaded.messages) == 13
        assert reloaded.get_history(max_messages=12) == []
        _, summary = await loop.auto_compact.prepare_session(reloaded, "cli:test")

        assert summary is not None
        assert summary["text"] == "User said hello."
        assert "_last_summary" in reloaded.metadata
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_metadata_persists_for_restart(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="hello")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        loop.consolidator.compact_idle_session = _make_fake_compact(loop)

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        loop.auto_compact._summaries.clear()
        loop.sessions.invalidate("cli:test")
        reloaded = loop.sessions.get_or_create("cli:test")

        _, summary = await loop.auto_compact.prepare_session(reloaded, "cli:test")
        assert summary is not None
        _, summary2 = await loop.auto_compact.prepare_session(reloaded, "cli:test")
        assert summary2 is not None
        assert summary2["text"] == "Summary."
        assert "_last_summary" in reloaded.metadata
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_inmemory_summary_preserves_metadata_for_restart(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="hello")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        loop.consolidator.compact_idle_session = _make_fake_compact(loop)

        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        assert "cli:test" in loop.auto_compact._summaries
        loop.sessions.invalidate("cli:test")
        reloaded = loop.sessions.get_or_create("cli:test")
        assert "_last_summary" in reloaded.metadata

        _, summary = await loop.auto_compact.prepare_session(reloaded, "cli:test")
        assert summary is not None
        assert "_last_summary" in reloaded.metadata
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_new_summary_overrides_old(self, tmp_path, monkeypatch):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="hello")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        loop.consolidator.compact_idle_session = _make_fake_compact(
            loop, summary="First summary.",
        )
        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        _, summary1 = await loop.auto_compact.prepare_session(
            loop.sessions.get_or_create("cli:test"), "cli:test"
        )
        assert summary1 is not None
        assert summary1["text"] == "First summary."
        assert "cli:test" not in loop.auto_compact._summaries

        session = await loop.sessions.state.get("cli:test")
        _add_turns(session, 4, prefix="world")
        await loop.sessions.state.finish_turn(session)

        loop.consolidator.compact_idle_session = _make_fake_compact(
            loop, summary="Second summary.",
        )
        monkeypatch.setattr("nanobot.agent.autocompact.datetime", SimpleNamespace(
            now=lambda: datetime.now() + timedelta(minutes=20),
            fromisoformat=datetime.fromisoformat,
        ))
        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        assert "cli:test" in loop.auto_compact._summaries

        reloaded = loop.sessions.get_or_create("cli:test")
        _, summary2 = await loop.auto_compact.prepare_session(reloaded, "cli:test")
        assert summary2 is not None
        assert summary2["text"] == "Second summary."
        await loop.aclose()

    @pytest.mark.asyncio
    async def test_new_command_clears_last_summary(self, tmp_path):
        loop = _make_loop(tmp_path, session_ttl_minutes=15)
        session = loop.sessions.get_or_create("cli:test")
        _add_turns(session, 6, prefix="hello")
        session.updated_at = datetime.now() - timedelta(minutes=20)
        loop.sessions.save(session)

        loop.consolidator.compact_idle_session = _make_fake_compact(
            loop, summary="Old summary.",
        )
        await loop.auto_compact._archive("cli:test", runtime=loop.llm_runtime())

        reloaded = loop.sessions.get_or_create("cli:test")
        assert "_last_summary" in reloaded.metadata

        await loop.sessions.state.reset(reloaded.key)

        fresh = loop.sessions.get_or_create("cli:test")
        assert "_last_summary" not in fresh.metadata
        await loop.aclose()


@pytest.mark.parametrize("ordering", ["scan_during_turn", "archive_queued_before_turn"])
async def test_idle_compaction_rechecks_settled_activity(tmp_path, monkeypatch, ordering):
    monkeypatch.setattr("nanobot.config.home._home_path", tmp_path / "home")
    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")
    now = [datetime.now()]

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now[0] if tz is None else now[0].replace(tzinfo=tz)

    # The scanner and settled-turn/summary writers must share the same clock.
    for module in ("nanobot.agent.autocompact", "nanobot.agent.loop", "nanobot.session.manager"):
        monkeypatch.setattr(f"{module}.datetime", Clock)
    loop = _make_loop(tmp_path / "workspace")
    key = HEARTBEAT_SESSION_KEY
    session = loop.sessions.get_or_create(key)
    _add_turns(session, 2)
    session.updated_at = now[0] - timedelta(minutes=20)
    loop.sessions.save(session)
    entered, release, settled = asyncio.Event(), asyncio.Event(), asyncio.Event()
    archived = []
    other_responses = []

    async def respond(**_kwargs):
        request = current_request_context()
        if request is not None and request.session_key == key:
            entered.set()
            await release.wait()
        return LLMResponse(content="completed reply", tool_calls=[])

    async def archive(captured, **_kwargs):
        if captured.key == key:
            archived.append([message.get("content") for message in captured.messages])
        return "Idle summary."

    async def finish_turn():
        try:
            await asyncio.wait_for(entered.wait(), 5)
            now[0] += timedelta(minutes=20)
            async with asyncio.timeout(5):
                if ordering == "scan_during_turn":
                    loop._next_idle_compact_check_at = 0
                    await loop._check_expired_sessions_if_due()
                other_responses.append(await loop.process_direct("other input", session_key="cli:other"))
                assert archived == []
        finally:
            release.set()
        await asyncio.wait_for(settled.wait(), 5)

    loop.provider.chat_stream_with_retry.side_effect = respond
    loop.consolidator.archive_session = archive
    try:
        if ordering == "archive_queued_before_turn":
            loop._next_idle_compact_check_at = 0
            await loop._check_expired_sessions_if_due()
            assert key in loop.auto_compact._archiving
        # Each phase owns its watchdog; the held turn intentionally waits for
        # another session. A phase failure cancels the inline turn through the group.
        async with asyncio.TaskGroup() as tasks:
            tasks.create_task(finish_turn())
            # Await inline so admission still precedes the queued archive task.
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
        assert len(archived) == 1
        assert "completed reply" in archived[0]
        saved = await loop.sessions.state.get(key)
        assert saved.metadata["_last_summary"]["text"] == "Idle summary."
        assert key not in loop.auto_compact._archiving
    finally:
        release.set()
        await asyncio.wait_for(loop.aclose(), 10)
