from __future__ import annotations

import asyncio
import subprocess
import sys
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.session_helpers import make_agent_loop, mock_session_manager, run_session
from nanobot.bus.outbound_events import StreamDeltaEvent, StreamEndEvent
from nanobot.command.results import message_text
from nanobot.config.schema import AgentDefaults
from nanobot.providers.base import GenerationSettings
from nanobot.utils.llm_runtime import LLMRuntime

_MAX_TOOL_RESULT_CHARS = AgentDefaults().max_tool_result_chars


def _runtime(provider: MagicMock | None = None) -> LLMRuntime:
    provider = provider or MagicMock()
    provider.generation = GenerationSettings()
    return LLMRuntime.capture(provider, "test-model", context_window_tokens=128_000)


def _make_loop(*, tools_config=None):
    """Create a minimal AgentLoop with mocked dependencies."""
    from nanobot.bus.queue import MessageBus

    bus = MessageBus()
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    workspace = MagicMock()
    workspace.__truediv__ = MagicMock(return_value=MagicMock())

    with patch("nanobot.agent.loop.SubagentManager") as mock_sub_mgr:
        mock_sub_mgr.return_value.cancel_by_session = AsyncMock(return_value=0)
        loop = make_agent_loop(
            bus=bus, provider=provider, workspace=workspace, tools_config=tools_config,
            context_builder=MagicMock(workspace=workspace), session_manager=mock_session_manager(),
        )
    return loop, bus


class TestActiveTaskTracking:
    @pytest.mark.asyncio
    async def test_active_task_group_tracking_lifecycle(self):
        # Single completed task removes empty session group
        loop, _bus = _make_loop()
        release = asyncio.Event()
        task = asyncio.create_task(release.wait())
        loop._track_active_task("test:c1", task)
        release.set()
        await task
        await asyncio.sleep(0)
        assert "test:c1" not in loop._active_tasks

        # Session group remains until the last task completes
        loop, _bus = _make_loop()
        releases = [asyncio.Event(), asyncio.Event()]
        tasks = [asyncio.create_task(r.wait()) for r in releases]
        for t in tasks:
            loop._track_active_task("test:c1", t)
        releases[0].set()
        await tasks[0]
        await asyncio.sleep(0)
        assert loop._active_tasks["test:c1"] == {tasks[1]}
        releases[1].set()
        await tasks[1]
        await asyncio.sleep(0)
        assert "test:c1" not in loop._active_tasks

        # Old callback preserves a replacement session group
        loop, _bus = _make_loop()
        old_release = asyncio.Event()
        new_release = asyncio.Event()
        old_task = asyncio.create_task(old_release.wait())
        new_task = asyncio.create_task(new_release.wait())
        loop._track_active_task("test:c1", old_task)
        loop._active_tasks.pop("test:c1")
        loop._track_active_task("test:c1", new_task)
        old_release.set()
        await old_task
        await asyncio.sleep(0)
        assert loop._active_tasks["test:c1"] == {new_task}
        new_release.set()
        await new_task
        await asyncio.sleep(0)
        assert "test:c1" not in loop._active_tasks


async def _wait_for_background_callbacks(loop) -> None:
    for _ in range(10):
        if not loop._background_tasks:
            return
        await asyncio.sleep(0)
    raise AssertionError("background task callback did not run")


