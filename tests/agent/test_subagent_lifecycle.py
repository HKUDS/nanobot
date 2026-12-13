import asyncio
import time
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.hook import AgentHookContext
from nanobot.agent.loop import AgentLoop
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.subagent import (
    SubagentManager,
    SubagentStatus,
    _SubagentHook,
    _SubagentOutcome,
    _SubagentTask,
)
from nanobot.agent.tools.context import current_request_context
from nanobot.bus.queue import MessageBus
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults
from nanobot.providers.base import GenerationSettings, LLMProvider, LLMUsage
from nanobot.session.manager import Session
from nanobot.utils.llm_runtime import LLMRuntime


def _provider(*, temperature: float = 0.1) -> MagicMock:
    provider = MagicMock(spec=LLMProvider)
    provider.provider_name = "test"
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(temperature=temperature, max_tokens=4096)
    provider.aclose = AsyncMock()
    return provider


def _loop(tmp_path: Path, **kw) -> AgentLoop:
    tmp_path.mkdir(parents=True, exist_ok=True)
    return make_agent_loop(
        bus=MessageBus(), provider=_provider(), workspace=tmp_path, model="test-model", **kw,
    )


def _runtime(*, model: str = "test-model", temperature: float = 0.1) -> LLMRuntime:
    return LLMRuntime.capture(_provider(temperature=temperature), model, context_window_tokens=128_000)


def _make_hook_context(**overrides) -> AgentHookContext:
    defaults = dict(
        iteration=1, tool_calls=[], tool_events=[], messages=[], usage=None,
        error=None, stop_reason="completed", final_content="ok",
    )
    defaults.update(overrides)
    return AgentHookContext(**defaults)


def _task_text(spec) -> str:
    if spec.transcript_input is not None and spec.transcript_input.current_message is not None:
        return spec.transcript_input.current_message
    return spec.initial_messages[-1]["content"]


async def _drain_subagent_tasks(sm: SubagentManager) -> None:
    tasks = list(sm._running_tasks.values())
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
    await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_close_cancels_tasks_before_closing_exec_sessions(tmp_path):
    loop = _loop(tmp_path)
    sm = loop.subagents
    entered = asyncio.Event()

    async def run(spec):
        entered.set()
        await asyncio.Event().wait()

    loop.runner.run = run
    try:
        await sm.spawn("task", runtime=_runtime())
        task = next(iter(sm._running_tasks.values()))
        await entered.wait()

        async def close_exec_sessions() -> int:
            assert task.done()
            return 0

        loop._exec_session_manager.close_all = AsyncMock(side_effect=close_exec_sessions)
        await loop.aclose()

        assert task.cancelled()
        loop._exec_session_manager.close_all.assert_awaited_once()
    finally:
        await loop.aclose()


class TestSubagentStatus:
    @pytest.mark.asyncio
    async def test_defaults_and_hook_updates(self):
        status = SubagentStatus(
            task_id="abc", label="test", task_description="do stuff", started_at=time.monotonic(),
        )
        assert status.phase == "queued"
        assert status.state == "queued"
        assert status.iteration == 0
        assert status.tool_events == []
        assert status.usage is None
        assert status.stop_reason is None
        assert status.error is None

        settings = SettingsStore.from_defaults(AgentDefaults()).current
        record = _SubagentTask(
            status=status, session=Session(key="subagent:abc"), runtime=_runtime(),
            settings=settings, origin_channel="cli", origin_chat_id="direct",
            session_generation=None, llm_usage_source="cli",
        )
        hook = _SubagentHook(record, AsyncMock())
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
            task_id="t1", label="test", task_description="do", started_at=time.monotonic(),
        )
        err_record = _SubagentTask(
            status=err_status, session=Session(key="subagent:t1"), runtime=_runtime(),
            settings=settings, origin_channel="cli", origin_chat_id="direct",
            session_generation=None, llm_usage_source="cli",
        )
        await _SubagentHook(err_record, AsyncMock()).after_iteration(
            _make_hook_context(error="something broke")
        )
        assert err_status.error == "something broke"


