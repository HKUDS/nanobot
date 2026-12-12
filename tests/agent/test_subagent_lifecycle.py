import asyncio
import time
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from nanobot.agent import SubagentManager
from nanobot.agent.hook import AgentHookContext
from nanobot.agent.memory import Consolidator
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.subagent import (
    SubagentStatus,
    _SubagentHook,
)
from nanobot.agent.tools.context import current_request_context
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import GenerationSettings, LLMProvider, LLMUsage
from nanobot.utils.llm_runtime import LLMRuntime


def _manager(tmp_path: Path, **kw) -> SubagentManager:
    defaults = dict(
        workspace=tmp_path,
        bus=MessageBus(),
        max_tool_result_chars=16_000,
        consolidator=MagicMock(spec=Consolidator),
    )
    defaults.update(kw)
    return SubagentManager(**defaults)


def _runtime(*, model: str = "test-model", temperature: float = 0.1) -> LLMRuntime:
    provider = MagicMock(spec=LLMProvider)
    provider.generation = GenerationSettings(temperature=temperature, max_tokens=4096)
    return LLMRuntime.capture(
        provider,
        model,
        context_window_tokens=128_000,
    )


def _make_hook_context(**overrides) -> AgentHookContext:
    defaults = dict(
        iteration=1,
        tool_calls=[],
        tool_events=[],
        messages=[],
        usage=None,
        error=None,
        stop_reason="completed",
        final_content="ok",
    )
    defaults.update(overrides)
    return AgentHookContext(**defaults)


async def _drain_subagent_tasks(sm: SubagentManager) -> None:
    tasks = list(sm._running_tasks.values())
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
    await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_close_cancels_tasks_before_closing_exec_sessions(tmp_path):
    sm = _manager(tmp_path)
    entered = asyncio.Event()

    async def run(spec):
        entered.set()
        await asyncio.Event().wait()

    sm.runner.run = run
    await sm.spawn("task", runtime=_runtime())
    task = next(iter(sm._running_tasks.values()))
    await entered.wait()

    async def close_exec_sessions() -> int:
        assert task.done()
        return 0

    sm._exec_session_manager.close_all = AsyncMock(side_effect=close_exec_sessions)

    await sm.close()

    assert task.cancelled()
    sm._exec_session_manager.close_all.assert_awaited_once()


class TestSubagentStatus:
    @pytest.mark.asyncio
    async def test_defaults_and_hook_updates(self):
        status = SubagentStatus(
            task_id="abc",
            label="test",
            task_description="do stuff",
            started_at=time.monotonic(),
        )
        assert status.phase == "queued"
        assert status.state == "queued"
        assert status.iteration == 0
        assert status.tool_events == []
        assert status.usage is None
        assert status.stop_reason is None
        assert status.error is None

        hook = _SubagentHook(status)
        ctx = _make_hook_context(
            iteration=3,
            tool_events=[{"name": "read_file", "status": "ok", "detail": ""}],
            usage=LLMUsage.reported(input_tokens=100, output_tokens=50),
        )
        await hook.after_iteration(ctx)
        assert status.iteration == 3
        assert len(status.tool_events) == 1
        assert status.tool_events[0]["name"] == "read_file"
        assert status.usage == LLMUsage.reported(input_tokens=100, output_tokens=50)

        err_status = SubagentStatus(
            task_id="t1",
            label="test",
            task_description="do",
            started_at=time.monotonic(),
        )
        await _SubagentHook(err_status).after_iteration(
            _make_hook_context(error="something broke")
        )
        assert err_status.error == "something broke"