class TestBackgroundTaskTracking:
    @pytest.mark.asyncio
    async def test_background_task_completion_failure_and_cancellation(self, monkeypatch):
        # Successful background task is removed without error logs
        with monkeypatch.context() as mp:
            loop, _bus = _make_loop()
            mock_logger = MagicMock()
            mp.setattr("nanobot.agent.loop.logger", mock_logger)
            loop.schedule_background(asyncio.sleep(0))
            await _wait_for_background_callbacks(loop)
            assert not loop._background_tasks
            mock_logger.opt.assert_not_called()

        # Failed background task exception is retrieved and logged once
        with monkeypatch.context() as mp:
            loop, _bus = _make_loop()
            mock_logger = MagicMock()
            mp.setattr("nanobot.agent.loop.logger", mock_logger)
            failure = RuntimeError("background failure")
            loop_errors: list[dict[str, object]] = []
            event_loop = asyncio.get_running_loop()
            previous_handler = event_loop.get_exception_handler()
            event_loop.set_exception_handler(lambda _loop, context: loop_errors.append(context))

            async def fail():
                raise failure

            try:
                loop.schedule_background(fail())
                task_name = next(iter(loop._background_tasks)).get_name()
                await _wait_for_background_callbacks(loop)
            finally:
                event_loop.set_exception_handler(previous_handler)

            assert not loop._background_tasks
            assert not loop_errors
            mock_logger.opt.assert_called_once_with(exception=failure)
            mock_logger.opt.return_value.error.assert_called_once_with(
                "Background task '{}' failed",
                task_name,
            )

        # Cancelled background task is removed without error logs
        with monkeypatch.context() as mp:
            loop, _bus = _make_loop()
            mock_logger = MagicMock()
            mp.setattr("nanobot.agent.loop.logger", mock_logger)
            started = asyncio.Event()
            release = asyncio.Event()

            async def wait_forever():
                started.set()
                await release.wait()

            loop.schedule_background(wait_forever())
            await started.wait()
            task = next(iter(loop._background_tasks))
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            await _wait_for_background_callbacks(loop)
            assert not loop._background_tasks
            mock_logger.opt.assert_not_called()

    @pytest.mark.asyncio
    async def test_shutdown_drains_background_work_failures_and_callbacks(self, tmp_path, monkeypatch):
        # Shutdown drains a completed task before its done callback (isolated subprocess)
        sub_dir = tmp_path / "subprocess_drain"
        sub_dir.mkdir()
        script = """
import asyncio
import sys
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

sys.path.insert(0, str(Path.cwd() / "tests"))
from agent.session_helpers import make_agent_loop
from nanobot.bus.queue import MessageBus

async def main():
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    agent = make_agent_loop(bus=MessageBus(), provider=provider, workspace=Path(sys.argv[1]))

    async def finish():
        return

    agent.schedule_background(finish())
    task = next(iter(agent._background_tasks))
    await asyncio.sleep(0)
    assert task.done() and task in agent._background_tasks
    await agent.aclose()
    assert not agent._background_tasks

asyncio.run(main())
"""
        result = await asyncio.to_thread(
            subprocess.run,
            [sys.executable, "-c", script, str(sub_dir)],
            cwd=Path(__file__).resolve().parents[2],
            capture_output=True, text=True, timeout=15,
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        )
        assert result.returncode == 0, result.stdout + result.stderr

        # Shutdown drains follow-up work scheduled by a background task
        loop, _bus = _make_loop()
        loop.subagents.close = AsyncMock()
        loop._exec_session_manager.close_all = AsyncMock()
        scan_started = asyncio.Event()
        release_scan = asyncio.Event()
        archival_started = asyncio.Event()
        release_archival = asyncio.Event()

        async def archive():
            archival_started.set()
            await release_archival.wait()

        async def scan():
            scan_started.set()
            await release_scan.wait()
            loop.schedule_background(archive())

        loop.schedule_background(scan())
        await scan_started.wait()
        closing = asyncio.create_task(loop.aclose())
        try:
            await asyncio.sleep(0)
            release_scan.set()
            await archival_started.wait()
            assert not closing.done()
            loop.subagents.close.assert_not_awaited()
        finally:
            release_scan.set()
            release_archival.set()
            await closing

        assert not loop._background_tasks
        loop.subagents.close.assert_awaited_once()
        loop._exec_session_manager.close_all.assert_awaited_once()

        # Shutdown drains a failing background task and logs it once
        with monkeypatch.context() as mp:
            loop, _bus = _make_loop()
            loop.subagents.close = AsyncMock()
            loop._exec_session_manager.close_all = AsyncMock()
            mock_logger = MagicMock()
            mp.setattr("nanobot.agent.loop.logger", mock_logger)
            started = asyncio.Event()
            release = asyncio.Event()
            failure = RuntimeError("failure while draining")

            async def fail_later():
                started.set()
                await release.wait()
                raise failure

            loop.schedule_background(fail_later())
            await started.wait()
            closing = asyncio.create_task(loop.aclose())
            try:
                await asyncio.sleep(0)
                assert not closing.done()
                loop.subagents.close.assert_not_awaited()
            finally:
                release.set()
                await closing

            assert not loop._background_tasks
            mock_logger.opt.assert_called_once_with(exception=failure)
            mock_logger.opt.return_value.error.assert_called_once()
            loop.subagents.close.assert_awaited_once()
            loop._exec_session_manager.close_all.assert_awaited_once()