class TestSpawn:
    @pytest.mark.asyncio
    async def test_spawn_requires_explicit_runtime(self, tmp_path):
        loop = _loop(tmp_path / "explicit_runtime")
        try:
            with pytest.raises(TypeError, match="runtime"):
                await loop.subagents.spawn("task")
        finally:
            await loop.aclose()

    @pytest.mark.asyncio
    async def test_spawn_registers_tasks_statuses_labels_and_retains_terminal_state(self, tmp_path):
        # Default session owner ("cli:direct"), return value, initial status, and post-drain cleanup.
        loop_default = _loop(tmp_path / "default_owner")
        sm_default = loop_default.subagents
        block_default = asyncio.Event()

        async def _slow_default(spec):
            await block_default.wait()
            return AgentRunResult(final_content="done", messages=[], stop_reason="completed")

        loop_default.runner.run = _slow_default
        try:
            assert not sm_default.runtime_statuses()
            result = await sm_default.spawn("my task", runtime=_runtime())
            assert "started" in result
            assert "id:" in result
            assert "session_key:" in result
            statuses = sm_default.runtime_statuses()
            assert len(statuses) == 1
            assert next(iter(statuses.values())).task_description == "my task"
            assert len(sm_default.statuses_for_session("cli:direct")) == 1
            assert len(sm_default._running_tasks) == 1

            block_default.set()
            await _drain_subagent_tasks(sm_default)
            assert len(sm_default._running_tasks) == 0
            assert [s.state for s in sm_default.statuses_for_session("cli:direct").values()] == ["done"]
        finally:
            block_default.set()
            await loop_default.aclose()

        # Explicit session key registration, truncated default label, custom label, and cleanup.
        loop_sess = _loop(tmp_path / "explicit_session")
        sm_sess = loop_sess.subagents
        block_sess = asyncio.Event()

        async def _slow_sess(spec):
            await block_sess.wait()
            return AgentRunResult(final_content="done", messages=[], stop_reason="completed")

        loop_sess.runner.run = _slow_sess
        try:
            long_label_source = "A" * 50
            await sm_sess.spawn(long_label_source, runtime=_runtime(), session_key="s1")
            assert len(sm_sess._running_tasks) == 1
            assert len(sm_sess.statuses_for_session("s1")) == 1
            first_status = next(iter(sm_sess.runtime_statuses().values()))
            assert first_status.label == long_label_source[:30] + "..."

            await sm_sess.spawn("task", runtime=_runtime(), label="Custom Label", session_key="s1")
            assert len(sm_sess._running_tasks) == 2
            assert "Custom Label" in {s.label for s in sm_sess.runtime_statuses().values()}

            block_sess.set()
            await _drain_subagent_tasks(sm_sess)
            assert len(sm_sess._running_tasks) == 0
            assert [s.state for s in sm_sess.statuses_for_session("s1").values()] == ["done", "done"]
        finally:
            block_sess.set()
            await loop_sess.aclose()

    @pytest.mark.asyncio
    async def test_runtime_is_captured_before_background_task_starts(self, tmp_path):
        loop = _loop(tmp_path)
        sm = loop.subagents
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
            return AgentRunResult(final_content="done", messages=[], stop_reason="completed")

        loop.runner.run = observe
        try:
            await sm.spawn("task", runtime=runtime, session_key="s1")
            runtime.provider.generation = GenerationSettings(temperature=0.9, max_tokens=128)
            await asyncio.wait_for(entered.wait(), timeout=1)

            assert seen["spec_runtime"] is runtime
            assert seen["context_runtime"] is runtime
            assert runtime.generation.temperature == 0.2

            release.set()
            await _drain_subagent_tasks(sm)
        finally:
            release.set()
            await loop.aclose()


class TestRunSubagent:
    @pytest.mark.asyncio
    async def test_run_success_and_exception_lifecycle(self, tmp_path):
        # Successful execution announces "done" and updates status to done/completed.
        loop_ok = _loop(tmp_path / "success")
        sm_ok = loop_ok.subagents
        loop_ok.runner.run = AsyncMock(
            return_value=AgentRunResult(final_content="Task done!", messages=[], stop_reason="completed")
        )
        try:
            with patch.object(sm_ok, "_announce_result", new_callable=AsyncMock) as mock_announce:
                await sm_ok.spawn(
                    task="do task", label="label", origin_channel="cli", origin_chat_id="direct", runtime=_runtime(),
                )
                await asyncio.gather(*sm_ok._running_tasks.values(), return_exceptions=True)
                mock_announce.assert_called_once()
                assert mock_announce.call_args.args[1].state == "done"
                status = next(iter(sm_ok.runtime_statuses().values()))
                assert status.phase == "done"
                assert status.stop_reason == "completed"
        finally:
            await loop_ok.aclose()

        # Failed execution announces "error" and records phase/error on status.
        loop_err = _loop(tmp_path / "error")
        sm_err = loop_err.subagents
        loop_err.runner.run = AsyncMock(side_effect=RuntimeError("LLM down"))
        try:
            with patch.object(sm_err, "_announce_result", new_callable=AsyncMock) as mock_announce:
                await sm_err.spawn(
                    task="do task", label="label", origin_channel="cli", origin_chat_id="direct", runtime=_runtime(),
                )
                await asyncio.gather(*sm_err._running_tasks.values(), return_exceptions=True)
                status = next(iter(sm_err.runtime_statuses().values()))
                assert status.phase == "error"
                assert "LLM down" in status.error
                assert mock_announce.call_args.args[1].state == "error"
        finally:
            await loop_err.aclose()