class TestLegacyCompatibility:
    @pytest.mark.asyncio
    async def test_legacy_constructors_set_provider_and_explicit_runtime_requirement(self, tmp_path):
        # Exported legacy positional constructor still works with deprecation warning.
        pos_dir = tmp_path / "positional"
        pos_dir.mkdir()
        provider = MagicMock(spec=LLMProvider)
        provider.generation = GenerationSettings(temperature=0.2, max_tokens=2048)
        with pytest.warns(DeprecationWarning, match="provider"):
            sm_pos = SubagentManager(
                provider,
                pos_dir,
                MessageBus(),
                16_000,
                "legacy-model",
                consolidator=MagicMock(spec=Consolidator),
            )
        assert sm_pos.workspace == pos_dir
        assert sm_pos.settings_store.current.max_tool_result_chars == 16_000

        # Legacy keyword constructor captures runtime at spawn admission time.
        kw_dir = tmp_path / "keyword"
        kw_dir.mkdir()
        kw_provider = MagicMock(spec=LLMProvider)
        kw_provider.generation = GenerationSettings(temperature=0.2, max_tokens=2048)
        with pytest.warns(DeprecationWarning, match="provider"):
            sm_kw = SubagentManager(
                provider=kw_provider,
                workspace=kw_dir,
                bus=MessageBus(),
                max_tool_result_chars=16_000,
                model="legacy-model",
                consolidator=MagicMock(spec=Consolidator),
            )
        sm_kw.runner.run = AsyncMock(
            return_value=AgentRunResult(
                final_content="done", messages=[], stop_reason="completed"
            )
        )
        kw_provider.generation = GenerationSettings(temperature=0.8, max_tokens=512)
        with pytest.warns(DeprecationWarning, match="runtime"):
            await sm_kw.spawn("legacy task")
        await _drain_subagent_tasks(sm_kw)
        kw_runtime = sm_kw.runner.run.await_args.args[0].runtime
        assert kw_runtime.provider is kw_provider
        assert kw_runtime.model == "legacy-model"
        assert kw_runtime.generation == GenerationSettings(0.8, 512, None)

        # set_provider supports future legacy spawns with deprecation warnings.
        set_dir = tmp_path / "set_provider"
        set_dir.mkdir()
        sm_set = _manager(set_dir)
        replacement_provider = MagicMock(spec=LLMProvider)
        replacement_provider.generation = GenerationSettings(temperature=0.3, max_tokens=1024)
        with pytest.warns(DeprecationWarning, match="set_provider"):
            sm_set.set_provider(replacement_provider, "replacement-model")
        sm_set.runner.run = AsyncMock(
            return_value=AgentRunResult(
                final_content="done", messages=[], stop_reason="completed"
            )
        )
        with pytest.warns(DeprecationWarning, match="runtime"):
            await sm_set.spawn("legacy task")
        await _drain_subagent_tasks(sm_set)
        set_runtime = sm_set.runner.run.await_args.args[0].runtime
        assert set_runtime.provider is replacement_provider
        assert set_runtime.model == "replacement-model"

        # New constructor requires an explicit runtime argument on spawn.
        new_dir = tmp_path / "explicit_runtime"
        new_dir.mkdir()
        sm_new = _manager(new_dir)
        with pytest.raises(TypeError, match="runtime"):
            await sm_new.spawn("task")


class TestSpawn:
    @pytest.mark.asyncio
    async def test_spawn_registers_tasks_statuses_labels_and_retains_terminal_state(self, tmp_path):
        # Default session owner ("cli:direct"), return value, initial status, and post-drain cleanup.
        default_dir = tmp_path / "default_owner"
        default_dir.mkdir()
        sm_default = _manager(default_dir)
        block_default = asyncio.Event()

        async def _slow_default(spec):
            await block_default.wait()
            return AgentRunResult(final_content="done", messages=[], stop_reason="completed")

        sm_default.runner.run = _slow_default
        assert not sm_default.runtime_statuses()
        result = await sm_default.spawn("my task", runtime=_runtime())
        assert "started" in result
        assert "id:" in result
        statuses = sm_default.runtime_statuses()
        assert len(statuses) == 1
        assert next(iter(statuses.values())).task_description == "my task"
        assert len(sm_default.statuses_for_session("cli:direct")) == 1
        assert len(sm_default._running_tasks) == 1

        block_default.set()
        await _drain_subagent_tasks(sm_default)
        assert len(sm_default._running_tasks) == 0
        assert [s.state for s in sm_default.statuses_for_session("cli:direct").values()] == ["done"]

        # Explicit session key registration, truncated default label, custom label, and cleanup.
        session_dir = tmp_path / "explicit_session"
        session_dir.mkdir()
        sm_sess = _manager(session_dir)
        block_sess = asyncio.Event()

        async def _slow_sess(spec):
            await block_sess.wait()
            return AgentRunResult(final_content="done", messages=[], stop_reason="completed")

        sm_sess.runner.run = _slow_sess
        long_label_source = "A" * 50
        await sm_sess.spawn(long_label_source, runtime=_runtime(), session_key="s1")
        assert len(sm_sess._running_tasks) == 1
        assert len(sm_sess.statuses_for_session("s1")) == 1
        first_status = next(iter(sm_sess.runtime_statuses().values()))
        assert first_status.label == long_label_source[:30] + "..."

        await sm_sess.spawn(
            "task", runtime=_runtime(), label="Custom Label", session_key="s1"
        )
        assert len(sm_sess._running_tasks) == 2
        assert "Custom Label" in {s.label for s in sm_sess.runtime_statuses().values()}

        block_sess.set()
        await _drain_subagent_tasks(sm_sess)
        assert len(sm_sess._running_tasks) == 0
        assert [s.state for s in sm_sess.statuses_for_session("s1").values()] == ["done", "done"]

    @pytest.mark.asyncio
    async def test_runtime_is_captured_before_background_task_starts(self, tmp_path):
        sm = _manager(tmp_path)
        runtime = _runtime(temperature=0.2)
        entered = asyncio.Event()
        release = asyncio.Event()
        seen: dict[str, object] = {}

        async def observe(spec):
            seen["spec_runtime"] = spec.runtime
            request_ctx = current_request_context()
            seen["context_runtime"] = request_ctx.runtime if request_ctx else None
            entered.set()
            await release.wait()
            return AgentRunResult(
                final_content="done",
                messages=[],
                stop_reason="completed",
            )

        sm.runner.run = observe
        await sm.spawn("task", runtime=runtime, session_key="s1")
        runtime.provider.generation = GenerationSettings(
            temperature=0.9,
            max_tokens=128,
        )
        await asyncio.wait_for(entered.wait(), timeout=1)

        assert seen["spec_runtime"] is runtime
        assert seen["context_runtime"] is runtime
        assert runtime.generation.temperature == 0.2

        release.set()
        await _drain_subagent_tasks(sm)