class TestHandleStop:
    @pytest.mark.asyncio
    async def test_stop_command_cancels_zero_single_and_multiple_tasks(self):
        from nanobot.bus.events import InboundMessage
        from nanobot.command.builtin import cmd_stop
        from nanobot.command.router import CommandContext

        # No active task
        loop, _bus = _make_loop()
        msg = InboundMessage(channel="test", sender_id="u1", chat_id="c1", content="/stop")
        ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw="/stop", loop=loop)
        out = await cmd_stop(ctx)
        assert message_text(out) == "Stopped."

        # Single active task with done callback
        loop, _bus = _make_loop()
        cancelled = asyncio.Event()

        async def slow_task():
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                cancelled.set()
                raise

        task = asyncio.create_task(slow_task())
        await asyncio.sleep(0)
        active_tasks = {task}
        loop._active_tasks["test:c1"] = active_tasks
        task.add_done_callback(active_tasks.discard)

        ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw="/stop", loop=loop)
        out = await cmd_stop(ctx)
        assert cancelled.is_set()
        assert "stopped" in message_text(out).lower()

        # Multiple active tasks
        loop, _bus = _make_loop()
        events = [asyncio.Event(), asyncio.Event()]

        async def slow(idx):
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                events[idx].set()
                raise

        tasks = [asyncio.create_task(slow(i)) for i in range(2)]
        await asyncio.sleep(0)
        loop._active_tasks["test:c1"] = set(tasks)

        ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw="/stop", loop=loop)
        out = await cmd_stop(ctx)
        assert all(e.is_set() for e in events)
        assert message_text(out) == "Stopped."

    @pytest.mark.asyncio
    async def test_aclose_cancels_active_turn_and_serializes_cleanup(self):
        # Active turn is cancelled before resources are closed
        loop, _bus = _make_loop()
        events: list[str] = []

        async def active_turn():
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                events.append("turn_cancelled")
                raise

        task = asyncio.create_task(active_turn())
        await asyncio.sleep(0)
        loop._active_tasks["test:c1"] = {task}

        async def close_subagents():
            events.append("resources_closed")

        loop.subagents.close = close_subagents
        loop._exec_session_manager.close_all = AsyncMock()
        await loop.aclose()
        assert events == ["turn_cancelled", "resources_closed"]
        assert task.cancelled()

        # Concurrent aclose() calls serialize cleanup
        loop, _bus = _make_loop()
        entered = asyncio.Event()
        release = asyncio.Event()
        concurrent = 0
        max_concurrent = 0

        async def serialized_close_subagents():
            nonlocal concurrent, max_concurrent
            concurrent += 1
            max_concurrent = max(max_concurrent, concurrent)
            entered.set()
            await release.wait()
            concurrent -= 1

        loop.subagents.close = serialized_close_subagents
        loop._exec_session_manager.close_all = AsyncMock()
        first = asyncio.create_task(loop.aclose())
        await entered.wait()
        second = asyncio.create_task(loop.aclose())
        await asyncio.sleep(0)
        assert not second.done()
        release.set()
        await asyncio.gather(first, second)
        assert max_concurrent == 1