class TestAnnounceResult:
    @pytest.mark.asyncio
    async def test_announce_result_routing_metadata_and_status_text(self, tmp_path):
        loop = _loop(tmp_path)
        sm = loop.subagents
        published = []
        sm.bus.publish_inbound = AsyncMock(side_effect=lambda msg: published.append(msg))

        async def _announce(task_id: str, owner: str, channel: str, chat_id: str, state: str, text: str, *, origin_message_id: str | None = None):
            status = SubagentStatus(
                task_id=task_id, label="label", task_description="do", started_at=time.monotonic(),
                owner=owner, origin_message_id=origin_message_id, state=state, phase=state,
            )
            child = await sm.sessions.create(status)
            record = _SubagentTask(
                status=status, session=child, runtime=_runtime(),
                settings=SettingsStore.from_defaults(AgentDefaults()).current,
                origin_channel=channel, origin_chat_id=chat_id, session_generation=None, llm_usage_source="cli",
            )
            await sm._announce_result(record, _SubagentOutcome(state, text))

        try:
            # Standard ok announcement with origin_message_id points to read_session (no result body).
            await _announce("t1", "cli:direct", "cli", "direct", "done", "result text", origin_message_id="msg-123")
            assert len(published) == 1
            ok_msg = published[-1]
            assert ok_msg.channel == "system"
            assert ok_msg.sender_id == "subagent"
            assert ok_msg.metadata["injected_event"] == "subagent_result"
            assert ok_msg.metadata["subagent_task_id"] == "t1"
            assert ok_msg.metadata["subagent_output_chars"] == 11
            assert ok_msg.metadata["origin_message_id"] == "msg-123"
            assert "completed successfully" in ok_msg.content
            assert "task_id: t1" in ok_msg.content
            assert "session_key: subagent:t1" in ok_msg.content
            assert "output_chars: 11" in ok_msg.content
            assert "read_session" in ok_msg.content
            assert "result text" not in ok_msg.content

            # Explicit session_key override.
            await _announce("t2", "s1", "telegram", "123", "done", "result")
            assert published[-1].session_key_override == "s1"

            # Fallback session_key override from channel + chat_id.
            await _announce("t3", "telegram:123", "telegram", "123", "done", "result")
            assert published[-1].session_key_override == "telegram:123"

            # Error status text omits raw error body and points to read_session.
            await _announce("t4", "cli:direct", "cli", "direct", "error", "Error: failed")
            assert "failed" in published[-1].content
            assert "task_id: t4" in published[-1].content
            assert "read_session" in published[-1].content
        finally:
            await loop.aclose()


class TestCancelBySession:
    @pytest.mark.asyncio
    async def test_cancel_by_session_running_missing_and_completed(self, tmp_path):
        loop = _loop(tmp_path / "running")
        sm = loop.subagents
        block = asyncio.Event()

        async def _slow_run(spec):
            await block.wait()
            return AgentRunResult(final_content="done", messages=[], stop_reason="completed")

        loop.runner.run = _slow_run
        try:
            assert await sm.cancel_by_session("nonexistent") == 0
            runtime = _runtime()
            await sm.spawn("task1", runtime=runtime, session_key="s1")
            await sm.spawn("task2", runtime=runtime, session_key="s1")
            assert len(sm.statuses_for_session("s1")) == 2

            assert await sm.cancel_by_session("s1") == 2
            block.set()
            await _drain_subagent_tasks(sm)
        finally:
            block.set()
            await loop.aclose()

        # Already completed tasks are not counted by subsequent cancellation.
        loop_done = _loop(tmp_path / "already_done")
        sm_done = loop_done.subagents
        loop_done.runner.run = AsyncMock(
            return_value=AgentRunResult(final_content="done", messages=[], stop_reason="completed")
        )
        try:
            await sm_done.spawn("task1", runtime=_runtime(), session_key="s1")
            await _drain_subagent_tasks(sm_done)
            assert await sm_done.cancel_by_session("s1") == 0
        finally:
            await loop_done.aclose()

    @pytest.mark.asyncio
    async def test_cancels_active_and_queued_tasks(self, tmp_path):
        loop = _loop(tmp_path, max_concurrent_subagents=1)
        sm = loop.subagents
        active_entered = asyncio.Event()
        queued_entered = asyncio.Event()

        async def _blocked_run(spec):
            if _task_text(spec) == "active":
                active_entered.set()
            else:
                queued_entered.set()
            await asyncio.Event().wait()

        loop.runner.run = _blocked_run
        try:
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
            assert [s.state for s in sm.statuses_for_session("s1").values()] == ["cancelled", "cancelled"]
        finally:
            await loop.aclose()


class TestRunningCounts:
    @pytest.mark.asyncio
    async def test_running_counts_global_and_by_session(self, tmp_path):
        loop = _loop(tmp_path)
        sm = loop.subagents
        block = asyncio.Event()

        async def _slow_run(spec):
            await block.wait()
            return AgentRunResult(final_content="done", messages=[], stop_reason="completed")

        loop.runner.run = _slow_run
        try:
            assert sm.get_running_count() == 0
            assert sm.get_running_count_by_session("nonexistent") == 0

            runtime = _runtime()
            await sm.spawn("t1", runtime=runtime, session_key="s1")
            await sm.spawn("t2", runtime=runtime, session_key="s1")
            assert sm.get_running_count() == 2
            assert sm.get_running_count_by_session("s1") == 2

            block.set()
            await _drain_subagent_tasks(sm)
            assert sm.get_running_count() == 0
        finally:
            block.set()
            await loop.aclose()