class TestRunSubagent:
    @pytest.mark.asyncio
    async def test_run_success_and_exception_lifecycle(self, tmp_path):
        # Successful execution announces "ok" and updates status to done/completed.
        ok_dir = tmp_path / "success"
        ok_dir.mkdir()
        sm_ok = _manager(ok_dir)
        sm_ok.runner.run = AsyncMock(
            return_value=AgentRunResult(
                final_content="Task done!", messages=[], stop_reason="completed"
            )
        )
        with patch.object(sm_ok, "_announce_result", new_callable=AsyncMock) as mock_announce:
            await sm_ok.spawn(
                task="do task",
                label="label",
                origin_channel="cli",
                origin_chat_id="direct",
                runtime=_runtime(),
            )
            await asyncio.gather(*sm_ok._running_tasks.values(), return_exceptions=True)
            mock_announce.assert_called_once()
            assert mock_announce.call_args.args[-2] == "ok"
            status = next(iter(sm_ok.runtime_statuses().values()))
            assert status.phase == "done"
            assert status.stop_reason == "completed"

        # Failed execution announces "error" and records phase/error on status.
        err_dir = tmp_path / "error"
        err_dir.mkdir()
        sm_err = _manager(err_dir)
        sm_err.runner.run = AsyncMock(side_effect=RuntimeError("LLM down"))
        with patch.object(sm_err, "_announce_result", new_callable=AsyncMock) as mock_announce:
            await sm_err.spawn(
                task="do task",
                label="label",
                origin_channel="cli",
                origin_chat_id="direct",
                runtime=_runtime(),
            )
            await asyncio.gather(*sm_err._running_tasks.values(), return_exceptions=True)
            status = next(iter(sm_err.runtime_statuses().values()))
            assert status.phase == "error"
            assert "LLM down" in status.error
            assert mock_announce.call_args.args[-2] == "error"


class TestAnnounceResult:
    @pytest.mark.asyncio
    async def test_announce_result_routing_metadata_and_status_text(self, tmp_path):
        sm = _manager(tmp_path)
        published = []
        sm.bus.publish_inbound = AsyncMock(side_effect=lambda msg: published.append(msg))

        # Standard ok announcement with origin_message_id.
        await sm._announce_result(
            "t1",
            "label",
            "task",
            "result text",
            {"channel": "cli", "chat_id": "direct"},
            "ok",
            origin_message_id="msg-123",
        )
        assert len(published) == 1
        ok_msg = published[-1]
        assert ok_msg.channel == "system"
        assert ok_msg.sender_id == "subagent"
        assert ok_msg.metadata["injected_event"] == "subagent_result"
        assert ok_msg.metadata["subagent_task_id"] == "t1"
        assert ok_msg.metadata["origin_message_id"] == "msg-123"
        assert "completed successfully" in ok_msg.content

        # Explicit session_key override.
        await sm._announce_result(
            "t2",
            "label",
            "task",
            "result",
            {"channel": "telegram", "chat_id": "123", "session_key": "s1"},
            "ok",
        )
        assert published[-1].session_key_override == "s1"

        # Fallback session_key override from channel + chat_id.
        await sm._announce_result(
            "t3",
            "label",
            "task",
            "result",
            {"channel": "telegram", "chat_id": "123"},
            "ok",
        )
        assert published[-1].session_key_override == "telegram:123"

        # Error status text.
        await sm._announce_result(
            "t4",
            "label",
            "task",
            "error details",
            {"channel": "cli", "chat_id": "direct"},
            "error",
        )
        assert "failed" in published[-1].content