class TestDispatch:
    @pytest.mark.asyncio
    async def test_run_recovers_from_leaked_cancel_and_respects_disabled_exec(self, monkeypatch):
        from nanobot.agent.tools.shell import ExecToolConfig
        from nanobot.config.schema import ToolsConfig

        # run() logs and continues after a leaked CancelledError
        with monkeypatch.context() as mp:
            loop, bus = _make_loop()
            loop.aclose = AsyncMock()
            loop.auto_compact.check_expired = AsyncMock()
            warnings: list[str] = []
            calls = 0

            async def consume_once_then_stop():
                nonlocal calls
                calls += 1
                if calls == 1:
                    raise asyncio.CancelledError()
                loop.stop()
                raise asyncio.TimeoutError()

            mp.setattr(bus, "consume_inbound", consume_once_then_stop)
            mp.setattr(
                "nanobot.agent.loop.logger.warning",
                lambda message, *args, **kwargs: warnings.append(message),
            )
            await loop.run()
            assert calls == 2
            assert any("Ignoring leaked CancelledError" in warning for warning in warnings)

        # Disabled exec tool is not registered
        loop, _bus = _make_loop(tools_config=ToolsConfig(exec=ExecToolConfig(enable=False)))
        assert loop.tools.get("exec") is None

    @pytest.mark.asyncio
    async def test_dispatch_publishes_streams_metadata_and_serializes_session(self):
        from nanobot.bus.events import InboundMessage, OutboundMessage

        # Standard dispatch processes and publishes outbound reply
        loop, bus = _make_loop()
        msg = InboundMessage(channel="test", sender_id="u1", chat_id="c1", content="hello")
        loop._process_message = AsyncMock(
            return_value=OutboundMessage(channel="test", chat_id="c1", content="hi")
        )
        await run_session(loop, msg)
        out = await asyncio.wait_for(bus.consume_outbound(), timeout=1.0)
        assert out.content == "hi"

        # Streaming dispatch preserves message metadata on delta and end events
        loop, bus = _make_loop()
        stream_msg = InboundMessage(
            channel="matrix",
            sender_id="u1",
            chat_id="!room:matrix.org",
            content="hello",
            metadata={
                "_wants_stream": True,
                "thread_root_event_id": "$root1",
                "thread_reply_to_event_id": "$reply1",
            },
        )

        async def fake_process(_msg, *, delivery, **kwargs):
            assert delivery.streaming
            await delivery.events.emit(StreamDeltaEvent(content="hi"))
            await delivery.events.emit(StreamEndEvent())
            return None

        loop._process_message = fake_process
        await run_session(loop, stream_msg)
        first = await asyncio.wait_for(bus.consume_outbound(), timeout=1.0)
        second = await asyncio.wait_for(bus.consume_outbound(), timeout=1.0)
        assert first.metadata["thread_root_event_id"] == "$root1"
        assert first.metadata["thread_reply_to_event_id"] == "$reply1"
        assert isinstance(first.event, StreamDeltaEvent)
        assert second.metadata["thread_root_event_id"] == "$root1"
        assert second.metadata["thread_reply_to_event_id"] == "$reply1"
        assert isinstance(second.event, StreamEndEvent)

        # Same-session dispatches serialize
        loop, _bus = _make_loop()
        order: list[str] = []
        first_started = asyncio.Event()
        release_first = asyncio.Event()

        async def mock_process(m, **kwargs):
            order.append(f"start-{m.content}")
            if m.content == "a":
                first_started.set()
                await release_first.wait()
            order.append(f"end-{m.content}")
            return OutboundMessage(channel="test", chat_id="c1", content=m.content)

        loop._process_message = mock_process
        msg1 = InboundMessage(channel="test", sender_id="u1", chat_id="c1", content="a")
        msg2 = InboundMessage(channel="test", sender_id="u1", chat_id="c1", content="b")
        t1 = asyncio.create_task(run_session(loop, msg1))
        await asyncio.wait_for(first_started.wait(), timeout=1.0)
        t2 = asyncio.create_task(run_session(loop, msg2))
        await asyncio.sleep(0)
        assert order == ["start-a"]
        release_first.set()
        await asyncio.gather(t1, t2)
        assert order == ["start-a", "end-a", "start-b", "end-b"]


class TestSubagentCancellation:
    @pytest.mark.asyncio
    async def test_cancel_by_session_handles_empty_active_exec_isolation_and_running_tool(
        self, monkeypatch, tmp_path
    ):
        from nanobot.agent.tools.exec_session import ExecSessionManager
        from nanobot.bus.queue import MessageBus
        from nanobot.providers.base import LLMResponse, ToolCallRequest

        def _make_provider():
            p = MagicMock()
            p.provider_name = "test"
            p.get_default_model.return_value = "test-model"
            p.aclose = AsyncMock()
            return p

        # No tasks for nonexistent session
        ws_empty = tmp_path / "empty"
        ws_empty.mkdir()
        loop_empty = make_agent_loop(bus=MessageBus(), provider=_make_provider(), workspace=ws_empty, model="test-model")
        try:
            assert await loop_empty.subagents.cancel_by_session("nonexistent") == 0
        finally:
            await loop_empty.aclose()

        # Does not terminate parent exec sessions
        ws_iso = tmp_path / "exec_iso"
        ws_iso.mkdir()
        loop_iso = make_agent_loop(bus=MessageBus(), provider=_make_provider(), workspace=ws_iso, model="test-model")
        try:
            mock_exec_mgr = AsyncMock(spec=ExecSessionManager)
            mock_exec_mgr.terminate_by_owner = AsyncMock(return_value=0)
            loop_iso.subagents._exec_session_manager = mock_exec_mgr
            await loop_iso.subagents.cancel_by_session("test:c1")
            mock_exec_mgr.terminate_by_owner.assert_not_awaited()
        finally:
            await loop_iso.aclose()

        # Cancels active subagent task
        ws_active = tmp_path / "active"
        ws_active.mkdir()
        loop_active = make_agent_loop(bus=MessageBus(), provider=_make_provider(), workspace=ws_active, model="test-model")
        mgr = loop_active.subagents
        cancelled = asyncio.Event()
        started = asyncio.Event()

        async def slow(spec):
            started.set()
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                cancelled.set()
                raise

        loop_active.runner.run = slow
        try:
            await mgr.spawn("task", runtime=_runtime(_make_provider()), session_key="test:c1")
            await started.wait()
            assert await mgr.cancel_by_session("test:c1") == 1
            assert cancelled.is_set()
        finally:
            await loop_active.aclose()

        # Cancels a running subagent tool without announcing result
        ws_tool = tmp_path / "running_tool"
        ws_tool.mkdir()
        with monkeypatch.context() as mp:
            provider = _make_provider()
            provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
                content="thinking",
                tool_calls=[ToolCallRequest(id="call_1", name="list_dir", arguments={"path": "."})],
            ))
            loop_tool = make_agent_loop(bus=MessageBus(), provider=provider, workspace=ws_tool, model="test-model")
            mgr = loop_tool.subagents
            mgr._announce_result = AsyncMock()
            tool_started = asyncio.Event()
            tool_cancelled = asyncio.Event()

            async def fake_execute(self, **kwargs):
                tool_started.set()
                try:
                    await asyncio.sleep(60)
                except asyncio.CancelledError:
                    tool_cancelled.set()
                    raise

            mp.setattr("nanobot.agent.tools.filesystem.ListDirTool.execute", fake_execute)
            try:
                await mgr.spawn("do task", label="label", runtime=_runtime(provider), session_key="test:c1")
                task = next(iter(mgr._running_tasks.values()))
                await asyncio.wait_for(tool_started.wait(), timeout=1.0)
                count = await mgr.cancel_by_session("test:c1")
                assert count == 1
                assert tool_cancelled.is_set()
                assert task.cancelled()
                mgr._announce_result.assert_not_awaited()
            finally:
                await loop_tool.aclose()

    @pytest.mark.asyncio
    async def test_subagent_tool_turn_reasoning_disabled_exec_and_recovery(
        self, monkeypatch, tmp_path
    ):
        from nanobot.agent.runner import AgentRunResult
        from nanobot.agent.tools.shell import ExecToolConfig
        from nanobot.bus.queue import MessageBus
        from nanobot.config.schema import ToolsConfig
        from nanobot.providers.base import LLMResponse, ToolCallRequest

        def _make_provider():
            p = MagicMock()
            p.provider_name = "test"
            p.get_default_model.return_value = "test-model"
            p.aclose = AsyncMock()
            return p

        # Preserves reasoning_content and thinking_blocks across a tool turn
        ws_reasoning = tmp_path / "reasoning"
        ws_reasoning.mkdir()
        with monkeypatch.context() as mp:
            provider = _make_provider()
            captured_second_call: list[dict] = []
            call_count = {"n": 0}

            async def scripted_chat_stream_with_retry(*, messages, **kwargs):
                call_count["n"] += 1
                if call_count["n"] == 1:
                    return LLMResponse(
                        content="thinking",
                        tool_calls=[ToolCallRequest(id="call_1", name="list_dir", arguments={"path": "."})],
                        reasoning_content="hidden reasoning",
                        thinking_blocks=[{"type": "thinking", "thinking": "step"}],
                    )
                captured_second_call[:] = messages
                return LLMResponse(content="done", tool_calls=[])

            provider.chat_stream_with_retry = scripted_chat_stream_with_retry
            loop_r = make_agent_loop(bus=MessageBus(), provider=provider, workspace=ws_reasoning, model="test-model")
            mgr = loop_r.subagents

            async def fake_execute(self, **kwargs):
                return "tool result"

            mp.setattr("nanobot.agent.tools.filesystem.ListDirTool.execute", fake_execute)
            try:
                await mgr.spawn(
                    task="do task", label="label", origin_channel="test", origin_chat_id="c1",
                    runtime=_runtime(provider),
                )
                await asyncio.gather(*mgr._running_tasks.values(), return_exceptions=True)

                assistant_messages = [
                    msg for msg in captured_second_call
                    if msg.get("role") == "assistant" and msg.get("tool_calls")
                ]
                assert len(assistant_messages) == 1
                assert assistant_messages[0]["reasoning_content"] == "hidden reasoning"
                assert assistant_messages[0]["thinking_blocks"] == [{"type": "thinking", "thinking": "step"}]
            finally:
                await loop_r.aclose()

        # Disabled exec tool is not registered in subagent runner
        ws_exec = tmp_path / "disabled_exec"
        ws_exec.mkdir()
        provider = _make_provider()
        loop_e = make_agent_loop(
            bus=MessageBus(), provider=provider, workspace=ws_exec, model="test-model",
            tools_config=ToolsConfig(exec=ExecToolConfig(enable=False)),
        )
        mgr = loop_e.subagents
        mgr._announce_result = AsyncMock()

        async def fake_run(spec):
            assert spec.tools.get("exec") is None
            return AgentRunResult(stop_reason="done", final_content="done", messages=[])

        loop_e.runner.run = AsyncMock(side_effect=fake_run)
        try:
            await mgr.spawn(
                task="do task", label="label", origin_channel="test", origin_chat_id="c1",
                runtime=_runtime(provider),
            )
            await asyncio.gather(*mgr._running_tasks.values(), return_exceptions=True)
            loop_e.runner.run.assert_awaited_once()
            mgr._announce_result.assert_awaited_once()
        finally:
            await loop_e.aclose()

        # Announces success after recovering from a tool failure
        ws_recover = tmp_path / "recover"
        ws_recover.mkdir()
        with monkeypatch.context() as mp:
            provider = _make_provider()
            provider.chat_stream_with_retry = AsyncMock(side_effect=[
                LLMResponse(
                    content="first attempt",
                    tool_calls=[ToolCallRequest(id="call_1", name="list_dir", arguments={"path": "."})],
                ),
                LLMResponse(
                    content="retrying",
                    tool_calls=[ToolCallRequest(id="call_2", name="list_dir", arguments={"path": "."})],
                ),
                LLMResponse(content="recovered after tool failure", tool_calls=[]),
            ])
            loop_rec = make_agent_loop(bus=MessageBus(), provider=provider, workspace=ws_recover, model="test-model")
            mgr = loop_rec.subagents
            mgr._announce_result = AsyncMock()
            calls = {"n": 0}

            async def failing_second_execute(self, **kwargs):
                calls["n"] += 1
                if calls["n"] == 1:
                    return "first result"
                raise RuntimeError("boom")

            mp.setattr("nanobot.agent.tools.filesystem.ListDirTool.execute", failing_second_execute)
            try:
                await mgr.spawn(
                    task="do task", label="label", origin_channel="test", origin_chat_id="c1",
                    runtime=_runtime(provider),
                )
                await asyncio.gather(*mgr._running_tasks.values(), return_exceptions=True)
                mgr._announce_result.assert_awaited_once()
                _record, outcome = mgr._announce_result.await_args.args
                assert outcome.state == "done"
                assert outcome.result == "recovered after tool failure"
                assert next(iter(mgr.runtime_statuses().values())).result == "recovered after tool failure"
                assert calls["n"] == 2
                assert provider.chat_stream_with_retry.await_count == 3
            finally:
                await loop_rec.aclose()