class TestCancelBySession:
    @pytest.mark.asyncio
    async def test_cancel_by_session_running_missing_and_completed(self, tmp_path):
        sm = _manager(tmp_path)
        assert await sm.cancel_by_session("nonexistent") == 0

        # Running tasks in a session are cancelled and counted.
        block = asyncio.Event()

        async def _slow_run(spec):
            await block.wait()
            return AgentRunResult(final_content="done", messages=[], stop_reason="completed")

        sm.runner.run = _slow_run
        runtime = _runtime()
        await sm.spawn("task1", runtime=runtime, session_key="s1")
        await sm.spawn("task2", runtime=runtime, session_key="s1")
        assert len(sm.statuses_for_session("s1")) == 2

        assert await sm.cancel_by_session("s1") == 2
        block.set()
        await _drain_subagent_tasks(sm)

        # Already completed tasks are not counted by subsequent cancellation.
        done_dir = tmp_path / "already_done"
        done_dir.mkdir()
        sm_done = _manager(done_dir)
        sm_done.runner.run = AsyncMock(
            return_value=AgentRunResult(
                final_content="done", messages=[], stop_reason="completed"
            )
        )
        await sm_done.spawn("task1", runtime=_runtime(), session_key="s1")
        await _drain_subagent_tasks(sm_done)
        assert await sm_done.cancel_by_session("s1") == 0

    @pytest.mark.asyncio
    async def test_cancels_active_and_queued_tasks(self, tmp_path):
        sm = _manager(tmp_path, max_concurrent_subagents=1)
        active_entered = asyncio.Event()
        queued_entered = asyncio.Event()

        async def _blocked_run(spec):
            task = spec.initial_messages[-1]["content"]
            if task == "active":
                active_entered.set()
            else:
                queued_entered.set()
            await asyncio.Event().wait()

        sm.runner.run = _blocked_run
        runtime = _runtime()
        await sm.spawn("active", runtime=runtime, session_key="s1")
        await asyncio.wait_for(active_entered.wait(), timeout=1.0)
        await sm.spawn("queued", runtime=runtime, session_key="s1")
        await asyncio.sleep(0)

        assert not queued_entered.is_set()
        assert await sm.cancel_by_session("s1") == 2
        await asyncio.sleep(0)

        assert not queued_entered.is_set()
        assert sm._running_tasks == {}
        assert [s.state for s in sm.statuses_for_session("s1").values()] == [
            "cancelled",
            "cancelled",
        ]


class TestRunningCounts:
    @pytest.mark.asyncio
    async def test_running_counts_global_and_by_session(self, tmp_path):
        sm = _manager(tmp_path)
        assert sm.get_running_count() == 0
        assert sm.get_running_count_by_session("nonexistent") == 0

        block = asyncio.Event()

        async def _slow_run(spec):
            await block.wait()
            return AgentRunResult(final_content="done", messages=[], stop_reason="completed")

        sm.runner.run = _slow_run
        runtime = _runtime()
        await sm.spawn("t1", runtime=runtime, session_key="s1")
        await sm.spawn("t2", runtime=runtime, session_key="s1")
        assert sm.get_running_count() == 2
        assert sm.get_running_count_by_session("s1") == 2

        block.set()
        await _drain_subagent_tasks(sm)
        assert sm.get_running_count() == 0