class TestSubagentAnnounceSessionKey:
    @pytest.mark.asyncio
    async def test_announce_and_spawn_session_key_routing(self, tmp_path):
        from nanobot.agent.runner import AgentRunResult
        from nanobot.bus.queue import MessageBus

        for idx, (channel, chat_id, session_key, expected) in enumerate((
            ("telegram", "111", "telegram:111:topic:5", "telegram:111:topic:5"),
            ("discord", "333", None, "discord:333"),
            ("telegram", "444", "telegram:444:topic:5", "telegram:444:topic:5"),
        )):
            ws = tmp_path / f"route_{idx}"
            ws.mkdir()
            provider = MagicMock()
            provider.provider_name = "test"
            provider.get_default_model.return_value = "test-model"
            provider.aclose = AsyncMock()
            bus = MessageBus()
            loop = make_agent_loop(bus=bus, provider=provider, workspace=ws, model="test-model")
            loop.runner.run = AsyncMock(return_value=AgentRunResult(
                stop_reason="done", final_content="done", messages=[],
            ))
            try:
                await loop.subagents.spawn(
                    task="task", label="label", origin_channel=channel, origin_chat_id=chat_id,
                    runtime=_runtime(provider), session_key=session_key,
                )
                await asyncio.gather(*loop.subagents._running_tasks.values(), return_exceptions=True)
                msg = await bus.consume_inbound()
                assert msg.session_key_override == expected
                assert msg.session_key == expected
                assert msg.channel == "system"
                assert msg.chat_id == f"{channel}:{chat_id}"
            finally:
                await loop.aclose()