@pytest.mark.asyncio
async def test_cancel_during_finish_and_failing_cleanup_persists_terminal_status(tmp_path, monkeypatch):
    from nanobot.session.manager import SessionManager

    # 1. _cancel_task() resuming while _run_subagent() is inside _finish() must not strand state='stopping'.
    c1 = tmp_path / "cancel_in_finish"
    c1.mkdir()
    sessions1 = SessionManager(c1)
    owner = "websocket:owner"
    await sessions1.state.get(owner)
    sm1 = _manager(c1, session_manager=sessions1)
    run_entered = asyncio.Event()
    stopping_saving = asyncio.Event()
    release_stopping_save = asyncio.Event()
    in_save_transcript = asyncio.Event()
    release_save_transcript = asyncio.Event()

    async def run_and_observe_stopping(spec):
        run_entered.set()
        await stopping_saving.wait()
        # Triggers record.raise_if_stopping() while _cancel_task() is suspended in _save_status().
        await spec.checkpoint_callback({"phase": "thinking", "iteration": 1})
        return AgentRunResult(final_content="done", messages=[], stop_reason="completed")

    orig_save_status = sm1._save_status
    orig_save_transcript = sm1._save_transcript

    async def gated_save_status(status):
        is_stopping = status.state == "stopping" and not stopping_saving.is_set()
        await orig_save_status(status)
        if is_stopping:
            stopping_saving.set()
            await release_stopping_save.wait()

    async def gated_save_transcript(record):
        in_save_transcript.set()
        release_stopping_save.set()
        await release_save_transcript.wait()
        await orig_save_transcript(record)

    sm1.runner.run = run_and_observe_stopping
    with monkeypatch.context() as mp:
        mp.setattr(sm1, "_save_status", gated_save_status)
        mp.setattr(sm1, "_save_transcript", gated_save_transcript)
        try:
            await sm1.spawn("task", runtime=_runtime(), session_key=owner)
            task_id = next(iter(sm1._tasks))
            await asyncio.wait_for(run_entered.wait(), timeout=2)

            cancel_call = asyncio.create_task(sm1.cancel(task_id, owner))
            await asyncio.wait_for(in_save_transcript.wait(), timeout=2)
            # Let _cancel_task() resume and reach line 435 while _run_subagent() is in _save_transcript().
            await asyncio.sleep(0.05)
            release_save_transcript.set()
            status = await asyncio.wait_for(cancel_call, timeout=3)
            await _drain_subagent_tasks(sm1)

            assert status.state == "cancelled"
            assert sm1.check(task_id, owner).state == "cancelled"
            assert task_id in sm1._terminal_statuses
            persisted = sm1.sessions.status(task_id, owner)
            assert persisted is not None and persisted.state == "cancelled"
        finally:
            release_stopping_save.set()
            release_save_transcript.set()
            await sm1.close()
            await sessions1.state.aclose()

    # 2. External cancellation during slow failing exec cleanup waits for cleanup and records state='error'.
    c2 = tmp_path / "cancel_in_cleanup"
    c2.mkdir()
    sessions2 = SessionManager(c2)
    await sessions2.state.get(owner)
    sm2 = _manager(c2, session_manager=sessions2)
    cleanup_entered = asyncio.Event()
    release_cleanup = asyncio.Event()
    cleanup_calls = 0

    async def slow_failing_cleanup(_owner_key: str) -> int:
        nonlocal cleanup_calls
        cleanup_calls += 1
        if cleanup_calls == 1:
            cleanup_entered.set()
            await release_cleanup.wait()
            raise RuntimeError("process tree refused to die")
        return 0

    sm2.runner.run = AsyncMock(
        return_value=AgentRunResult(final_content="done", messages=[], stop_reason="completed"),
    )
    with monkeypatch.context() as mp:
        mp.setattr(sm2._exec_session_manager, "terminate_by_owner", slow_failing_cleanup)
        try:
            await sm2.spawn("task", runtime=_runtime(), session_key=owner)
            task_id = next(iter(sm2._tasks))
            running_task = sm2._running_tasks[task_id]
            await asyncio.wait_for(cleanup_entered.wait(), timeout=2)

            # Cancel the running task while it is awaiting cleanup_task.
            running_task.cancel()
            cancel_call = asyncio.create_task(sm2.cancel(task_id, owner))
            await asyncio.sleep(0.05)
            assert not cancel_call.done(), "cancel() must wait for failing cleanup to finish"
            release_cleanup.set()
            status = await asyncio.wait_for(cancel_call, timeout=3)
            await _drain_subagent_tasks(sm2)

            assert status.state == "error"
            assert status.error and "process tree refused to die" in status.error
            assert sm2.check(task_id, owner).state == "error"
            persisted = sm2.sessions.status(task_id, owner)
            assert persisted is not None and persisted.state == "error"
        finally:
            release_cleanup.set()
            await sm2.close()
            await sessions2.state.aclose()
